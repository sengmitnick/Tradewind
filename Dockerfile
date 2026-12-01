FROM node:24-bookworm-slim
ENV NODE_ENV=production LISTEN_HOST=0.0.0.0
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --chown=node:node *.mjs ./
COPY --chown=node:node public ./public
COPY --chown=node:node sdk ./sdk
COPY --chown=node:node plugins/lingzhu/ai_plugin.json plugins/lingzhu/openapi.yaml ./plugins/lingzhu/
USER node
EXPOSE 4387
CMD ["node", "server.mjs"]
