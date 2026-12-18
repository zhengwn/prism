"""Verify the desktop installer and unpack to a disposable folder for native tests."""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import tempfile
from pathlib import Path

from check_licenses import LICENSE_FILES, ROOT
from package_smoke import BUNDLE, EXE, VERSION, WIN


# Official trial run 49732545028. The checksum files alone are not a trust anchor.
RC1 = {
    "Prism_1.0.0-rc.1_x64-setup.exe": "0a0c31ed2256b41ccd5385e1cf3a8ca2b4b227f552e1a20d1772a09557ddb9ee",
    "Prism_1.0.0-rc.1_aarch64.dmg": "44e04528837ef5773be7183b85d325e903fd4363cbbe29544dfdda84a0c5950e",
}


def verify_artifact(artifact: Path, *, rc1: bool = False) -> None:
    expected = Path(str(artifact) + ".sha256").read_text().strip().split()
    with artifact.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if expected != [digest, artifact.name] or (rc1 and RC1.get(artifact.name) != digest):
        raise ValueError("Installer checksum mismatch")


def unpack(dest: Path, rc1_dir: Path | None = None) -> Path:
    if dest.exists():
        raise FileExistsError(f"Choose an unused test destination: {dest}")
    version = "1.0.0-rc.1" if rc1_dir else VERSION
    name = f"Prism_{version}_x64-setup.exe" if WIN else f"Prism_{version}_aarch64.dmg"
    folder = rc1_dir or BUNDLE / "bundle" / ("nsis" if WIN else "dmg")
    artifact = folder / name
    verify_artifact(artifact, rc1=rc1_dir is not None)
    if WIN:
        # Only run the actual NSIS installer on an ephemeral Windows CI host.
        import os

        if os.getenv("RUNNER_ENVIRONMENT") != "github-hosted":
            raise RuntimeError(
                "Automatic NSIS installation requires an isolated hosted runner"
            )
        subprocess.run([artifact, "/S", f"/D={dest}"], check=True, timeout=420)
        base = resources = dest
        app = base / "prism.exe"
    else:
        subprocess.run(["hdiutil", "verify", artifact], check=True)
        with tempfile.TemporaryDirectory() as mount:
            subprocess.run(
                [
                    "hdiutil",
                    "attach",
                    "-readonly",
                    "-nobrowse",
                    "-mountpoint",
                    mount,
                    artifact,
                ],
                check=True,
            )
            try:
                subprocess.run(
                    ["ditto", Path(mount) / "Prism.app", dest / "Prism.app"], check=True
                )
            finally:
                subprocess.run(["hdiutil", "detach", mount], check=True)
        base = dest / "Prism.app/Contents/MacOS"
        resources = base.parent / "Resources"
        app = base / "prism"
        if not rc1_dir:
            bundle = dest / "Prism.app"
            subprocess.run(["codesign", "--verify", "--deep", "--strict", bundle], check=True)
            runtime = resources / "prism-runtime"
            if not runtime.is_dir() or not runtime.resolve().is_relative_to(bundle.resolve()):
                raise ValueError("Missing bundled Python runtime")
            if (base.parent / "Frameworks").resolve() != runtime.resolve():
                raise ValueError("Unexpected Sidecar runtime path")
    if not app.is_file() or b"prism-native-result" in app.read_bytes():
        raise ValueError("Missing production shell or unexpected smoke probe")
    if (
        not (base / EXE).is_file()
        or not (resources / "mcp/prism-knowledge-base/SKILL.md").is_file()
    ):
        raise ValueError("Incomplete bundle")
    docs = resources / "docs"
    if not rc1_dir:
        for name in LICENSE_FILES:
            if (docs / name).read_text(encoding="utf-8") != (ROOT / name).read_text(encoding="utf-8"):
                raise ValueError(f"Incorrect bundled license file: {name}")
    for name in ("MANUAL", "PRIVACY", "TERMS", "TRIAL", "REFERENCE", "RELEASE"):
        assert (docs / f"{name}.md").stat().st_size > 0
    assert (
        json.loads((docs / "openapi.json").read_text(encoding="utf-8"))["info"][
            "version"
        ]
        == version
    )
    assert (
        json.loads((docs / "mcp-tools.json").read_text(encoding="utf-8"))["version"]
        == version
    )
    example = resources / "mcp" / ("windows.json" if WIN else "macos.json")
    server = json.loads(example.read_text(encoding="utf-8"))["mcpServers"]["prism"]
    assert server["args"] == ["mcp"] and server["command"].endswith(EXE)
    return base / EXE


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("dest", type=Path)
    parser.add_argument("--rc1-dir", type=Path, help="Directory with the archived RC1 installer and checksum")
    args = parser.parse_args()
    print(unpack(args.dest.resolve(), args.rc1_dir.resolve() if args.rc1_dir else None))
