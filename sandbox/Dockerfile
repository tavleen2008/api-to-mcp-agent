FROM node:22-alpine

WORKDIR /app

# Sirf MCP server chalane ke liye zaroori packages
RUN npm init -y && npm install @modelcontextprotocol/server zod tsx
ENV NODE_PATH=/app/node_modules

# Non-root user taaki container ke andar bhi admin power na ho
USER node

ENTRYPOINT ["npx", "tsx", "/workspace/server.ts"]