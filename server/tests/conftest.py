"""Test setup: a throwaway media library + data dir, configured before gifslop is imported
(its config is read once at import time)."""

import os
import tempfile
from pathlib import Path

ROOT = Path(tempfile.mkdtemp(prefix="gifslop-test-"))
MEDIA = ROOT / "media"
DATA = ROOT / "data"

KODI_NFO = """<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>
<episodedetails>
    <title>Mole Hunt</title>
    <plot>Archer's expense account is way out of proportion, so he invents a mole.</plot>
</episodedetails>
"""

FILES = {
    "TV/The Simpsons/Season 4/The Simpsons - S04E01 - Kamp Krusty.mkv": "",
    "TV/The Simpsons/Season 4/The Simpsons - S04E02 - A Streetcar Named Marge.mkv": "",
    "TV/The Simpsons/Season 4/The Simpsons - S04E01 - Kamp Krusty.nfo": "  ASCII art, not XML  ",
    "TV/Archer (2009)/Season 1/Archer (2009) - S01E01 - Mole Hunt.mkv": "",
    "TV/Archer (2009)/Season 1/Archer (2009) - S01E01 - Mole Hunt.nfo": KODI_NFO,
    "TV/Show/Season 1/Show.S01E02.Mr.Plow.1080p.WEB-DL.x264-GRP.mkv": "",
    "TV/Show/Season 1/sample.mkv": "",
    "Movies/A Few Good Men (1992)/A Few Good Men (1992).mkv": "",
    "Movies/The Simpsons Movie (2007)/The Simpsons Movie (2007) Bluray-1080p.mkv": "",
}
for rel, body in FILES.items():
    p = MEDIA / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(body)

os.environ.update(
    GIFSLOP_MEDIA_ROOT=str(MEDIA),
    GIFSLOP_DATA_DIR=str(DATA),
    GIFSLOP_LIBRARIES="TV,Movies",
    GIFSLOP_GPU_URL="",
    GIFSLOP_FRINKIAC_URL="",
    GIFSLOP_TAILSCALE_SOCKET=str(ROOT / "no-tailscale.sock"),
    GIFSLOP_TAILSCALE_CLI=str(ROOT / "no-tailscale-cli"),
)
