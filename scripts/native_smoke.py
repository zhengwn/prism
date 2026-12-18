"""Run the dedicated test WebView against the release sidecar with a disposable profile."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from package_smoke import (
    DEFAULT_BIN,
    EXE,
    ROOT,
    WIN,
    fixture,
    isolated_env,
    stop,
    wait_closed,
)


PROBE_PORT = 18765  # Matches the debug native-smoke build only.


def build_probe() -> None:
    # Keep the test-only loopback port out of production's content policy.
    tauri = ROOT / "src-tauri"
    config = json.loads((tauri / "tauri.conf.json").read_text(encoding="utf-8"))
    csp = config["app"]["security"]["csp"].replace("127.0.0.1:8765", f"127.0.0.1:{PROBE_PORT}")
    override = {"app": {"security": {"csp": csp}}}
    subprocess.run(
        ["cargo", "build", "--locked", "--manifest-path", str(tauri / "Cargo.toml"), "--features", "native-smoke"],
        cwd=ROOT, env={**os.environ, "TAURI_CONFIG": json.dumps(override)}, check=True,
    )


@contextmanager
def probe_profile() -> Iterator[Path]:
    # WebView2's browser process may briefly own metrics files after the
    # Tauri window exits. Retry only transient Windows filesystem errors.
    profile = tempfile.TemporaryDirectory(prefix="Prism WebView ")
    root = Path(profile.name).resolve()
    try:
        yield root
    finally:
        deadline = time.monotonic() + 15
        while True:
            try:
                profile.cleanup()
                if root.exists():
                    raise RuntimeError("WebView test profile was not removed")
                break
            except OSError as exc:
                if not WIN or getattr(exc, "winerror", None) not in (5, 32, 33, 145) or time.monotonic() >= deadline:
                    raise
                time.sleep(0.25)


def run(binary: Path) -> None:
    name = "prism.exe" if WIN else "prism"
    probe = ROOT / "src-tauri/target/debug" / name
    if b"prism-native-result" not in probe.read_bytes():
        raise RuntimeError("Build the debug native-smoke feature first")
    with socket.socket() as sock:
        # Match the Rust loopback listener on Unix after a clean exit
        # leaves TCP connections in TIME_WAIT. Never share a live port.
        if not WIN:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", PROBE_PORT))  # Never reuse another app's listener.
    with probe_profile() as root, fixture() as port:
        env = isolated_env(root)
        env.update(
            PRISM_FIXTURE_PORT=str(port),
            WEBVIEW2_USER_DATA_FOLDER=str(root / "webview"),
        )
        if WIN:
            # The hosted desktop can be occluded while the probe is running.
            env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = (
                "--disable-background-timer-throttling --disable-renderer-backgrounding "
                "--disable-backgrounding-occluded-windows"
            )
            for folder, relative in (("LOCALAPPDATA", "Local"), ("APPDATA", "Roaming")):
                path = root / relative
                path.mkdir()
                env[folder] = str(path)
        data = Path(env["PRISM_DATA_DIR"])
        (data / ".native-smoke").touch()
        exe = root / name
        shutil.copy2(probe, exe)
        shutil.copy2(binary, root / EXE)
        # Outside Contents/MacOS the PyInstaller launcher looks in _internal.
        runtime = binary.resolve().parent.parent / "Resources" / "prism-runtime"
        if not WIN and runtime.is_dir():
            (root / "_internal").symlink_to(runtime, target_is_directory=True)
        log = root / "native.log"
        with log.open("wb") as stream:
            proc = subprocess.Popen(
                [exe],
                cwd=root,
                env=env,
                start_new_session=not WIN,
                stdout=stream,
                stderr=subprocess.STDOUT,
            )
            try:
                code = proc.wait(timeout=330)
            except subprocess.TimeoutExpired as exc:
                progress = data / "native-phase.txt"
                phase = progress.read_text(encoding="utf-8") if progress.is_file() else "before startup"
                finished = (data / "native-result.json").is_file()
                raise TimeoutError(f"WebView timeout in {phase}, result recorded={finished}") from exc
            finally:
                stop(proc)
        diagnostics = log.read_text(encoding="utf-8", errors="replace")
        assert code == 0, diagnostics[-3000:]
        assert "Traceback (most recent call last)" not in diagnostics, diagnostics[
            -3000:
        ]
        wait_closed(PROBE_PORT)
        result = json.loads((data / "native-result.json").read_text(encoding="utf-8"))
        print("WebView", result)
        assert result["ok"] and "notification-request" in result["steps"]
        assert b"prism-native-test-only" not in (data / "keystore.json").read_bytes()
        assert (data / "keystore.key").stat().st_size == 32
        assert (data / "data.db").is_file()
        assert len(list((data / "backups").glob("prism-*.json"))) == 1
        if WIN:
            assert not (root / "%SystemDrive%").exists(), "unexpanded Windows cache path"
    print("Isolated keystore, native shell exit, profile and Sidecar port cleanup OK")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=DEFAULT_BIN)
    parser.add_argument("--build", action="store_true")
    args = parser.parse_args()
    if args.build:
        build_probe()
    run(args.binary)
