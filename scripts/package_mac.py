"""Build and verify a local Apple Silicon trial image without a signing account."""

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from check_install import unpack
from freeze_sidecar import ROOT, freeze
from package_smoke import BUNDLE, EXE, VERSION, service


def build() -> None:
    if sys.platform != "darwin":
        raise SystemExit("package:mac requires macOS")
    with tempfile.TemporaryDirectory(prefix="prism-package-") as tmp:
        staging = Path(tmp)
        dist = staging / "dist"
        launcher = freeze(dist)
        # This target is local-only. Never use credentials inherited from a release job.
        env = {k: v for k, v in os.environ.items() if not k.startswith("APPLE_")}
        subprocess.run(
            [
                "tauri",
                "build",
                "--config",
                "src-tauri/tauri.bundle.conf.json",
                "--features",
                "bundled-sidecar",
                "--bundles",
                "app",
            ],
            cwd=ROOT,
            env=env,
            check=True,
        )
        bundle = BUNDLE / "bundle"
        app = bundle / "macos" / "Prism.app"
        contents = app / "Contents"
        # In a .app, the macOS bootloader resolves dependencies via Frameworks.
        # Keep Python data under Resources so dist-info directories aren't treated
        # as nested code bundles. Preserve the SDKs' own signatures and symlinks.
        runtime = contents / "Resources" / "prism-runtime"
        if runtime.exists() or runtime.is_symlink():
            raise FileExistsError("Expected a clean Tauri application bundle")
        shutil.move(dist / EXE / "_internal", runtime)
        (contents / "Frameworks").symlink_to(
            "Resources/prism-runtime", target_is_directory=True
        )
        subprocess.run(
            ["codesign", "--force", "--sign", "-", "--timestamp=none", app], check=True
        )
        subprocess.run(["codesign", "--verify", "--deep", "--strict", app], check=True)

        image = staging / "image"
        image.mkdir()
        subprocess.run(["ditto", app, image / app.name], check=True)
        (image / "Applications").symlink_to("/Applications", target_is_directory=True)
        dmg = bundle / "dmg" / f"Prism_{VERSION}_aarch64.dmg"
        dmg.parent.mkdir(exist_ok=True)
        # Apple Silicon targets macOS 11+, which supports ULMO (LZMA).
        # Compress once at distribution time instead of extracting on each launch.
        subprocess.run(
            [
                "hdiutil",
                "create",
                "-volname",
                "Prism",
                "-srcfolder",
                image,
                "-format",
                "ULMO",
                "-fs",
                "HFS+",
                "-ov",
                dmg,
            ],
            check=True,
        )
        subprocess.run(["node", "scripts/release-checksums.mjs"], cwd=ROOT, check=True)
        installed = unpack(staging / "installed")
        if installed.read_bytes() != launcher.read_bytes():
            raise ValueError("Bundling changed the signed Sidecar launcher")
        # Signing alone cannot detect a rejected Python dylib. Require an actual
        # HTTP startup with a disposable database before publishing the download page.
        with service(installed, staging / "profile"):
            print("Installed Sidecar health check passed")


if __name__ == "__main__":
    build()
