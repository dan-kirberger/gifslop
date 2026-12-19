# ---- web UI
FROM node:22-bookworm-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

# ---- gifski (prebuilt release binary)
FROM debian:bookworm-slim AS gifski
ARG GIFSKI_VERSION=1.34.0
ADD https://github.com/ImageOptim/gifski/releases/download/${GIFSKI_VERSION}/gifski-${GIFSKI_VERSION}.tar.xz /tmp/gifski.tar.xz
RUN apt-get update && apt-get install -y --no-install-recommends xz-utils \
 && tar -xJf /tmp/gifski.tar.xz -C /tmp linux/gifski && chmod +x /tmp/linux/gifski

# ---- app
FROM python:3.12-slim-bookworm
# jellyfin-ffmpeg: modern ffmpeg with libplacebo (Dolby Vision -> SDR), zscale, and Intel QSV/VAAPI.
# mesa-vulkan-drivers gives libplacebo a Vulkan device: the Intel iGPU via /dev/dri, else software (lavapipe).
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg \
 && mkdir -p /etc/apt/keyrings \
 && curl -fsSL https://repo.jellyfin.org/jellyfin_team.gpg.key | gpg --dearmor -o /etc/apt/keyrings/jellyfin.gpg \
 && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/jellyfin.gpg] https://repo.jellyfin.org/debian bookworm main" \
      > /etc/apt/sources.list.d/jellyfin.list \
 && apt-get update && apt-get install -y --no-install-recommends jellyfin-ffmpeg7 mesa-vulkan-drivers libvulkan1 \
 && apt-get purge -y gnupg && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*

COPY --from=gifski /tmp/linux/gifski /usr/local/bin/gifski
WORKDIR /app
COPY server/ /app/server/
RUN pip install --no-cache-dir /app/server
COPY --from=web /web/dist /app/web

ENV GIFSLOP_MEDIA_ROOT=/media \
    GIFSLOP_DATA_DIR=/data \
    GIFSLOP_WEB_DIST=/app/web \
    GIFSLOP_FFMPEG=/usr/lib/jellyfin-ffmpeg/ffmpeg \
    GIFSLOP_FFPROBE=/usr/lib/jellyfin-ffmpeg/ffprobe \
    PYTHONUNBUFFERED=1
# Build identity (CI passes these; shown in the app and the container log). Last, so they
# don't invalidate the layers above.
ARG GIFSLOP_VERSION=dev
ARG GIFSLOP_COMMIT=
ARG GIFSLOP_BUILT=
ARG GIFSLOP_REPO=
ENV GIFSLOP_VERSION=${GIFSLOP_VERSION} \
    GIFSLOP_COMMIT=${GIFSLOP_COMMIT} \
    GIFSLOP_BUILT=${GIFSLOP_BUILT} \
    GIFSLOP_REPO=${GIFSLOP_REPO}
VOLUME /data
EXPOSE 8000
CMD ["uvicorn", "gifslop.main:app", "--host", "0.0.0.0", "--port", "8000"]
