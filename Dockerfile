FROM node:24-bookworm-slim
ENV NODE_ENV=production LISTEN_HOST=0.0.0.0
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY omni_sidecar/requirements.txt /tmp/glance-requirements.txt
RUN python3 -m venv /opt/glance-venv \
    && /opt/glance-venv/bin/pip install --no-cache-dir --only-binary=:all: -r /tmp/glance-requirements.txt \
    && /opt/glance-venv/bin/python -c "from av.codec import Codec; import aiortc; Codec('libx264','w'); Codec('libopus','w')" \
    && rm /tmp/glance-requirements.txt
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --chown=node:node *.mjs ./
COPY --chown=node:node omni_sidecar/*.py ./omni_sidecar/
COPY --chown=node:node public ./public
COPY --chown=node:node sdk ./sdk
COPY --chown=node:node plugins/lingzhu/ai_plugin.json plugins/lingzhu/openapi.yaml ./plugins/lingzhu/
USER node
EXPOSE 4387
CMD ["node", "container-entrypoint.mjs"]
