"""Launch the unmodified installed desktop executable, then request a normal quit."""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import tempfile
import time
from pathlib import Path
from urllib.request import ProxyHandler, build_opener

from package_smoke import VERSION, WIN, isolated_env, stop, wait_closed


def quit_app(pid: int) -> None:
    if WIN:
        subprocess.run(
            [
                "powershell.exe",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                f"if (-not (Get-Process -Id {pid}).CloseMainWindow()) {{ exit 1 }}",
            ],
            check=True,
            timeout=15,
        )
    else:
        subprocess.run(
            [
                "osascript",
                "-l",
                "JavaScript",
                "-e",
                f'ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationWithProcessIdentifier({pid}).terminate',
            ],
            check=True,
            timeout=15,
        )


def run(binary: Path) -> None:
    # Windows Known Folders can ignore USERPROFILE. Never run this release
    # probe on someone's Windows desktop with an existing native keychain.
    if WIN and os.getenv("RUNNER_ENVIRONMENT") != "github-hosted":
        raise RuntimeError("Windows release launch needs a disposable runner")
    exe = binary.with_name("prism.exe" if WIN else "prism")
    with socket.socket() as sock:
        # Match the Rust loopback listener on Unix after a clean exit
        # leaves TCP connections in TIME_WAIT. Never share a live port.
        if not WIN:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", 8765))
    with tempfile.TemporaryDirectory(prefix="Prism release ") as tmp:
        root = Path(tmp).resolve()
        env = isolated_env(root)
        data = Path(env["PRISM_DATA_DIR"])
        # No OS credential migration during automation.
        keystore = Path.home() / ".prism" if WIN else data
        keystore.mkdir(exist_ok=True)
        with (keystore / "keystore.json").open("x", encoding="utf-8") as file:
            json.dump({"version": 1, "providers": {}}, file)
        if WIN:
            env.update(
                LOCALAPPDATA=os.environ["LOCALAPPDATA"],
                APPDATA=os.environ["APPDATA"],
                WEBVIEW2_USER_DATA_FOLDER=str(root / "webview"),
            )
        started = time.monotonic()
        proc = subprocess.Popen([exe], cwd=root, env=env, start_new_session=not WIN)
        opener = build_opener(ProxyHandler({}))
        try:
            for _ in range(600):
                if proc.poll() is not None:
                    raise RuntimeError("Installed app exited early")
                try:
                    with opener.open(
                        "http://127.0.0.1:8765/health", timeout=4
                    ) as response:
                        health = json.load(response)
                    break
                except OSError:
                    time.sleep(0.2)
            else:
                raise TimeoutError("No Sidecar health from the installed application")
            assert health["version"] == VERSION and health["sourcesCount"] == 8
            assert Path(health["dbPath"]).resolve() == data / "data.db"
            assert not health["distillerConfigured"]
            print("Installed app started its own isolated Sidecar", VERSION)
            print(f"Launch to isolated HTTP health: {time.monotonic() - started:.3f}s")
            quit_app(proc.pid)
            assert proc.wait(timeout=25) == 0
        finally:
            stop(proc)
        wait_closed(8765)
        print("Installed app quit and released port 8765")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, required=True)
    run(parser.parse_args().binary.resolve())
