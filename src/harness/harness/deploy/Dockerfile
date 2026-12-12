# Supply the release digest with --build-arg NODE_IMAGE=node:24.18.0-bookworm-slim@sha256:<64-hex-digest>.
ARG NODE_IMAGE=node:24.18.0-bookworm-slim
FROM ${NODE_IMAGE}

RUN groupadd --gid 10001 neral \
    && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /tmp --shell /usr/sbin/nologin neral \
    && install -d -o 10001 -g 10001 -m 0700 /var/lib/neral/outputs /var/lib/neral/sandbox-link /var/lib/neral/plugin-link \
    && install -o 10001 -g 10001 -m 0600 /dev/null /var/lib/neral/sandbox-link/.keep \
    && install -o 10001 -g 10001 -m 0600 /dev/null /var/lib/neral/plugin-link/.keep

WORKDIR /opt/neral
COPY harness/package.json harness/package-lock.json ./harness/
RUN npm ci --prefix ./harness --omit=dev --ignore-scripts --no-audit --no-fund
COPY harness/src/ ./harness/src/
COPY harness/migrations/ ./harness/migrations/

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4320 \
    HOME=/tmp \
    TMPDIR=/tmp

USER 10001:10001
EXPOSE 4320
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=4 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4320/healthz',{signal:AbortSignal.timeout(3000),redirect:'error'}).then(r=>{process.exitCode=r.status===200?0:1},()=>{process.exitCode=1})"]
CMD ["node", "harness/src/api/main.mjs"]
