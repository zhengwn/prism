"""Offline consistency checks for Prism's license and the checked-in notice index."""

import hashlib
import json
import re
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LICENSE_FILES = ("LICENSE", "THIRD_PARTY_NOTICES.md", "THIRD_PARTY_LICENSES.txt")
SPDX = "GPL-3.0-or-later"
GPL_SHA256 = "3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986"


def check_licenses(root: Path = ROOT) -> None:
    def read(name: str) -> str:
        return (root / name).read_text(encoding="utf-8")

    gpl = read("LICENSE")
    if hashlib.sha256(gpl.encode()).hexdigest() != GPL_SHA256:
        raise ValueError("LICENSE differs from GNU's GPL v3 text")
    npm = json.loads(read("package-lock.json"))["packages"]
    declarations = {
        "package.json": json.loads(read("package.json")),
        "package-lock.json": npm[""],
        "python/pyproject.toml": tomllib.loads(read("python/pyproject.toml"))[
            "project"
        ],
        "src-tauri/Cargo.toml": tomllib.loads(read("src-tauri/Cargo.toml"))["package"],
    }
    for name, package in declarations.items():
        if package.get("license") != SPDX:
            raise ValueError(f"Expected {SPDX} in {name}")
    for name in ("README.md", "THIRD_PARTY_NOTICES.md"):
        if SPDX not in read(name):
            raise ValueError(f"Missing explicit later-version grant in {name}")

    expected = {
        ("npm", path.split("node_modules/")[-1], pkg["version"])
        for path, pkg in npm.items()
        if path and not pkg.get("dev")
    }
    for eco, path in (("PyPI", "python/uv.lock"), ("Cargo", "src-tauri/Cargo.lock")):
        for pkg in tomllib.loads(read(path))["package"]:
            if pkg.get("source") and pkg["name"] != "prism-sidecar":
                expected.add((eco, pkg["name"], pkg["version"]))

    index, *sections = re.split(
        r"^===== ([0-9a-f]{12}) =====\n\n", read("THIRD_PARTY_LICENSES.txt"), flags=re.M
    )
    texts = {}
    for key, text in zip(sections[::2], sections[1::2], strict=True):
        if (
            key in texts
            or hashlib.sha256(text.rstrip("\n").encode()).hexdigest()[:12] != key
        ):
            raise ValueError(f"Corrupt or duplicate notice {key}")
        texts[key] = text
    referenced = set()
    found = set()
    runtime = False
    for line in index.splitlines():
        if not line.startswith(("npm | ", "PyPI | ", "Cargo | ", "runtime | ")):
            continue
        eco, name, version, license_id, refs, url = line.split(" | ")
        if not license_id or license_id == "UNKNOWN" or not url.startswith("https://"):
            raise ValueError(f"Incomplete attribution for {name}")
        if eco == "PyPI" and name == "sgmllib3k":
            raise ValueError("Legacy SGML port has unspecified BSD terms. Review the feedparser dependency.")
        if eco == "PyPI" and name == "feedparser-sgmllib":
            if license_id != "PSF-2.0" or not any(
                "PYTHON SOFTWARE FOUNDATION LICENSE VERSION 2" in texts.get(key, "")
                for key in refs.split(",")
            ):
                raise ValueError("Review the feedparser-sgmllib license and PSF notice")
        if name == "bilibili-api-python":
            if license_id != SPDX or not any(
                texts.get(key, "").rstrip() == gpl.rstrip() for key in refs.split(",")
            ):
                raise ValueError("Review upstream Bilibili license")
        if eco == "runtime" and name == "CPython":
            runtime = bool(version and refs)
        referenced.update(refs.split(","))
        if eco != "runtime":
            if (eco, name, version) in found:
                raise ValueError(f"Duplicate attribution for {name} {version}")
            found.add((eco, name, version))
    if not runtime:
        raise ValueError("Missing runtime attribution")
    if expected != found:
        raise ValueError(
            f"Update THIRD_PARTY_LICENSES.txt for {sorted(expected ^ found)}"
        )
    if referenced != texts.keys():
        raise ValueError(
            f"Missing or unused license texts: {sorted(referenced ^ texts.keys())}"
        )


if __name__ == "__main__":
    check_licenses()
    print(f"Verified {SPDX}, lockfile coverage and third-party text references")
