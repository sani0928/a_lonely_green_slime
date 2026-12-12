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
