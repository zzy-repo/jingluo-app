FROM node:22-bookworm-slim AS builder

WORKDIR /app
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY config ./config
COPY patches ./patches
COPY shared ./shared
COPY scripts ./scripts
COPY packages ./packages
COPY src ./src
COPY apps/mobile ./apps/mobile

RUN pnpm install --frozen-lockfile=false
RUN node scripts/build-web.mjs --out-dir dist-web

FROM caddy:2-alpine AS runner
COPY deploy/web/Caddyfile /etc/caddy/Caddyfile
COPY --from=builder /app/dist-web /srv/jingluo-web

EXPOSE 80 443
