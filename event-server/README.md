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

### S4b combat and rewards

Deploy the reader only after S4a v3 writes have been verified in that
environment. Keep `EVENT_CHECKPOINT_WRITE_V2=1` and
`EVENT_CHECKPOINT_WRITE_V3=1`. Leave `EVENT_CHECKPOINT_WRITE_V4` unset or
set to `0` for the read-first release. This keeps new games on S4a rules
and writes v3. The reader accepts v1 through v4. The earlier pins below
still apply when a prerequisite flag is off.

Use an empty disposable Redis for `EVENT_TEST_REDIS_URL` and run
`node --test` from `event-server` with no skipped tests. Verify the v3
reader against the frozen S4a codec, v3 and v4 reconnects, the first
expired coin tick after rollback, and preservation of unreadable originals.
Run `npm test` at the root to check both S4a and S4b golden traces.

Only a separately approved write release enables
`EVENT_CHECKPOINT_WRITE_V4=1`. Follow [D4](../docs/design/common_engine.md#d4-규칙-변경-배포-절차)
for forward compatibility approval or stop admission, wait for ticket
expiry and verify the drain before switching. Engine 3 uses the existing
balance values. A v3 upgrade retains the shooter schedule, starts each
existing coin's lifetime at the restore tick, and clears legacy knockback.
Older runs also undergo the S4a migration. Native v4 stores coin
`spawnTick` and enemy `knockbackUntilTick`. Neither timer is reset on resume.

**After any v4 write, the rollback floor is S4b read-first.** Turning off
v4 writes keeps existing v4 games on S4b rules and v4 persistence.
S4a cannot read these checkpoints and would archive the runs.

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

#### Verify S3b on develop with admission closed

1. Record the active **develop** Node image digest, commit, writer flag and
   time. Check Django's `EVENT_AUTHORITATIVE_CORE_READY=0` and HTTP 200 with
   `authoritative_ready=false` from both the develop Django and frontend
   `/api/events/current/` endpoints before and after the check. Keep admission
   closed throughout. Do not use a signed-in session or request entry or resume.
2. Run the exact S3b image as an isolated job with no public route. If the
   platform cannot run the original images in isolation, follow the
   [develop-only fallback](#develop-only-fallback-for-unavailable-images)
   below for steps 2–5. In either case, point `EVENT_TEST_REDIS_URL`
   exclusively at an empty, disposable Redis.
   Never target the shared game database. Startup scans all run keys and
   retries pending results. The tests use synthetic runs, local tickets and
   loopback finalization. From `/app/event-server` run
   `node --test server.test.js` and require zero failures and **zero skips**.
3. Check the restart test for a real gzip/Base64 v2 write, a fresh process
   reading it with v2 enabled, unchanged state and input sequence, and the
   original sparse v1 in the failure hash. The startup test runs with v2
   disabled, restores a v2 run, writes v1 and checks the frozen S3a reader.
   The Redis round trip compares the next tick with uninterrupted execution.
   Keep test names, counts, time and image identity. Discard the test Redis.
4. Record the images actually tested. The tests override writer flags in
   child processes. A passing test or `/health` response cannot establish the
   live writer version.
5. Exercise the intended v2 setting outside the test runner. Start a private
   S3b job with `EVENT_CHECKPOINT_WRITE_V2=1`, a fresh disposable `EVENT_REDIS_URL`,
   a loopback mock finalize API and a test-only secret. Seed one synthetic
   v1 envelope via `persistGame(redis, game, 1)` with a unique run ID, no held
   keys and no reconnect deadline. Use an unfinished 150-tick core, a nonzero
   input sequence, a distant coin and a recent start time.
   Start `node server.js`. Startup recovery itself saves a paused checkpoint.
   Within the 30-second reconnect grace, check the saved version is 2 and
   the sequence and RNG match. Stop the process and restart against that same
   isolated database, requiring a newer `savedAt` with identical decompressed
   state. Repeat with the S3a image and v1 writes, requiring v1 and matching
   canonical state. Stop each process before starting the next. Complete the
   sequence within the original grace period, which restarts do not renew.
   Check for zero failed and pending finalizations and discard the test
   data. This exercises the writer without creating any tickets. The live
   service's own persisted bytes remain unobserved while it has no runs.
   Never inject a test ticket or checkpoint into the shared service.

#### Develop-only fallback for unavailable images

Record why an isolated run of the original images is unavailable. Keep the
live service untouched. This procedure provides **rebuild compatibility
evidence only**. It grants no rollout approval and does not change the
[production release order or rollback floor](../docs/design/common_engine.md#44-체크포인트-읽기쓰기롤백-계약).

1. **Identify both releases.** From develop Node deployment history record
   UTC timestamps, deployment IDs, full commit SHAs and original image
   digests. Require successful S3a health and deployment events before the
   first S3b deployment. Match the active S3b ID and commit inside the
   running container. Stop on missing evidence or a conflicting deployment.
2. **Build each exact revision locally.** Confirm the deployment used the
   repository-root context and `event-server/Dockerfile`. From the repository
   root run this for each full `sha` with a unique local `tag` and the
   deployed platform (shown for Linux x86-64). Use a shell with binary pipes.

   ```bash
   set -eo pipefail
   git -c core.autocrlf=false -c core.eol=lf archive --format=tar "$sha" -- \
     event-server src/core src/config/constants.js |
     docker build --platform=linux/amd64 --progress=plain \
       -f event-server/Dockerfile -t "$tag" -
   docker image inspect --format '{{.Id}} {{json .Config.Cmd}}' "$tag"
   ```

   Compare archived files byte-for-byte with `git show "$sha:$path"`. Record
   Dockerfile and lockfile SHA-256, resolved base digest, build platform and
   local image ID. Keep the committed `npm ci --omit=dev` step. A floating
   base tag may resolve differently. Report original digests and local IDs
   separately, even when all compared files match.
3. **Compare the active S3b runtime read-only.** Require matching working
   directory, entrypoint file, running command (`node server.js`), architecture,
   Node version and executable SHA-256, npm version, and installed package
   names and versions. Compare sorted relative paths and SHA-256 of file
   contents under `/app/event-server` for `*.js`, `package.json`,
   `package-lock.json` and `node_modules` (including its hidden lock). Include
   `/app/src/package.json`, `/app/src/core/**` and
   `/app/src/config/constants.js`. Stop on any missing or mismatched
   item. This comparison cannot establish full image identity. If the old
   S3a container is gone, explicitly label S3a as a historical source rebuild.
4. **Isolate all test processes.** For each suite create a fresh disposable
   Redis 7 container with `--network none`, loopback binding, ephemeral
   storage and no published ports. Require `DBSIZE` zero before seeding.
   Give test containers only `--network container:<redis-container-id>`
   and `EVENT_TEST_REDIS_URL=redis://127.0.0.1:6379/0`. Never inherit service
   credentials. Run `node --test` in each build from `/app/event-server`.
   Require zero failures or skips and check the S3b restart, rollback and
   original-preservation tests described above. Record Redis version and results.
5. **Run the writer sequence on a third empty Redis.** Use the same isolated
   network layout, set `EVENT_REDIS_URL` to that loopback URL and use only
   the mock API and synthetic secret. For a reproducible fixture use
   `new EventGameCore("checkpoint-redis")`, move down and right for 149 ticks,
   release both keys, spawn a coin worth 777 at the player and tick once.
   Spawn a coin worth 17 at offset (-550, -555) and save with input sequence
   43 via `persistGame(redis, game, 1)`. Start a fresh `node server.js` for
   each recovery, stopping each before the next. Use the same test database
   for S3b twice with v2 on, then S3a with `EVENT_CHECKPOINT_WRITE_V2=0`.
   Keep v3 off. Require increasing `savedAt` and versions 1 → 2 → 2 → 1.
   Decode Base64 and record gzip length and SHA-256 for each state. Require
   byte equality within each version, excluding the outer envelope. Compare
   input sequence, held keys, tick, score, RNG, coins and canonical state
   against uninterrupted play. From each restored core compare 20 more ticks
   (up and left for ten, then up for ten) with the same reference inputs.
   Require completion within the first 30-second deadline, zero mock calls
   and empty pending and failed hashes. On any failure stop. Remove only the
   test resources you created, including on errors.

#### Before a separately approved develop switch

Keep develop admission closed and the live v2 flag pinned to `0` during
verification. After at least one full ticket TTL (currently 60 seconds),
recheck Django's flag and both public admission endpoints. Require
zero Node games, Django `ACTIVE` runs, `event:ticket:*` and `event:run:*` keys
and zero `HLEN` for both `event:finalize:pending` and `event:finalize:failed`.
Use read-only counts and complete SCAN passes. Repeat immediately before
any switch. Stop if admission changed, results are uncertain, the active
deployment changed, or any staged changes or deployments are pending.

Check that the verified S3a deployment still offers
[Railway Rollback](https://docs.railway.com/deployments/deployment-actions#rollback).
Rollback restores the image and custom variables. Compare snapshots without
printing secrets, require v1 on S3a (unset or `0` for this flag on S3a)
and stop on unrelated changes. Never
trigger rollback as a preflight test. After an authorized switch, recheck
the active commit, runtime writer flag, v3 off, health and both admission
endpoints. Report configuration separately from actual persisted bytes.
On failure hold S4a, keep admission closed and follow the authorized recovery
path back to S3b with v1 writes or the verified S3a release. Recheck admission.

## Read-only v1 inventory

From the event server directory, run `node scan-checkpoints.js` with
`EVENT_REDIS_URL` (fallback `REDIS_URL`) supplied in the process environment.
The script uses SCAN and GET on `event:run:*`. It prints counts only, leaves
keys and TTLs untouched, and separates unplayed reservations, legacy snapshots
and keys that disappeared between SCAN and GET from compressed checkpoints.

| Exit | Meaning |
| --- | --- |
| 0 | No v1 found and all remaining keys classified (including v2, v3 and v4) |
| 2 | v1 checkpoints remain |
| 1 | Unknown version, invalid data, configuration error or incomplete scan. Investigate and repeat |

Keep the v1 reader until **both** conditions in [§4.4](../docs/design/common_engine.md#44-체크포인트-읽기쓰기롤백-계약)
hold. At least 3,900 seconds must have elapsed since the last v1 writer stopped,
and a subsequent scan must exit 0. SCAN is not an atomic snapshot. Restart this
waiting period if any v1 writer runs again, including a rollback.
