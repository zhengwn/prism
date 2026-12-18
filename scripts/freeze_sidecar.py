"""Freeze one native Python runtime for HTTP + MCP using the host toolchain."""

from __future__ import annotations

import platform
import shutil
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def check_sqlite() -> None:
    """Reject a runtime that would silently disable semantic search in the bundle."""
    import sqlite_vec

    with closing(sqlite3.connect(":memory:")) as db:
        try:
            db.enable_load_extension(True)
            try:
                sqlite_vec.load(db)
            finally:
                db.enable_load_extension(False)
            db.execute("CREATE VIRTUAL TABLE probe USING vec0(embedding float[2])")
        except (AttributeError, sqlite3.Error) as error:
            raise SystemExit(
                f"{sys.executable} cannot load sqlite-vec: {error}. "
                "Use uv sync --project python --managed-python --python 3.13.13 --locked"
            ) from error
        print(
            f"SQLite {sqlite3.sqlite_version}, sqlite-vec {db.execute('SELECT vec_version()').fetchone()[0]}",
            flush=True,
        )


def freeze(mac_dist: Path | None = None) -> Path:
    check_sqlite()
    rust = subprocess.check_output(["rustc", "-vV"], text=True)
    triple = next(
        row.removeprefix("host: ")
        for row in rust.splitlines()
        if row.startswith("host: ")
    )
    windows = sys.platform == "win32"
    machine = (
        platform.machine()
        .lower()
        .replace("amd64", "x86_64")
        .replace("arm64", "aarch64")
    )
    if not triple.startswith(machine + "-") or windows != ("windows" in triple):
        raise SystemExit(
            f"Python architecture {machine} incompatible with Rust host {triple}"
        )
    ext = ".exe" if windows else ""
    command = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--onedir" if mac_dist else "--onefile",
        "--name",
        "prism-sidecar",
        "--clean",
        "--noconfirm",
        "--additional-hooks-dir",
        str(ROOT / "python/packaging/hooks"),
    ]
    if mac_dist:
        if sys.platform != "darwin":
            raise SystemExit("Directory bundles require macOS")
        command.extend([
            "--distpath", str(mac_dist),
            "--workpath", str(mac_dist.parent / "work"),
            "--specpath", str(mac_dist.parent),
        ])
    # Prism uses neither AWS providers nor Hugging Face's optional Xet
    # downloader. Revisit these exclusions when adding new model providers.
    for module in ("boto3", "botocore", "s3transfer", "hf_xet", "pytest", "_pytest"):
        command.extend(["--exclude-module", module])
    # Several providers import lazily. sqlite_vec also needs its native extension.
    for package in (
        "yt_dlp",
        "bilibili_api",
        "uvicorn",
        "tiktoken",
        "sqlite_vec",
    ):
        command.extend(["--collect-all", package])
    command.extend(
        [
            "--collect-submodules",
            "prism_sidecar",
            "--copy-metadata",
            "mcp",
            "--copy-metadata",
            "tiktoken",
        ]
    )
    for module in (
        "prism_sidecar.app",
        "prism_sidecar.mcp_server",
        "httptools",
        "tiktoken_ext",
        "tiktoken_ext.openai_public",
        "anyio._backends._asyncio",
    ):
        command.extend(["--hidden-import", module])
    if not windows:
        command.extend(["--hidden-import", "uvloop"])
    subprocess.run([*command, "packaging/entry.py"], cwd=ROOT / "python", check=True)
    output = ROOT / "src-tauri" / "binaries" / f"prism-sidecar-{triple}{ext}"
    output.parent.mkdir(parents=True, exist_ok=True)
    dist = mac_dist / "prism-sidecar" if mac_dist else ROOT / "python" / "dist"
    shutil.copy2(dist / f"prism-sidecar{ext}", output)
    print(f"Frozen HTTP + MCP binary: {output} ({output.stat().st_size:,} bytes)")
    return output


if __name__ == "__main__":
    freeze()
