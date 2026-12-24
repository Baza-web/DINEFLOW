FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
COPY apps/web ./apps/web
WORKDIR /app/apps/web
RUN npm ci
ARG VITE_API_URL
ARG SITE_URL
RUN VITE_API_URL="$VITE_API_URL" SITE_URL="$SITE_URL" npm run build

FROM caddy:2-alpine
COPY deploy/web.Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist /srv
