# fai relay — minimal NIP-01 relay container
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
ENV FAI_RELAY_PORT=7777 FAI_DIR=/data
VOLUME /data
EXPOSE 7777
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:7777/healthz || exit 1
CMD ["node", "src/cli.mjs", "relay", "--port=7777", "--data=/data/relay.jsonl"]