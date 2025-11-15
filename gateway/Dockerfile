FROM node:18-alpine AS builder
WORKDIR /app
RUN apk add --no-cache libc6-compat
COPY package.json package-lock.json ./
RUN npm install

COPY . .
RUN npm run build

FROM node:18-alpine
RUN apk add --no-cache netcat-openbsd curl libc6-compat bash

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm install --prod

COPY --from=builder /app/ ./

ARG PGDUMP_TARGET_MAJOR=12
RUN apk add --no-cache bash postgresql${PGDUMP_TARGET_MAJOR}-client

USER node
ENV NODE_ENV="production"
CMD ["node", "/app/out/start.js"]
