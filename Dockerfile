# Same base as the published 0.2.5 image build (node:24-bookworm-slim, not digest-pinned).
FROM node:24-bookworm-slim
LABEL org.opencontainers.image.title="fastdog-agent" \
      org.opencontainers.image.description="Outbound agent for connecting a verified hostname to a local web service" \
      org.opencontainers.image.version="0.2.5" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.vendor="FastDog Networks" \
      org.opencontainers.image.source="https://github.com/fastdognetworks/fastdog-agent"
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY src/index.js src/backoff.js src/heartbeat.js ./agent/
COPY src/ws-frames.js src/raw-target.js src/cache-head.js src/tail.js ./agent/
COPY LICENSE NOTICE ./
USER node
ENTRYPOINT ["node", "agent/index.js"]
