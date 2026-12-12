FROM node:24-bookworm-slim

WORKDIR /app/event-server
COPY event-server/package.json event-server/package-lock.json ./
RUN npm ci --omit=dev

COPY event-server/*.js ./
COPY src/core/ /app/src/core/
COPY src/config/constants.js /app/src/config/constants.js
# Preserve the ES module package scope for the shared game files.
RUN printf '%s\n' '{"type":"module"}' > /app/src/package.json

USER node
CMD ["node", "server.js"]
