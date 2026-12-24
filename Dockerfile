FROM node:24-slim
WORKDIR /app
COPY package.json ./
COPY apps/api/src ./apps/api/src
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "apps/api/src/server.ts"]
