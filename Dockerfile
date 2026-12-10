FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
ENV NODE_ENV=production
ENV PORT=8080
# Journal + compile cache live here: mount it as a persistent volume so a restart keeps every night.
ENV DATA_DIR=/app/data
VOLUME /app/data
EXPOSE 8080
CMD ["node", "src/server.js"]
