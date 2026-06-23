# syntax=docker/dockerfile:1
#
# OnchainEmissary production image.
#
# The web app (Next.js, in web/) compiles the M1 cataloger from ../src via
# Next's `experimental.externalDir`, so the image needs BOTH the root deps
# (viem/dotenv that src/ imports) and the web deps. better-sqlite3 is a native
# module — it's compiled from source inside the Linux build stage, never copied
# from the host (see .dockerignore).

# ── Build stage ─────────────────────────────────────────────────────────────
FROM node:20-bookworm-slim AS build
WORKDIR /app

# Toolchain for compiling better-sqlite3's native addon.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Root deps first (needed to resolve viem/dotenv imported by ../src at build).
COPY package.json package-lock.json ./
RUN npm ci

# Web deps (Linux-built better-sqlite3 binary lands here).
COPY web/package.json web/package-lock.json ./web/
RUN cd web && npm ci

# Sources. .dockerignore keeps host node_modules/.next/tests out, so these
# COPYs add source only and never clobber the installed deps above.
COPY tsconfig.json ./
COPY src ./src
COPY web ./web

ENV NEXT_TELEMETRY_DISABLED=1
RUN cd web && npm run build

# ── Runtime stage ───────────────────────────────────────────────────────────
FROM node:20-bookworm-slim AS runtime
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    # SQLite lives on a mounted volume so subscriptions survive restarts/deploys.
    EMISSARY_DB_PATH=/data/emissary.db
WORKDIR /app

# Built app + both dependency trees (non-standalone: reliable with externalDir
# + the native sqlite binding, at the cost of a larger image).
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/tsconfig.json ./tsconfig.json
COPY --from=build /app/src ./src
COPY --from=build /app/web ./web

# Persistent data dir owned by the unprivileged `node` user. Declaring it owned
# here means a fresh named volume inherits these perms on first mount.
RUN mkdir -p /data && chown -R node:node /data
VOLUME ["/data"]

USER node
WORKDIR /app/web
EXPOSE 3000

# Container-level liveness check (compose/orchestrators also use this). Uses
# Node's built-in fetch — no curl/wget needed in the slim image.
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "run", "start"]
