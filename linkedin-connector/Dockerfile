FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
# Installs Chromium + whatever system libs it needs, matched to the exact
# playwright version resolved above — not pinned to a separate base-image tag,
# so it always matches package.json regardless of which patch version installed.
RUN npx playwright install --with-deps chromium
COPY . .
EXPOSE 3002
CMD ["node", "src/index.js"]
