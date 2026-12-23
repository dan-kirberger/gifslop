"""Runtime configuration, all from environment variables (GIFSLOP_*)."""

import os
import shutil
from dataclasses import dataclass, field
from pathlib import Path


def _env(name: str, default: str = "") -> str:
    return os.environ.get(f"GIFSLOP_{name}", default)


@dataclass(frozen=True)
class Config:
    # Root of the (read-only) media mount. In Docker: /media. On a dev box: e.g. V:/
    media_root: Path = field(default_factory=lambda: Path(_env("MEDIA_ROOT", "/media")))
    # Writable dir for caches (thumbnails, proxies) and exports.
    data_dir: Path = field(default_factory=lambda: Path(_env("DATA_DIR", "./data")))
    # Comma-separated top-level folders of media_root to expose. Empty = all.
    libraries: tuple[str, ...] = field(
        default_factory=lambda: tuple(
            s.strip() for s in _env("LIBRARIES", "").split(",") if s.strip()
        )
    )
    ffmpeg: str = field(default_factory=lambda: _env("FFMPEG", shutil.which("ffmpeg") or "ffmpeg"))
    ffprobe: str = field(default_factory=lambda: _env("FFPROBE", shutil.which("ffprobe") or "ffprobe"))
    gifski: str | None = field(default_factory=lambda: _env("GIFSKI") or shutil.which("gifski"))
    # HDR/Dolby Vision handling: auto | libplacebo | zscale | none
    tonemap: str = field(default_factory=lambda: _env("TONEMAP", "auto"))
    # Optional decode acceleration passed to ffmpeg as -hwaccel <value> (e.g. qsv, cuda).
    hwaccel: str = field(default_factory=lambda: _env("HWACCEL", ""))
    # Max concurrent ffmpeg jobs for previews/thumbnails.
    workers: int = field(default_factory=lambda: int(_env("WORKERS", "4")))
    # Optional GPU worker (github.com/dan-kirberger/workhorse) for tracking, transcription and cutouts.
    gpu_url: str = field(default_factory=lambda: _env("GPU_URL", ""))
    gpu_token: str = field(default_factory=lambda: _env("GPU_TOKEN", ""))
    # Maximum size (MB) accepted for user-uploaded videos and GIFs.
    max_upload_mb: int = field(default_factory=lambda: max(1, int(_env("MAX_UPLOAD_MB", "250"))))
    # Optional OpenCV YuNet ONNX model for CPU face detection inside sticker images.
    yunet_model: str = field(default_factory=lambda: _env("YUNET_MODEL", ""))
    # Optional JSON file returning mocked {faces, people} regions for /api/regions without a GPU worker.
    regions_mock: str = field(default_factory=lambda: _env("REGIONS_MOCK", ""))
    # Frinkiac API base URL for Simpsons quote/moment search in the prompt wizard. Empty disables it.
    frinkiac_url: str = field(default_factory=lambda: _env("FRINKIAC_URL", "https://frinkiac.com").rstrip("/"))
    # Allowed Simpsons seasons for Frinkiac results (e.g. "2-9", "1-10", "2,4,7-9", or "all").
    frinkiac_seasons: str = field(default_factory=lambda: _env("FRINKIAC_SEASONS", "2-9"))

    @property
    def cache_dir(self) -> Path:
        return self.data_dir / "cache"

    @property
    def exports_dir(self) -> Path:
        return self.data_dir / "exports"

    @property
    def uploads_dir(self) -> Path:
        return self.data_dir / "uploads"


config = Config()
config.cache_dir.mkdir(parents=True, exist_ok=True)
config.exports_dir.mkdir(parents=True, exist_ok=True)
config.uploads_dir.mkdir(parents=True, exist_ok=True)

FONT_PATH = Path(__file__).parent / "fonts" / "Anton-Regular.ttf"
