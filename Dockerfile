# Zero-VPS, $0 Docker image (Hugging Face Spaces / Koyeb / Render)
# Default port 7860 matches Hugging Face Spaces Docker SDK.
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Persist auth & SQLite DB in /data if mounted, otherwise local /app/.auth and /app/.data
ENV PORT=7860
ENV HOST=0.0.0.0
ENV MCP_TRANSPORT=http
ENV WA_AUTH_DIR=/app/.auth
ENV WA_DATA_DIR=/app/.data

EXPOSE 7860

CMD ["node", "dist/index.js", "--transport", "http"]
