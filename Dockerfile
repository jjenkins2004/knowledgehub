FROM node:22-alpine
# glob and grep run ripgrep.
RUN apk add --no-cache ripgrep
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev
CMD ["node", "dist/server.js"]
