# Event Server

Required environment variables:

- `EVENT_REDIS_URL`: Railway Redis connection URL
- `EVENT_FINALIZE_URL`: Django internal endpoint, for example `https://api.example.com/api/events/internal/finalize/`
- `EVENT_INTERNAL_SECRET`: shared high-entropy secret used for HMAC result authentication
- `EVENT_ALLOWED_ORIGIN`: production game origin, for example `https://www.a-lonely-green-slime.com`
- `PORT`: assigned by Railway

The public WebSocket client sends only an opaque ticket and input state. Score, elapsed time, player state, and final results are calculated by this server.

Deploy the event server as a separate Railway service with one Redis service shared with Django. Set Root Directory to `/` and Railway Config File to `/event-server/railway.toml`. Clear any custom Build Command and Start Command in the service settings so it uses `event-server/Dockerfile`.

The Dockerfile installs the event server dependencies, copies `src/core/` and `src/config/constants.js` into the image, and starts `node server.js` from the event server directory. Build the same image locally from the repository root with `docker build -f event-server/Dockerfile -t slime-event-server .`.

Configure `EVENT_GAME_WS_URL` on Django with this service's `wss://` URL, and configure `EVENT_FINALIZE_URL` on this service with Django's internal finalize endpoint.

## Checkpoint rollout and rollback

### S4a spawn and movement

S4a reads v1, v2 and v3. The new rules require v3 to persist the shooter schedule.
The following settings apply to new runs and to recovered v1/v2 checkpoints.

| `EVENT_CHECKPOINT_WRITE_V2` | `EVENT_CHECKPOINT_WRITE_V3` | Rules and write format |
| --- | --- | --- |
| `0` | Any | S3, v1 (explicit pin wins) |
| `1` or unset | `0` or unset | S3, v2 (read-first release) |
| `1` or unset | `1` | S4a, v3 (separately approved write release) |

Do not deploy the S4a reader before S3b v2 writes are rolled out and verified.
Keep v3 writes off during the reader rollout. Before enabling them, review
[D4](../docs/design/common_engine.md#d4-규칙-변경-배포-절차) and approve the forward
compatibility entries or stop admission and drain. With forward migration, old
runs resume on the integer clock. Existing enemy speeds are scaled once at
resume and rounded. The first eligible spawn starts the shooter timer.
Incomplete migrations follow the same archive path as S3b.

**After the first v3 write, the rollback floor is S4a read-first.** An existing
v3 run always keeps S4a rules and v3 writes until it ends, even after disabling
the flag. S3b would archive it. The v1 removal conditions below still apply.

For a 600-enemy tick comparison run `node scripts/bench-s4a.mjs` from the repo
root. Pass the path of an extracted S3a tree as the first argument to measure
the original release instead of the retained S3 rules.

### S3b

S3b reads v1 and v2. With `EVENT_CHECKPOINT_WRITE_V2` unset or set to `1`, it writes v2.
Keep **`EVENT_CHECKPOINT_WRITE_V2=0`** in each environment awaiting rollout approval.
Verify this pin before deploying S3b there. The example file alone does not configure Railway.
Enable v2 only after S3a has been deployed and verified in that environment.

**S3a is the rollback floor after the first v2 write.** Switching writes back to v1
does not convert every stored checkpoint. S3a can resume either version. Earlier
readers archive v2 and end the run with `save_failed`. Follow the
[admission stop and drain procedure](../docs/design/common_engine.md#d4-규칙-변경-배포-절차)
before going further back.

When upgrading v1, the server checks the restored state against the v2 reader
before resuming. Missing fields with legacy defaults can migrate. If the state
still fails validation, the original envelope is preserved in
`event:finalize:failed` as a checkpoint and the run returns `save_failed`.

## Read-only v1 inventory

From the event server directory, run `node scan-checkpoints.js` with
`EVENT_REDIS_URL` (fallback `REDIS_URL`) supplied in the process environment.
The script uses SCAN and GET on `event:run:*`. It prints counts only, leaves
keys and TTLs untouched, and separates unplayed reservations, legacy snapshots
and keys that disappeared between SCAN and GET from compressed checkpoints.

| Exit | Meaning |
| --- | --- |
| 0 | No v1 found and all remaining keys classified (including v2 and v3) |
| 2 | v1 checkpoints remain |
| 1 | Unknown version, invalid data, configuration error or incomplete scan. Investigate and repeat |

Keep the v1 reader until **both** conditions in [§4.4](../docs/design/common_engine.md#44-체크포인트-읽기쓰기롤백-계약)
hold. At least 3,900 seconds must have elapsed since the last v1 writer stopped,
and a subsequent scan must exit 0. SCAN is not an atomic snapshot. Restart this
waiting period if any v1 writer runs again, including a rollback.
