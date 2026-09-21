# syntax=docker/dockerfile:1

# ---------- build: compile TypeScript ----------
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build && npm prune --omit=dev

# ---------- runtime: Node + Python + FFmpeg + Instaloader + yt-dlp ----------
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# Debian's ffmpeg is built with libfreetype/fontconfig (drawtext works); DejaVu for the watermark.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv fonts-dejavu-core ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY scripts/requirements.txt ./scripts/requirements.txt
RUN python3 -m venv /opt/pyenv \
 && /opt/pyenv/bin/pip install --no-cache-dir -r scripts/requirements.txt

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY scripts/instaloader_helper.py ./scripts/instaloader_helper.py

ENV FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe \
    PYTHON_PATH=/opt/pyenv/bin/python \
    YTDLP_PATH=/opt/pyenv/bin/yt-dlp \
    INSTALOADER_HELPER_PATH=/app/scripts/instaloader_helper.py \
    WATERMARK_FONT_PATH=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf \
    TEMP_DIR=/app/temp \
    PORT=3000

# Unprivileged user; temp dir is the only writable location.
RUN mkdir -p /app/temp && chown -R node:node /app/temp
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# tini forwards SIGTERM so graceful shutdown runs.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/src/server.js"]
