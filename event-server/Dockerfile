FROM node:24-bookworm-slim

WORKDIR /app/event-server
COPY event-server/package.json event-server/package-lock.json ./
RUN npm ci --omit=dev

COPY event-server/*.js ./
COPY package.json /app/package.json
COPY src/core/ /app/src/core/
COPY src/config/constants.js /app/src/config/constants.js

USER node
CMD ["node", "server.js"]
