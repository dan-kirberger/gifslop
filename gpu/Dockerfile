# gifslop GPU worker: object tracking (SAM 2.1), speech-to-text (Whisper), background removal (BiRefNet).
# cu128 wheels are required for RTX 50-series (Blackwell, sm_120).
FROM pytorch/pytorch:2.8.0-cuda12.8-cudnn9-runtime

ENV DEBIAN_FRONTEND=noninteractive \
    PIP_NO_CACHE_DIR=1 \
    PYTHONUNBUFFERED=1 \
    HF_HOME=/models \
    SAM2_BUILD_CUDA=0

RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
# Pin the torch that ships with the image so nothing drags in a different CUDA build.
RUN pip freeze | grep -iE '^(torch|torchvision|torchaudio)==' > /tmp/pins.txt \
 && pip install -c /tmp/pins.txt -r requirements.txt \
 && pip install -c /tmp/pins.txt --no-build-isolation "git+https://github.com/facebookresearch/sam2.git"

COPY worker.py .
EXPOSE 8770
CMD ["uvicorn", "worker:app", "--host", "0.0.0.0", "--port", "8770"]
