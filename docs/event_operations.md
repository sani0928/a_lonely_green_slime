# Weekly Event Operations

## Event Rules

- The event opens every Sunday at 06:00 KST and closes Saturday at 23:59:59 KST.
- Sunday 00:00-05:59:59 KST is maintenance time.
- New runs close Saturday at 22:59:59 KST so every run can finish within the event window.
- Each run is capped at 60 minutes. The existing 15-minute clear bonus remains active.
- Each account may have one active event run. A player disconnect pauses the run once for up to 30 seconds. A second player disconnect finalizes it. An event server restart provides a separate 30-second reconnect window for runs that were playing, starting after recovery finishes. Runs already waiting to reconnect keep the time that was left when recovery started.
- Highest single score selects its winner first. Total-score ranking then selects the best remaining account.

## Railway Configuration

Create a Redis service and a separate event server service with Root Directory `/` and Railway Config File `/event-server/railway.toml`. Clear any custom Build Command and Start Command in the event server settings so it uses `event-server/Dockerfile`. The image includes the shared modules from `src/core/` and `src/config/constants.js`. Set the following variables on Django:

- `GOOGLE_OAUTH_CLIENT_ID`
- `GOOGLE_OAUTH_CLIENT_SECRET`
- `GOOGLE_OAUTH_REDIRECT_URI`
- `EVENT_REDIS_URL`
- `EVENT_INTERNAL_SECRET`
- `EVENT_GAME_WS_URL`

Set the following variables on the event server:

- `EVENT_REDIS_URL`
- `EVENT_INTERNAL_SECRET`
- `EVENT_FINALIZE_URL`
- `EVENT_ALLOWED_ORIGIN`

The internal secret must be a different high-entropy value from Django's secret key and must never be exposed to browsers.

## Result Recovery

The event server saves the finalize request body to Redis before signing and posting it to Django. It tries up to 12 times within five minutes. A rejected or exhausted result moves to the `event:finalize:failed` hash, keyed by the Django run UUID. Redis cleanup after a terminal response is attempted up to five times. If cleanup stops, the pending entry remains recoverable on the next event-server restart.

1. Restore Django and Redis connectivity first. From a trusted shell using the event-server environment, find the run UUID in the event-server logs or with `redis-cli HKEYS event:finalize:failed` on the event Redis database. Check that run's status in Django Admin under **Event runs**.
2. For a failed result with its original body, use the event-server service shell and run `node replay-result.js <run UUID>` from `/app/event-server`. For a local checkout, use `event-server/` and set `EVENT_REDIS_URL`, `EVENT_FINALIZE_URL`, and `EVENT_INTERNAL_SECRET` in the shell. The command submits the original signed request. Django atomically finalizes an `ACTIVE` run or returns its previously saved score for a `FINISHED` run. A confirmed replay removes the failed entry and prints the verified score.
3. A failed replay leaves the record available for investigation. If the command reports pending work, keep the pending record and restart the event server after restoring Redis. If review shows that an `ACTIVE` run cannot be verified or recovered, use **Invalidate selected records** in Django Admin. Keep any matching `HELD` or `INVALID` decision until a separate review resolves it.

Failed entries have no automatic expiry. Review the hash during weekly event operations. Keep unresolved records. For records closed without a successful replay, archive the original entry in restricted incident storage under the team's retention policy before removing the Redis field. Pending records also have no automatic expiry while they await recovery.

An unsupported or corrupt checkpoint is moved to the same failed hash as a `checkpoint` record with its original Redis value and the error reason. `replay-result.js` requires an existing result body. For a checkpoint, keep the original and inspect a copy with tooling that supports its version. If a verified result cannot be recovered, invalidate the `ACTIVE` run in Django Admin as described above.

## Checkpoint Deployment and Rollback

The checkpoint server writes version 1 state as compressed `stateGzip` in `event:run:*` keys. Older images may treat a compressed checkpoint as a fresh admission and overwrite the saved state with a zero-score game. The guarded pre-compression release rejects compressed checkpoints, but cannot resume them and their usual Redis TTL still applies.

Before rolling back to an image without version 1 support, use a maintenance window. Stop new entries, let active runs finish on the checkpoint server, and confirm no active compressed checkpoints remain. Preserve a restricted Redis backup of any unresolved checkpoints and result queues before downgrading. If runs cannot be drained, keep a version 1 compatible server to recover them before the rollback.

## Prize Administration

Use Django Admin to review `Event runs`. Hold or invalidate suspicious records before sending prizes; the two prize candidates are recalculated from valid server-confirmed records.

Use `Event prizes` to copy the winner email and mark the prize as sent after manual delivery. The winner email snapshot is retained for 90 days after delivery and must then be deleted or anonymized by an operational cleanup job.

Run `python manage.py purge_prize_emails` daily through a Railway cron job.
