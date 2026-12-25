FROM node:24-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY notification-backend.js push-transport.js server.js report-state.js persist-queue.js request-guards.js device-commands.js device-status.js ash-notification.js reception-live.js region_groups.json ./
COPY VERSION ./VERSION
COPY public ./public

ENV PORT=8080
EXPOSE 8080

CMD ["node", "server.js"]
