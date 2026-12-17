# Prism knowledge base skill

[SKILL.md](SKILL.md) guides an Agent through retrieval, citations and authorized subscription or Webhook changes. The MCP server supplies the actual tools. Installing the skill alone does not connect a database.

## Connect the local server

For an installed build, copy the stdio configuration from Settings → Integrations after moving the app to its final location. The packaged `prism-sidecar` executable accepts `mcp` and can print its configuration with `mcp-config`. See [the trial guide](../../docs/TRIAL.md#接入-agent).

For a source checkout, install the existing Python dependencies with `(cd python && uv sync)`. Configure the client to start the following command with an absolute checkout path.

```sh
uv --directory /path/to/prism/python run prism-mcp
```

The process opens the local SQLite database directly. The desktop app may be closed. Use `--data-dir` with a separate directory for tests. Do not pass the desktop HTTP token or provider keys.

For a scoped project, use Settings → Integrations → Project connections. Install only that configuration in the trusted client. Its environment contains a bearer token. Keep it out of chats, repository files and logs. Revoke access in Settings. The general connection above grants separate library access.

## Load the guidance

- Claude Code example, from the repository root: copy this directory into a project or user skills folder. Check for an existing installation before replacing it.
- OpenCode example: merge [opencode.jsonc](opencode.jsonc) into the client configuration, fixing both the Python directory and the path to the instructions file.
- Other clients: register the stdio server with the same command and arguments. Load the skill separately if the client supports it.

## Verify access

Start with `prism_list_sources`. Use `prism_evidence` for a known question and check the returned `unitEvidence` and `evidence`. A newly created database may be empty until the desktop app syncs. For the full tool list, see [the MCP reference](../../docs/REFERENCE.md).

Only connect trusted clients. Results can include personal knowledge, revisions, private links and quotations. Client-side processing may send them elsewhere. The current tools can manage subscriptions and Webhooks. Per-Agent project isolation and writing experience through MCP are [planned](../../docs/ROADMAP.md), so do not promise that a note was saved.
