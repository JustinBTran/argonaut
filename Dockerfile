FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
USER node
# Mount a folder holding argonaut.json, the key file and .env at /data.
CMD ["node", "cli.js", "run", "--config", "/data/argonaut.json"]
