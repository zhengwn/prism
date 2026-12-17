"""Check Prism's source documentation against the local implementation."""

import asyncio
import re
import subprocess
from pathlib import Path
from urllib.parse import unquote, urlsplit

from build_reference import GUIDES, ROOT, check_versions
from prism_sidecar.app import app
from prism_sidecar.db import SCHEMA_VERSION
from prism_sidecar.mcp_server import mcp, project_mcp


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def links(path: Path, errors: list[str]) -> int:
    """Check inline links and heading anchors outside fenced examples."""
    fence = None
    count = 0
    for n, line in enumerate(read(path).splitlines(), 1):
        if re.match(r"^\s*(```|~~~)", line):
            fence = None if fence else n
            continue
        if fence:
            continue
        for dest in re.findall(r"\]\(([^)\s]+)\)", line):
            url = urlsplit(dest)
            if url.scheme or url.netloc:
                continue
            count += 1
            target = (path.parent / unquote(url.path)).resolve() if url.path else path
            if not target.is_relative_to(ROOT) or not target.exists():
                errors.append(f"{path.relative_to(ROOT)}:{n} missing {dest}")
                continue
            if url.fragment and target.suffix == ".md":
                headings = re.findall(r"^#+ (.+)$", read(target), re.M)
                anchors = {re.sub(r"[^\w -]", "", h.lower()).replace(" ", "-") for h in headings}
                if unquote(url.fragment) not in anchors:
                    errors.append(f"{path.relative_to(ROOT)}:{n} missing anchor {dest}")
    if fence:
        errors.append(f"{path.relative_to(ROOT)}:{fence} unclosed code block")
    return count


async def main() -> None:
    check_versions()
    errors: list[str] = []
    if (ROOT / ".git").exists():
        names = subprocess.check_output(
            ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.md"],
            cwd=ROOT,
        ).decode().split("\0")
        files = [ROOT / name for name in names if name and (ROOT / name).is_file()]
    else:
        # Also validate unpacked source distributions without consulting a parent repository.
        files = list(ROOT.glob("*.md"))
        for directory in ("docs", "assets", "skills", ".github", "e2e"):
            files.extend((ROOT / directory).rglob("*.md"))
        files.append(ROOT / "python" / "README.md")
    count = sum(links(p, errors) for p in files)
    arch = read(ROOT / "docs/ARCHITECTURE.md")
    spec = app.openapi()
    routes = {(method.upper(), path) for path, methods in spec["paths"].items() for method in methods}
    listed = set(re.findall(r"^\| (GET|POST|PUT|PATCH|DELETE) \| `([^?`]+)(?:\?[^`]*)?`", arch, re.M))
    if routes != listed:
        errors.append(f"ARCHITECTURE.md route differences: {sorted(routes ^ listed)}")
    if f"**v{SCHEMA_VERSION}**" not in arch:
        errors.append("ARCHITECTURE.md database version mismatch")
    tools = {tool.name for tool in (await mcp.list_tools() + await project_mcp.list_tools())}
    for name in ("docs/REFERENCE.md", "skills/prism-knowledge-base/SKILL.md"):
        names_in_doc = set(re.findall(r"`(prism_[a-z_]+)\b", read(ROOT / name)))
        if names_in_doc != tools:
            errors.append(f"{name} tool differences: {sorted(names_in_doc ^ tools)}")
    for guide in GUIDES:
        for dest in re.findall(r"\]\(([^)\s]+)\)", read(ROOT / "docs" / f"{guide}.md")):
            if dest not in {f"{name}.md" for name in GUIDES}:
                errors.append(f"{guide}.md cannot link to {dest} in the offline renderer")
    if errors:
        raise SystemExit("\n".join(errors))
    print(f"Checked {len(files)} Markdown files, {count} local links, {len(routes)} routes, {len(tools)} tools")


if __name__ == "__main__":
    asyncio.run(main())
