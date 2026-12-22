FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY scripts/migrate.mjs ./scripts/migrate.mjs
COPY db/migrations ./db/migrations
COPY apps/api/src ./apps/api/src
EXPOSE 8080
USER node
CMD ["sh", "-c", "node scripts/migrate.mjs && exec node apps/api/src/server.ts"]
