FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.js ./
COPY ko/ ko/
COPY public/ public/
COPY src/ src/
COPY assets/ assets/
COPY frontend/check-env.mjs frontend/
ARG RAILWAY_ENVIRONMENT_NAME
ARG RAILWAY_PUBLIC_DOMAIN
ARG VITE_GAME_API_BASE_URL
RUN node frontend/check-env.mjs && npm run build && test -s dist/index.html && test -s dist/ko/index.html

FROM caddy:2.11-alpine
COPY frontend/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/dist /srv
WORKDIR /srv
USER 10001:10001
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile"]
