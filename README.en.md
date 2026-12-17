# Prism

[简体中文](README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [GPL-3.0-or-later](LICENSE)

**Prism is a local-first desktop knowledge base for people and their AI agents.** Follow feeds, keep a passage that explains a decision, and write down what worked. Authorized agents can use Model Context Protocol (MCP) to retrieve project experience in later sessions.

Suppose a checkout request timed out. Can you retry it without creating a second order? In Prism you can save a method, the conditions that make it work and the exact passage behind it. Click the citation to read it in context.

![A retry policy linked to the highlighted paragraph in its source](docs/screenshots/knowledge-en.png)

**1.0.0 is in development.** There is no stable release yet. Hosted macOS ARM64 and Windows x64 runners passed installation and two-way backup restoration. Upgrading older Windows installations and testing on clean devices are still pending. [Build history in Chinese](docs/ACCEPTANCE.md)

## Run from source

Install Node.js (22.x starting at 22.12, 24.x or 26+), Python 3.11.5+, uv, Rust 1.95+ and the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/) for your platform. From the repository root, run

```sh
npm ci
uv sync --project python --locked
npm run tauri:dev
```

This starts Vite on port 1420, the desktop window and the local Python service on port 8765. Back up an existing profile before launching a development build.

Try **Quick note** first. Write “Test the installer on a machine without developer tools.” In **Knowledge → Private notes · Article summaries**, search for “installer”, add the tested platforms and revisit the earlier revision. This works offline without an API key.

## What you can do

- Follow RSS feeds, blogs, Hacker News, podcasts, arXiv, Bilibili, YouTube and X via an RSS bridge. Group related coverage into daily briefs.
- Save multiple knowledge units from one article. Track supporting passages, limitations, disagreements and revisions. Use keyword search and inspect evidence without a model.
- Keep independent Markdown notes with optional context. Private notes are excluded from MCP, model processing and webhooks.
- Review project submissions and proposed edits. Admission makes a record visible to that project's connections. Human confirmation is a separate decision.

![An agent's test report with its method, result and untested platforms](docs/screenshots/project-en.png)

Both screenshots show the application with synthetic data.

## Connect an agent

[Try the two-client walkthrough](docs/PROJECT_EXAMPLE.md#english-walkthrough). Save a packaging failure in one client and retrieve the tested fix and its limits in another.

For project access, open **Settings → Integrations → Project connections** in the desktop app. Select a project and grant read-only access, submission with review or direct additions. Store the one-time configuration privately. Create a separate connection for each client.

Use `prism_get_context` to find relevant records and `prism_get_knowledge` to verify the revision. Authorized writers can use `prism_capture` or `prism_save_experience`. With explicit permission, `prism_update_knowledge` proposes a correction for human review. Revocation applies to the next call.

The separate **general connection** can read articles and cited knowledge units and manage subscriptions and webhooks. Omit it if you only want project access. See the [MCP guide](skills/prism-knowledge-base/README.md) and [tool reference in Chinese](docs/REFERENCE.md).

## Data and network use

| Operation | Requirements |
| --- | --- |
| Notes, keyword search, citations, revisions, backups and project MCP tools | Work offline without a model key. An external MCP client may use its own paid service. |
| Feed sync, links and video players | Contact the chosen hosts. Private feeds may require their own credentials. |
| Online summaries and generated answers | Require a configured provider and permission. Provider charges may apply. |
| Embeddings and semantic search | Require MiniMax credentials and the local vector extension. Embeddings may incur charges. |
| Webhooks | Contact an enabled endpoint. No model key required. |

- The local SQLite database defaults to `~/.prism/data.db`. The database and JSON backups contain plaintext. The desktop app encrypts model credentials separately. Restoring a backup replaces library data and revokes project connections.
- A new profile includes sample subscriptions. Syncing contacts feed hosts. Embedded video players connect only when explicitly loaded. A connected agent may forward results to its own provider.
- Settings has separate controls for model summaries, embeddings, generated answers and webhook delivery. Configured services may charge for requests. Review [data flows](docs/PRIVACY.md) before connecting services.

## Build and license

Use `npm run package:mac` on macOS or `npm run package:windows` on Windows to produce a local trial package with the Python runtime. The [contributor guide](CONTRIBUTING.md) lists checks and platform limits.

Prism is licensed under the [GNU GPL version 3 or later](LICENSE) and distributed without warranty. See [third-party notices](THIRD_PARTY_NOTICES.md) and [license texts](THIRD_PARTY_LICENSES.txt). This software license does not change ownership of your notes or the material you collect.
