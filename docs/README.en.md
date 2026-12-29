# Prism

[中文](../README.md) · [Roadmap](ROADMAP.md) · [Documentation](README.md) · [Changelog](CHANGELOG.md) · [Desktop archive](DESKTOP-ARCHIVE.md) · [MITNC-1.0](../LICENSE)

Prism is a self-hosted personal knowledge base. Edit Markdown, check citations, compare revisions and restore earlier versions in your browser. You can authorize agents to search sources, suggest changes or edit documents directly through MCP.

**[Prism v0.9.1](https://github.com/zhengwn/prism/releases/tag/v0.9.1) is available to try on Ubuntu.** The packages and `/health` report [`0.9.1`](../package.json). The database stays on schema 16. The [0.9.1 fixes and checks](PLAN-0.9.1.md) cover local Docker links, paged MCP reads of historical snapshots and file permissions during backup and restore.

The [0.9.0 milestone](PLAN-0.9.0.md) passed local collaboration tests. The [1.0.0 stability assessment](PLAN-1.0.0.md) is still in progress. Handoff between cloud agents from different vendors while the owner's computer is offline still needs testing with real clients.

## Ubuntu Docker and remote MCP

**If you are migrating from v0.9.0 or an earlier preview, [back up and stop the old instance](DEPLOY-VERIFY.md#从旧版本迁移) first.** Version 0.9.1 uses a separate data volume. Select restore in the wizard during the first installation.

Open a private SSH terminal on an Ubuntu server (AMD64 or ARM64) with Docker and Compose v2. Run the latest [Chinese-language installer](DEPLOY-VERIFY.md#交互安装).

```sh
curl -fsSL https://github.com/zhengwn/prism/releases/latest/download/install.sh | sh
```

For remote MCP, select **2** for automatic HTTPS, enter your domain, then select **2** for individual API keys. Configure DNS and allow TCP ports 80 and 443 first. If you already use Nginx or Caddy, select **4** at the first prompt.

For a new library, open the Web address shown in the terminal and use the setup code within ten minutes. For a restored library, sign in with the original owner account and authorize your agents again. Give each agent a separate key for the same MCP endpoint to [test handoff](DEPLOY-VERIFY.md#让两个-agent-交接) with synthetic data.

Running `install.sh` without arguments opens the wizard. Deployment options skip the prompts. For unattended use with default settings, pass `--non-interactive`. The default is local Web access with MCP disabled. The service does not automatically import desktop data.

[Installer pinned to v0.9.1](https://github.com/zhengwn/prism/releases/download/v0.9.1/install.sh) · [Packages and checksums](https://github.com/zhengwn/prism/releases/tag/v0.9.1) · [Scripted installation](DEPLOY-VERIFY.md#参数式安装)

Follow the [project review tutorial](USER-GUIDE.md) or try the [MCP examples for collecting, linking and citing sources](design/mcp.md#资料收录与引文示例). Both guides are in Chinese.

## Run from source

Use Node.js 26 LTS and pnpm 12.31.0. From the repository root, run `nvm install` once and `nvm use` in new shells. Node 24.x from 24.14.0 is also tested.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

Open [Prism](http://127.0.0.1:8787) or [health](http://127.0.0.1:8787/health). Use `pnpm dev` for [Vite](http://127.0.0.1:5173) with the API running alongside it. Development reading links point to Vite on port 5173. MCP and OAuth continue to use the API port. The default database is `data/server/prism.db`. Override the directory with `PRISM_SERVER_DATA_DIR` and the port with `PRISM_SERVER_PORT`. Never point the service at desktop data.

The repository's Compose configuration publishes port 8787 on loopback and mounts a named volume. Use `docker compose up --build --wait` to start it and `docker compose down` to stop it while keeping data. Restart and volume reuse were verified on Linux ARM64.

New installations create schema 16. If an existing library uses an earlier schema, startup will stop. Review existing write grants before upgrading. Agents with direct edit rights can remove or replace files on the corresponding documents or sources, and revise or remove readable citations. For a source installation, stop the service and run `pnpm db:upgrade` to create a verified backup and upgrade explicitly. See [maintenance commands](OPERATIONS.md#终端命令) for Compose. To roll back, restore the complete pre-upgrade backup into a separate directory and use the matching older build.

## Local test account

After installing dependencies, run `pnpm dev:admin` and open [the local test instance](http://127.0.0.1:8788). Use `admin` for both username and password. No setup code is required. This instance has a separate session and an in-memory database. Attachments use a temporary directory removed on normal shutdown. A crash can leave temporary files behind. Refreshing or signing out preserves saved content until the process stops. Use synthetic content only and keep this port private. The regular service, Vite development server and Docker deployment have no preset account.

## Local MCP preview

MCP is disabled by default. On the same machine, start an isolated test instance with `PRISM_LOCAL_MCP=1 PRISM_DEV_PORT=8789 pnpm dev:admin`. Sign in at [port 8789](http://127.0.0.1:8789), save a document, choose **Grant access** and create a connection. The default is read-only. Existing and future descendants inherit that grant unless you set an exception. Supply the endpoint and one-time key to a trusted Streamable HTTP client using Bearer authentication. In **Agent connections**, expand **Current access** to review document entries, exceptions, independent sources, templates and published rules. Use the short connection ID to distinguish namesakes in change history, proposals and key rotation or revocation prompts. The key is shown once and remains valid until rotated or revoked. Restoring a backup invalidates old keys in the restored copy only. Revoke keys separately on the original instance.

For persistent storage in a source installation use `PRISM_LOCAL_MCP=1 pnpm start`. This mode is loopback-only. Standard Compose keeps MCP off. Remote access requires the explicit HTTPS gateway mode.

For a separate in-memory OAuth rehearsal, pre-register an exact client callback with `PRISM_LOCAL_MCP=1 PRISM_DEV_PORT=8789 PRISM_OAUTH_REDIRECT_URI=http://127.0.0.1:8999/callback pnpm dev:admin`. The port and callback must match the trusted local client. Use client ID `prism-local`, authorization code with S256 PKCE and resource `http://127.0.0.1:8789/mcp`. The owner selects the document and may narrow the requested access. The in-memory instance clears its data on shutdown. With the same callback setting on `pnpm start`, a persistent instance retains granted access and refresh tokens across restarts under the original issuer and registration. Unfinished browser approvals and codes expire on restart. A restored copy revokes old credentials. HTTPS tests used isolated loopback endpoints. Verify your own DNS, certificate and client integration separately. See the [0.2.0 plan](PLAN-0.2.0.md).

For a handoff, try `prism_search` with `context_chars: 512` and `limit: 1`. This adds an excerpt, pinned links and up to two visible citations per document. The page budget counts text and complete quotes in Unicode code points. Check the project, revision and scope of each claim. If the excerpt omits necessary evidence, conflicts with other findings or leaves the scope unclear, read the original using the pinned version. See the [MCP example](design/mcp.md#搜索时取回交接依据).

To verify a document, pass the expected revision from search or a write receipt to `prism_read_document`. A changed page returns `revision_conflict`. A successful read provides a pinned Web link in `url`. For source snapshots use `snapshotUrl` instead of the external source address. The links require a signed-in owner and grant no additional access. Use `referencePath` and `snapshotPath` inside Prism Markdown. Restart a paged read on `cursor_changed` so the evidence stays consistent across chunks.

## Owner access

For an Ubuntu installation, use the code shown by the wizard. To issue a new setup code or recover access, open a private terminal in `$HOME/prism-v0.9.1` and run `sh prism.sh setup` or `sh prism.sh recover`, respectively.

For a source installation or the repository's Compose file, use the commands below from the project root in a second terminal. Use the same `PRISM_SERVER_DATA_DIR` as the service.

| Action | Source | Docker Compose |
| --- | --- | --- |
| First setup | `pnpm owner:init` | `docker compose exec prism node apps/server/dist/owner.js setup` |
| Password recovery | `pnpm owner:recover` | `docker compose exec prism node apps/server/dist/owner.js recover` |

Enter the private code in the Web form, choose a username and set a password of 15 to 128 characters. Each code is single-use, expires after 10 minutes and replaces the previous code. Keep it out of URLs, logs and chats. There is no public registration or default password. Use “Forgot password?” to set a new password with a recovery code. Recovery preserves the owner identity and invalidates all prior sessions.

## Documents and recovery

Select **New document**, save an overview, then add child documents. Use the arrow to expand a branch and the title to open a page. Edit text directly in the visual editor, or switch to Markdown source or preview. Click a code fragment to select its exact source. Switching modes does not save the document. Save with Ctrl/Cmd + S. With local MCP enabled, returning to the tab checks for new revisions. If someone else saved first, review the author and both versions, merge the title and text by hand and choose the new base before saving. When both sides changed metadata, choose which conflicting fields to keep. If the save result is unknown, retry without editing to reuse the same request. Unsaved drafts live in the current tab only. Save before reload, closing, sign-out or session expiry.

Use **Document permissions** to see where each connection inherits access, set exceptions or return a page to inheritance. A separately granted page below a hidden parent is a new entry. **Move document** previews changes for the whole branch, including which document files become readable or unavailable and which linked or cited sources retain independent grants. You must accept any expanded access, including new readers and upgrades from read-only. Recheck a stale preview before moving.

Use the template library to create and revise private templates. You can grant individual connections access to the latest version. Content applied to a document follows that document’s permissions. Tags and named properties belong to each revision. A field can hold text, be blank, be unverified or be explicitly marked as not applicable. Clearing all properties persists through subsequent edits. Navigating away from a nested template editor checks for unsaved work.

Type `[[` in the editor to find documents by title. Check the path for duplicate names. Link to a live page or pin a revision, section or paragraph. The outline and revision history offer both full browser links and internal reference paths. Backlinks and offline export recognize full links for the current instance. Prefer internal paths if you expect to change the port or domain. If a location can no longer be identified reliably, return to the original revision.

Use **Revision history** to inspect the author, copy a link to a specific revision or compare any two versions. **Restore this version** creates a new revision with the selected title, text, tags, properties, template reference, citations and document attachments. It preserves intervening edits, the current location and permissions. Check the latest changes again if another author saves while you are reviewing.

Only the owner can use **Move to trash** or restore a branch from **Trash**. Save drafts in all tabs first. Review the impact and confirm each action. Restore the parent first if it is also in the trash. The branch returns to its original parent. Access follows the parent’s current permissions and the branch’s saved exceptions. History and attachments are retained. Independent sources keep their own permissions.

## Sources and attachments

Open **Sources** and choose **Add source**. Enter a title and at least one URL, text or file. Prism never fetches the URL automatically. Standalone sources start private. A source first collected from a document copies that document’s effective permissions once. Linking it to another document or moving the document does not change source access.

Use **Source permissions** to control access to all snapshots and attachments of a source. When restricting document access, review the sources the connection can still read and select any you also want to restrict. Choose **Add snapshot** when the original changes. For file-only sources, duplicate detection checks all files in each snapshot, including retained files. Ordinary links follow the latest snapshot. Citations keep their original snapshot and location. Removing a link preserves the source and its history. Multiline quotations prefer a verbatim match and otherwise recover the original line endings from the snapshot.

On the current document, edit or remove one citation at a time, or remove or replace an attachment. In **Add snapshot**, mark files for removal and choose replacements before saving. Earlier versions keep their citations and files. When names repeat, check the position shown next to the filename before removing or replacing it. The owner can trace each file across versions by content and open **Attachment storage** to review usage. The cleanup preview counts unbound and staged files without deleting anything.

Files are stored under `attachments/` in the service data directory. The default limit per uploaded file is 64 MiB. Set `PRISM_MAX_ATTACHMENT_BYTES` to adjust it in bytes. The effective limit is capped at 4 GiB, with at most 8,192 chunks of up to 512 KiB each. Each document revision or source snapshot can carry up to 16 files, including retained files. The reading view shows how many of the 100 citations per revision are in use. You can still link more sources at the limit. If the document and its links changed during loading, click **Retry** and review the updated content.

Open **Backups and checks** to see the latest automatic backup that passed a test restore, its approximate recovery point, free disk space and any failures. Scheduling is off by default. Set `PRISM_BACKUP_DIR` to a private absolute local path separate from data, Web and export directories. A persistent service with an owner then runs backups and checks every 24 hours by default.

The retention preview defaults to seven automatic backups. Only `PRISM_BACKUP_PRUNE=1` enables removal of verified surplus copies created by this service. Manual and pre-upgrade copies stay outside that policy. If the configured backup directory goes missing or changes identity after use, automatic backups to that location stop. Check the mount before resuming. Run `pnpm db:check` to inspect the service database, search index and historical attachments. Run `pnpm db:rehearse <snapshot-folder>` to restore a backup in isolation, check it and discard the temporary copy. Keep a separate protected copy on independent media. See the [scheduling and retention settings](OPERATIONS.md#自动备份与巡检).

Run `pnpm db:backup ./backups` and keep the entire snapshot folder private, including `snapshot.sqlite`, `sha256` and the `attachments/` directory when present. Prism refuses to initialize a new instance in a backup folder or over an existing empty database. To test recovery, run `pnpm db:restore <snapshot-folder> ./data/recovered` with an unused destination under an existing parent directory on a filesystem that supports hard links. Preserve any failed restore directory and retry in a different location. Restored copies require a fresh login and new agent authorizations. Never serve data or backups as static files. See the [operations guide](OPERATIONS.md).

## Changes and review

Recent changes include nested documents. Inspect the author, time and revisions before confirming a particular version. An edit or restore creates a separate unconfirmed revision.

Existing and new write connections with effective edit access can replace one paragraph using its current ID and base revision. Review active grants before upgrading. A separate suggestion-only API key can propose a new child or a paragraph change on a readable page. Only the owner can accept or reject an item. Acceptance does not confirm the new revision.

## Search

Use **Global search** for current documents and sources, including short Chinese phrases and mixed scripts. Prism first looks for all space-separated terms. Narrow the results by visible subtree, tag, property or related item. A result links to the matching revision or snapshot and offers a separate link to the latest version.

If no literal result matches your filters, a Chinese query may return items labeled **Approximate match**. Check the original text. Enable **Strict matching** or pass `strict: true` to `prism_search` to require literal matches and turn off hybrid search.

Text search runs offline. Hybrid search requires both `PRISM_EMBEDDING_URL` and `PRISM_EMBEDDING_MODEL` on the server and an explicit hybrid request. Only a loopback HTTP endpoint at `/v1/embeddings` with a literal IPv4 or IPv6 loopback address and an explicit port is accepted. Prism never downloads a model or falls back to an external provider. When semantic coverage is partial, paging uses the existing index. Run a fresh search to index more passages. See [operations](OPERATIONS.md#检索和本机向量化) for cache and rebuild details.

## Prism skills

Write a private draft under **Prism skills**. Review the contents and explicitly select each recipient before publishing or rolling back. A private edit leaves the published release unchanged. Future connections receive no access automatically.

Dynamic clients discover rules through `prism_list_skills` and request the relevant version with `prism_get_skill`. File-based clients can install an owner-exported `SKILL.md` and must update their copy separately. Disabling a rule stops dynamic reads. A saved copy cannot restore revoked access.

## Exports and storage

Plaintext export is off by default. Set `PRISM_EXPORT_DIR` to a private, dedicated absolute path outside the data and web roots. Open `index.md` for live documents, independent sources, linked files and pinned historical evidence. External changes cause a conflict instead of being overwritten. This copy includes the text and files you supplied. Keep it private.

Attachments default to local storage. An explicit offline migration can switch to an S3-compatible target after verifying all historical objects. The complete local replica is retained. Restoring a full backup resets the target to local storage and clears export tracking. See [operations](OPERATIONS.md#离线-markdown-副本) before changing storage.

## Verification

Run `pnpm check`, `pnpm exec playwright install chromium`, `pnpm test:e2e` and `pnpm licenses:check`. See [Contributing](CONTRIBUTING.md), [Security](SECURITY.md) and [Architecture](ARCHITECTURE.md).

The [Core review](PLAN-1.0.0.md#core-拆分复审) covered permission filtering, write receipts, worker recovery and automated dependency checks. Phase 6 introduced a [128-query benchmark](SEARCH-QUALITY.md) for Chinese retrieval. The [phase 6.3 review](SEARCH-QUALITY.md#交接复审) checked passage location, citation budgets and revoked access across local MCP connections. The [follow-up scale review](PERFORMANCE.md#复审后的测量) covered concurrent reads, rollbacks, deep paths and filtered change history using synthetic libraries of up to 50,000 documents, 100,000 sources and 500,000 revisions.

The [local verification record](PLAN-1.0.0.md#本机评估记录) lists checks by build. The [local release checks](RELEASE-ACCEPTANCE.md) covered browser compatibility, recovery, containers and sustained writes. The [browser review](RELEASE-ACCEPTANCE.md#工程和浏览器) distinguishes Chromium, Firefox and WebKit tests from a six-step native Safari smoke test. The [performance baseline](PLAN-1.0.0.md#本机容量基线) describes the synthetic workload and how to repeat the measurements.

The previous release passed its [v0.9.0 CI run](https://github.com/zhengwn/prism/actions/runs/52255522044). Its [post-release review](PLAN-0.9.0.md#发布后复审) documents the issues found in that build. The [v0.9.1 reissue](PLAN-0.9.1.md#发布后复审) improves restore retries and schema checks. Verification uses local tests on both Node versions, Chromium and isolated containers. Download the installer, archives and checksums from the same build. This build includes [further fixes](PLAN-0.9.1.md#重发版复审) for interrupted Docker installations, snapshot paths and database checks during recovery. The [versioning rules](ROADMAP.md#版本规则) explain how package versions relate to milestones.

## License

Prism's own service code and documentation use the [MIT + NO CLAUDE License (MITNC-1.0)](../LICENSE). This source-available license does not meet the OSI Open Source Definition. Section 2 excludes Anthropic, its affiliates and the people and systems specified there. Other users may modify, distribute and sell the work subject to the license, including its requirements to preserve the copyright notice, permission notice and exclusions.

Independent users may choose their own tools for purposes unrelated to Anthropic. That use grants Anthropic no rights to retain the work or train or evaluate models on it. See the [full terms](../LICENSE).

Copies previously licensed under GPL-3.0-or-later retain those terms. The [desktop archive](DESKTOP-ARCHIVE.md) and third-party components retain their respective licenses. See the [third-party notices](licenses/THIRD_PARTY_NOTICES.md) and [license texts](licenses/THIRD_PARTY_LICENSES.txt).
