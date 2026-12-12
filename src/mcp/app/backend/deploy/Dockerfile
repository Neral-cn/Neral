ARG NERAL_NODE_IMAGE=node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c
FROM ${NERAL_NODE_IMAGE}
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && install -d -o node -g node -m 0700 /var/lib/neral /var/lib/neral/backups
COPY src/ ./src/
COPY scripts/host-control.mjs scripts/neral-file-client.mjs ./scripts/
ENV NODE_ENV=production NERAL_DATA=/var/lib/neral NERAL_HTTP_BIND=127.0.0.1 NERAL_PORT=4380
USER node
CMD ["node", "src/api/server.mjs"]
