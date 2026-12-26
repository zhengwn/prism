# Prism

[中文](../README.md) · [0.1.0 plan](PLAN-0.1.0.md) · [Architecture](ARCHITECTURE.md) · [Changelog](CHANGELOG.md) · [Desktop archive](DESKTOP-ARCHIVE.md)

**Self-hosted edition 0.1.0 is an unreleased engineering preview.** Prism is being built as a personal wiki where people can read and correct knowledge in a browser while authorized agents contribute and reuse work through remote MCP.

The preview supports owner sign-in and recovery, nested documents, Markdown source editing and preview, conflict resolution, backups and isolated restore. Remote agents and desktop migration are not enabled. Keep the preview on loopback. The desktop 1.0.0 development snapshot is archived separately.

## Run from source

Use Node.js 26 LTS and pnpm 12.31.0. From the repository root, run `nvm install` once and `nvm use` in new shells. Node 24.x from 24.14.0 is also tested.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

Open [Prism](http://127.0.0.1:8787) or [health](http://127.0.0.1:8787/health). Use `pnpm dev` for [Vite](http://127.0.0.1:5173) with the API running alongside it. The default database is `data/server/prism.db`. Override the directory with `PRISM_SERVER_DATA_DIR` and the port with `PRISM_SERVER_PORT`. Never point the service at desktop data.

The Compose configuration publishes port 8787 on loopback and mounts a named volume. Use `docker compose up --build --wait` to start it and `docker compose down` to stop it while keeping data. Restart and volume reuse were verified on Linux ARM64. New installations create schema 3. Startup stops on earlier service schemas. Stop the service and run `pnpm db:upgrade` to create a verified backup and upgrade explicitly. Older builds cannot open the upgraded database.

## Local test account

After installing dependencies, run `pnpm dev:admin` and open [the local test instance](http://127.0.0.1:8788). Use `admin` for both username and password. No setup code is required. This instance has a separate session and an in-memory database. Refreshing or signing out preserves the test documents until the process stops. Use synthetic content only and keep this port private. The regular service, Vite development server and Docker deployment have no preset account.

## Owner access

In a second terminal, use the project root and the same `PRISM_SERVER_DATA_DIR` as the service. For a container deployment, use the Compose commands.

| Action | Source | Docker Compose |
| --- | --- | --- |
| First setup | `pnpm owner:init` | `docker compose exec prism node apps/server/dist/owner.js setup` |
| Password recovery | `pnpm owner:recover` | `docker compose exec prism node apps/server/dist/owner.js recover` |

Enter the private code in the Web form, choose a username and set a password of 15 to 128 characters. Each code is single-use, expires after 10 minutes and replaces the previous code. Keep it out of URLs, logs and chats. There is no public registration or default password. Use “Forgot password?” to set a new password with a recovery code. Recovery preserves the owner identity and invalidates all prior sessions.

## Documents and recovery

Select **New document**, save an overview, then add child documents. Use the arrow to expand a branch and the title to open a page. Switch between source and preview. Save with Ctrl/Cmd + S. If another tab saves first, compare both versions, edit your draft and choose the new base before saving. Unsaved drafts live in the current tab only. Save before reload, closing, sign-out or session expiry.

Run `pnpm db:backup ./backups` and keep the full snapshot folder private. To test recovery, run `pnpm db:restore <snapshot-folder> ./data/recovered` with an unused destination under an existing parent directory. Restored copies require a fresh login. Never serve backups as static files. See the [operations guide](OPERATIONS.md).

## Verification

Run `pnpm check`, `pnpm exec playwright install chromium`, `pnpm test:e2e` and `pnpm licenses:check`. See [Contributing](CONTRIBUTING.md), [Security](SECURITY.md) and [License](../LICENSE).
