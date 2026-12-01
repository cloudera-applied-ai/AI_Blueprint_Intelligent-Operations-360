# syntax=docker/dockerfile:1

# Node 22 to match what 01_installer/install.py provisioned via nvm.
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json* ./
# Use a lockfile when present, fall back to install on a fresh checkout.
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi

FROM node:22-alpine AS runtime
WORKDIR /app

# tini for correct signal forwarding: the simulator's graceful shutdown flushes
# pending records to Postgres, and it needs to actually receive SIGTERM.
RUN apk add --no-cache tini

ENV NODE_ENV=production \
    TZ=UTC \
    NODE_OPTIONS="--max-old-space-size=1536"

COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY scripts ./scripts
COPY db ./db

# Run unprivileged. The node image already ships a uid 1000 'node' user.
RUN mkdir -p /app/data && chown -R node:node /app
USER node

EXPOSE 8100

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/index.js"]
