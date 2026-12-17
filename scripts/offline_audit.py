"""Offline preflight before publishing source. Never print matched text or user paths."""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
import tomllib
from collections import Counter
from importlib import metadata
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SENSITIVE = re.compile(
    rb"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|prism_agent_[A-Za-z0-9_-]{43}"
    rb"|(?:sk-(?:proj-)?|gh[pousr]_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{24,}"
    rb"|AKIA[A-Z0-9]{16}|https?://[^/\s:@]{1,80}:[^/\s@]{6,200}@"
    rb"|(?:_authToken|PRISM_API_TOKEN|DEEPSEEK_API_KEY|MINIMAX_API_KEY)\s*[:=]\s*['\"]?[A-Za-z0-9_-]{24,}"
)
PRIVATE = re.compile(
    r"(^|/)(?:\.env(?:\..*)?|secrets/.*|\.prism/.*|keystore\.json|auth\.json|.*\.(?:pem|key|db|sqlite3?|p12|pfx))$",
    re.I,
)


# Exact synthetic literals reviewed in the Rust keystore/keychain fixtures.
# Match individual values only. A new secret in a reviewed file still fails.
FIXTURES = {
    "40b2b4f9ed392d37fd34549689941f11650ce219de8aa1d38764d69bd150ed62",
    "e6c3a31cda6c601863cb6d057e2f37c68f997536c0bfef987a300ca72b63437a",
    "45c31d0215cbd4fad9934bea268118086855c87840d4aca08309184f0e9be757",
    "8a0b7e1bf45f5c5eaf0e02daacbadf9cd96bd688429e10bbfdb666bbc2c515bc",
    "0f2b8423a8eeaef9e5283fcd50a21400040e1a6612cad87a461be9b690514034",
    "0c82b3ea7121b0d51985198a11545ac40b8d8068f45381516450aeed3f279a0e",
    "dd0f67aee9846f6ce680915704fa74694f05d142fabc4190fa388d1f0ffab206",
}


def needs_review(data: bytes) -> bool:
    return any(
        hashlib.sha256(hit.group()).hexdigest() not in FIXTURES
        for hit in SENSITIVE.finditer(data)
    )


def git(*args: str) -> bytes:
    return subprocess.check_output(["git", *args], cwd=ROOT)


def scan() -> dict:
    names = (
        git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
        .decode()
        .split("\0")
    )
    paths = [ROOT / name for name in names if name and (ROOT / name).is_file()]
    history = (
        git("log", "--all", "--pretty=format:", "--name-only", "-z")
        .decode()
        .split("\0")
    )
    risky_paths = {name for name in names + history if PRIVATE.search(name)}
    flagged = [
        str(p.relative_to(ROOT))
        for p in paths
        if not p.is_symlink() and needs_review(p.read_bytes())
    ]
    ids = git(
        "rev-list", "--objects", "--all", "--indexed-objects", "--no-object-names"
    ).splitlines()
    index = subprocess.check_output(
        ["git", "cat-file", "--batch-check"], cwd=ROOT, input=b"\n".join(ids) + b"\n"
    )
    blobs = [
        line.split()[0] for line in index.splitlines() if line.split()[1] == b"blob"
    ]
    flagged_blobs = []
    with subprocess.Popen(
        ["git", "cat-file", "--batch"],
        cwd=ROOT,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    ) as proc:
        for key in blobs:
            proc.stdin.write(key + b"\n")
            proc.stdin.flush()
            oid, kind, size = proc.stdout.readline().split()
            assert oid == key and kind == b"blob"
            blob = proc.stdout.read(int(size))
            if proc.stdout.read(1) != b"\n":
                raise ValueError("Malformed git object stream")
            if needs_review(blob):
                flagged_blobs.append(key.decode())
        proc.stdin.close()
        if proc.wait():
            raise RuntimeError("Failed to inspect Git objects")
    return {
        "files": len(paths),
        "historyAndIndexBlobs": len(blobs),
        "sensitivePaths": sorted(risky_paths),
        "reviewFiles": flagged,
        "reviewBlobs": flagged_blobs,
    }


def python_license(name: str, version: str) -> str:
    try:
        dist = metadata.distribution(name)
    except metadata.PackageNotFoundError:
        return "UNKNOWN"
    if dist.version != version:
        return "UNKNOWN"
    meta = dist.metadata
    text = meta.get("License-Expression") or meta.get("License") or ""
    if text and len(text) < 220:
        return text.strip()
    if text.startswith("MIT License\n"):
        return "MIT License"
    labels = [
        c.split(" :: ")[-1]
        for c in meta.get_all("Classifier", [])
        if c.startswith("License :: ")
    ]
    return ", ".join(labels) or "UNKNOWN"


def inventory() -> list[dict]:
    deps = set()
    for name, item in json.loads((ROOT / "package-lock.json").read_text())[
        "packages"
    ].items():
        if not name or item.get("dev"):
            continue
        deps.add(
            (
                "npm",
                name.split("node_modules/")[-1],
                item["version"],
                item.get("license") or "UNKNOWN",
            )
        )
    lock = tomllib.loads((ROOT / "python/uv.lock").read_text())
    for item in lock["package"]:
        name, version = item["name"], item["version"]
        if name != "prism-sidecar":
            deps.add(("python", name, version, python_license(name, version)))
    host = next(
        line.split()[1]
        for line in subprocess.check_output(["rustc", "-vV"], text=True).splitlines()
        if line.startswith("host:")
    )
    crates = json.loads(
        subprocess.check_output(
            [
                "cargo",
                "metadata",
                "--offline",
                "--locked",
                "--format-version=1",
                "--features",
                "bundled-sidecar",
                "--filter-platform",
                host,
            ],
            cwd=ROOT / "src-tauri",
        )
    )
    for pkg in crates["packages"]:
        if pkg["source"]:
            deps.add(
                (
                    "cargo:" + host,
                    pkg["name"],
                    pkg["version"],
                    pkg["license"] or "UNKNOWN",
                )
            )
    return [
        dict(ecosystem=eco, name=name, version=version, license=license_id)
        for eco, name, version, license_id in sorted(deps)
    ]


def main() -> None:
    report = scan()
    packages = inventory()
    print(json.dumps(report, indent=2))
    print("Inventory", dict(Counter(pkg["ecosystem"] for pkg in packages)))
    print(
        "Missing metadata",
        [pkg["name"] for pkg in packages if pkg["license"] == "UNKNOWN"],
    )
    print("Project LICENSE present:", any(ROOT.glob("LICENSE*")))
    output = ROOT / "release" / "audit" / "dependencies.json"
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        json.dumps(packages, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    if report["sensitivePaths"] or report["reviewFiles"] or report["reviewBlobs"]:
        raise SystemExit("Manual review needed. Values omitted.")


if __name__ == "__main__":
    main()
