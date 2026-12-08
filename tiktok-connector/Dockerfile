FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
RUN npx playwright install --with-deps chromium
COPY . .
EXPOSE 3003
CMD ["node", "src/index.js"]
