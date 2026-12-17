#!/usr/bin/env bash
# Backward-compatible shell entry. The Python driver also runs on Windows.
set -euo pipefail
cd "$(dirname "$0")/.."
exec uv run --project python --frozen python scripts/freeze_sidecar.py
