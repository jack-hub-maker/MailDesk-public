FROM node:24-bookworm-slim AS build
WORKDIR /opt/maildesk
COPY package*.json ./
RUN npm ci
COPY server ./server
COPY web ./web
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates poppler-utils python3-openpyxl python3-xlrd && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /opt/maildesk
COPY --from=build /opt/maildesk/package.json .
COPY --from=build /opt/maildesk/node_modules ./node_modules
COPY --from=build /opt/maildesk/dist ./dist
COPY server/attachment-text.py ./dist/server/attachment-text.py
USER node
CMD ["node", "dist/server/app.js"]
