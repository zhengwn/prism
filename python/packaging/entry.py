"""Shared frozen runtime for the desktop HTTP sidecar and stdio MCP server."""
import json
import multiprocessing
import os
import sys
from contextlib import redirect_stdout
from pathlib import Path


def run() -> None:
    if sys.argv[1:2] == ["mcp-config"]:
        # Resolve the actual installed path, including Windows backslashes
        # and any spaces in the user-selected installation directory.
        server = {"command": str(Path(sys.executable).resolve()), "args": ["mcp"]}
        print(json.dumps({"mcpServers": {"prism": server}}, indent=2))
        return
    if sys.argv[1:2] == ["mcp"]:
        del sys.argv[1]
        from prism_sidecar.mcp_server import main

        # The MCP SDK wraps stdout.buffer and closes that wrapper on EOF.
        # Keep the original stream alive for PyInstaller's final flush.
        with os.fdopen(os.dup(sys.stdout.fileno()), "w", encoding="utf-8") as output:
            with redirect_stdout(output):
                main()
        return
    from prism_sidecar.__main__ import main
    main()


if __name__ == "__main__":
    multiprocessing.freeze_support()
    run()
