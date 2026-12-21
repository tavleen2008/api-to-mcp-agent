FROM node:22-alpine

WORKDIR /app

# Sirf MCP server chalane ke liye zaroori packages
RUN npm init -y && npm install @modelcontextprotocol/server zod tsx undici
ENV NODE_PATH=/app/node_modules

COPY proxy-preload.mjs /app/proxy-preload.mjs
ENV NODE_OPTIONS="--import /app/proxy-preload.mjs"

# Non-root user taaki container ke andar bhi admin power na ho
USER node

ENTRYPOINT ["npx", "tsx", "/workspace/server.ts"]