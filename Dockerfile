FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY tsconfig.json ./
COPY server ./server
COPY scripts ./scripts
COPY data ./data
COPY --from=build /app/web/dist ./web/dist
RUN mkdir .data && chown node .data
USER node
EXPOSE 8787
CMD ["node", "--import", "tsx", "server/src/index.ts"]
