"""Build API documentation directly from the bundled app and tool schemas."""

from __future__ import annotations

import asyncio
import json
import re
import shutil
import tomllib
from pathlib import Path

from check_licenses import LICENSE_FILES, check_licenses

from prism_sidecar import __version__
from prism_sidecar.app import app
from prism_sidecar.mcp_server import mcp, project_mcp

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "python/build/reference"
GUIDES = ("MANUAL", "PRIVACY", "TERMS", "TRIAL", "REFERENCE", "RELEASE")


def check_versions() -> None:
    """Keep the source, packaged guides and dependency manifests in sync."""

    def read(path: str) -> str:
        return (ROOT / path).read_text(encoding="utf-8")

    def package_version(path: str, name: str) -> str:
        packages = tomllib.loads(read(path))["package"]
        return next(pkg["version"] for pkg in packages if pkg["name"] == name)

    check_licenses()
    version = json.loads(read("package.json"))["version"]
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", version):
        raise ValueError("package.json must use major.minor.patch")
    lock = json.loads(read("package-lock.json"))
    skill = re.search(r"^version: (.+)$", read("skills/prism-knowledge-base/SKILL.md"), re.M)
    versions = {
        "package-lock.json": lock["version"],
        "package-lock.json root package": lock["packages"][""]["version"],
        "python/pyproject.toml": tomllib.loads(read("python/pyproject.toml"))["project"]["version"],
        "python/uv.lock": package_version("python/uv.lock", "prism-sidecar"),
        "python/prism_sidecar/__init__.py": __version__,
        "src-tauri/tauri.conf.json": json.loads(read("src-tauri/tauri.conf.json"))["version"],
        "src-tauri/Cargo.toml": tomllib.loads(read("src-tauri/Cargo.toml"))["package"]["version"],
        "src-tauri/Cargo.lock": package_version("src-tauri/Cargo.lock", "prism"),
        "skills/prism-knowledge-base/SKILL.md": skill[1] if skill else None,
        "OpenAPI": app.version,
    }
    stale = [path for path, value in versions.items() if value != version]
    for name in GUIDES:
        path = f"docs/{name}.md"
        if not re.search(rf"(?<![0-9.]){re.escape(version)}(?![.0-9+-])", read(path).split("##", 1)[0]):
            stale.append(path)
    if stale:
        raise ValueError(f"Expected version {version} in {', '.join(stale)}")


async def main() -> None:
    check_versions()
    OUTPUT.mkdir(parents=True, exist_ok=True)
    for name in LICENSE_FILES:
        shutil.copyfile(ROOT / name, OUTPUT / name)
    for name in GUIDES:
        shutil.copyfile(ROOT / "docs" / f"{name}.md", OUTPUT / f"{name}.md")
    schema = app.openapi()
    tools = (await mcp.list_tools() + await project_mcp.list_tools())
    documents = {
        "openapi.json": schema,
        "mcp-tools.json": {
            "version": __version__,
            "tools": [
                tool.model_dump(mode="json", exclude_none=True) for tool in tools
            ],
        },
    }
    for name, data in documents.items():
        (OUTPUT / name).write_text(
            json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
    print(
        f"Prism {__version__}: {sum(len(row) for row in schema['paths'].values())} routes, {len(tools)} MCP tools"
    )


if __name__ == "__main__":
    asyncio.run(main())
