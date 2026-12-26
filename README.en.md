# Prism

[中文](README.md) · [0.1.0 plan](docs/PLAN-0.1.0.md) · [Architecture](docs/ARCHITECTURE.md) · [Desktop archive](docs/DESKTOP-ARCHIVE.md)

**Self-hosted edition 0.1.0 is an unreleased engineering preview.** Prism is being built as a personal wiki where people can read and correct knowledge in a browser while authorized agents contribute and reuse work through remote MCP.

This branch serves a read-only starter guide and checks its own SQLite database. Owner login, document editing, remote knowledge tools and desktop migration are still planned. Keep the preview on loopback. The desktop 1.0.0 development snapshot is archived separately.

## Run from source

Use Node.js 24 (24.14.0 or newer within that major) and pnpm 11.21.0.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

Open [Prism](http://127.0.0.1:8787) or [health](http://127.0.0.1:8787/health). Use `pnpm dev` for [Vite](http://127.0.0.1:5173) with the API running alongside it. The default database is `data/server/prism.db`. Override the directory with `PRISM_SERVER_DATA_DIR` and the port with `PRISM_SERVER_PORT`. Never point the service at desktop data.

The Compose configuration publishes port 8787 on loopback and mounts a named volume. Use `docker compose up --build --wait` to start it and `docker compose down` to stop it while keeping data. Container runtime verification is pending.

## Verification

Run `pnpm check`, `pnpm exec playwright install chromium`, `pnpm test:e2e` and `pnpm licenses:check`. See [Contributing](CONTRIBUTING.md), [Security](SECURITY.md) and [License](LICENSE).
