"""Check the real import graph in a fresh interpreter, independent of pytest collection."""

import os
import subprocess
import sys
from pathlib import Path


def test_http_startup_does_not_load_video_sdks(tmp_path):
    subprocess.run(
        [
            sys.executable,
            "-c",
            """
import sys
from concurrent.futures import ThreadPoolExecutor
import prism_sidecar.app
from prism_sidecar.fetchers.registry import get_fetcher
from prism_sidecar.models import Source, SourceKind

def select(kind):
    return get_fetcher(Source(id="probe", name="Test", kind=kind, url="https://example.org"))

select(SourceKind.rss)
assert "bilibili_api" not in sys.modules
assert "yt_dlp" not in sys.modules
with ThreadPoolExecutor(max_workers=1) as worker:
    for kind, sdk in [(SourceKind.bilibili, "bilibili_api"), (SourceKind.youtube, "yt_dlp")]:
        assert worker.submit(select, kind).result() is select(kind)
        assert sdk in sys.modules, sdk
from prism_sidecar.fetchers import bilibili, youtube
assert bilibili._bili_user and bilibili._bili_video and youtube._yt_dlp
""",
        ],
        cwd=Path(__file__).resolve().parents[1],
        env={**os.environ, "PRISM_DATA_DIR": str(tmp_path), "PRISM_DAILY_SYNC_DISABLED": "1"},
        check=True,
        timeout=60,
    )
