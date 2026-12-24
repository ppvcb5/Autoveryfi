# ---------------------------------------------------------------------------
# Auto Verify — production image for Railway / docker-compose
# ---------------------------------------------------------------------------

# ---- Stage 1: build the Live Stream Assistant Python stack ----------------
# Debian Bookworm ships Python 3.11, so Stage 1 uses python:3.11-slim-bookworm
# to guarantee ABI compatibility for compiled native wheels (tgcrypto/py-tgcalls).
FROM python:3.11-slim-bookworm AS lsdeps

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential \
        python3-dev \
        libssl-dev \
        libffi-dev \
        pkg-config \
    && rm -rf /var/lib/apt/lists/*

COPY services/livestream/requirements.txt /tmp/ls-requirements.txt
RUN python -m pip install --no-cache-dir --upgrade pip \
    && python -m pip install --no-cache-dir --prefer-binary --target /opt/lsdeps -r /tmp/ls-requirements.txt

# ---- Final image ----------------------------------------------------------
FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        chromium \
        fonts-liberation \
        fonts-noto-color-emoji \
        ca-certificates \
        ffmpeg \
        python3 \
    && rm -rf /var/lib/apt/lists/*

# Prebuilt worker stack (Pyrogram, PyTgCalls, tgcrypto, yt-dlp).
COPY --from=lsdeps /opt/lsdeps /opt/lsdeps
RUN ln -sf /opt/lsdeps/bin/yt-dlp /usr/local/bin/yt-dlp || true

ENV PYTHONPATH=/opt/lsdeps

# Puppeteer: skip bundled browser download, point at system Chromium.
ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    NODE_ENV=production \
    TZ=Asia/Dhaka

WORKDIR /app

# Dependencies first, so source-only changes don't bust the install layer.
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev || npm install --omit=dev --legacy-peer-deps

# Application source.
COPY . .

RUN mkdir -p /app/backups /app/web/uploads \
    && chown -R node:node /app
USER node

# Railway injects PORT and proxies to it; server.js reads process.env.PORT.
EXPOSE 3000

CMD ["node", "server.js"]
