FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY src ./src
COPY simulator ./simulator

EXPOSE 3000

CMD ["node", "src/server.js"]
