# syntax=docker/dockerfile:1

# Node 22 to match the generator image and package.json "engines".
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# Build the frontend. VITE_* values are baked into the bundle at build time, so
# the generator's browser-facing URL is a build argument, not a runtime env var.
FROM deps AS web
ARG VITE_BACKEND_URL=http://localhost:8100
ENV VITE_BACKEND_URL=${VITE_BACKEND_URL}
COPY web ./web
RUN npm run build

# Test image: full dev dependencies, source and tests. Runs `npm test` by default.
FROM deps AS test
ENV TZ=UTC
COPY . .
CMD ["npm", "test"]

FROM node:22-alpine AS runtime
WORKDIR /app
RUN apk add --no-cache tini
ENV NODE_ENV=production \
    TZ=UTC

RUN chown node:node /app
USER node
# Owned by node at copy time; a chown -R over node_modules afterwards takes minutes.
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node server ./server
COPY --chown=node:node --from=web /app/web/dist ./web/dist
# Mount point for the harness audit trail; created as node so a fresh named
# volume inherits the ownership.
RUN mkdir -p /app/data/harness

EXPOSE 8300

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server/index.js"]
