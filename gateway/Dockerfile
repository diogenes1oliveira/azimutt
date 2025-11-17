FROM node:18-alpine AS builder
WORKDIR /app
RUN apk add --no-cache libc6-compat
COPY package.json package-lock.json ./
RUN npm install

COPY . .
RUN npm run build

FROM node:18-alpine
RUN apk add --no-cache netcat-openbsd curl libc6-compat bash doas ca-certificates

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm install --prod

COPY --from=builder /app/ ./

USER node
ENV NODE_ENV="production" \
    NODE_EXTRA_CA_CERTS="/etc/ssl/certs/ca-certificates.crt"

COPY ./docker-entrypoint.sh /docker-entrypoint.sh
COPY ./docker-entrypoint-init.d/ /docker-entrypoint-init.d/
ENTRYPOINT ["/docker-entrypoint.sh"]

CMD ["node", "/app/out/start.js"]
