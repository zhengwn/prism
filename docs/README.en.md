# Prism

[中文](../README.md) · [Connect a cloud agent](#connect-a-cloud-agent) · [Try it locally](#try-it-locally) · [Deploy with Docker](#deploy-with-docker) · [Official skill](../packages/core/skills/prism/SKILL.md) · [Agent guide](AGENT-GUIDE.md) · [Documentation](README.md)

**Prism is a self-hosted personal wiki for you and your AI agents.** Write Markdown, organize sources and check quotations in your browser. Give each agent permission to search, cite a specific version, propose changes or edit documents directly through MCP.

Suppose you fixed an installation problem months ago. A new assistant can look up the fix and answer “Did we test upgrades too?” without the original conversation. Follow its citation back to the exact version it read and check the test log yourself.

[![An Atlas troubleshooting note. Version 3 narrows the test result to one machine and cites snapshot 1 of Test log 17.](../assets/atlas-en.png)](USER-GUIDE.md)

The updated [Docker preview](https://github.com/zhengwn/prism/releases/tag/v0.9.1) prevents accidental edits to Markdown when you hold down Backspace or Delete. It also fixes column shifts in compact tables, links after an exclamation mark and search ranking for negated Chinese phrases. The package version remains [`0.9.1`](../package.json). If you already run this version, [check your build](#deploy-with-docker) first. See the [0.9.1 release notes](PLAN-0.9.1.md) and [local tests before the merge](PLAN-1.0.0.md#长按删除与简写表格回归). The [0.9.0 local collaboration tests](PLAN-0.9.0.md) passed. Handoff between cloud agents from different vendors while your computer is offline still needs [1.0.0 verification](PLAN-1.0.0.md).

## Connect a cloud agent

**Copy the instructions into your agent’s chat and approve access in your browser.** Enable remote MCP over HTTPS in the [Docker wizard](#deploy-with-docker) or [from source](DEPLOY-VERIFY.md#使用当前源码接入云端-agent). The client needs Streamable HTTP MCP, OAuth dynamic client registration (RFC 7591), a separate HTTPS callback and the authorization code flow with S256 PKCE.

1. If the library is empty, save a document titled `Atlas`. Open **Grant access** on the document or **My library → Connect an agent**. Choose **Read only** (default), **Create** for new child documents or **Edit** for existing pages. Select **Copy setup instructions** and paste them into a trusted client. The client can discover the authorization server and register automatically.
2. Follow the client’s authorization link. Check the Prism address before signing in. Verify the callback domain and full URL against the agent platform. Select a document. Consent always starts at **Read only**. To allow writes, select **Read and create** or **Read, create and edit** before choosing **Allow access**. Existing and future children inherit access by default.
3. Setup only verifies access. Prism supplies the [official skill](../packages/core/skills/prism/SKILL.md) at initialization. Give the agent a separate task, such as adding a child under the chosen document and returning the revision link. Review or revoke access under **Agent connections**.

If the platform requires manual setup, enter the HTTPS MCP URL in the client and select OAuth. For clients without compatible OAuth or for **Suggest only** access, select **Grant access → Use an API key instead** on a document. Keep the key in the client’s credential settings and out of chat. See the [illustrated guide](MCP-SETUP.md#云端-agent-的浏览器授权).

## Try it locally

This demo runs the Web app and MCP on your computer. **Stopping the service discards the demo library, attachments and access keys.** Use fictional data and keep the port private. To keep your work, [start a persistent library](#keep-your-library) instead.

Use Node.js 26 LTS, pnpm 12.31.0 and a source checkout that includes the [official skill file](../packages/core/skills/prism/SKILL.md). Run these commands in Bash or Zsh from the repository root.

```sh
pnpm install --frozen-lockfile
PRISM_LOCAL_MCP=1 PRISM_DEV_PORT=8789 pnpm dev:admin
```

1. Open [Prism](http://127.0.0.1:8789). Use `admin` for both the username and password in this demo only.
2. Choose **New document**, enter `Atlas` as the title and paste the text below. Choose **Save**.

   > Rebuilding the frontend alone did not help. Bundling the runtime fixed startup. Only machine A passed the first offline launch test. Other devices and upgrades remain untested.

3. In **Global search**, enter `runtime offline`, choose **Search** and select **Open latest** next to Atlas. You can write and search without a model or an AI account.

The [full tutorial](USER-GUIDE.md) walks through the child document in the screenshot, a pinned quotation and the corrected revision. The detailed guides linked below are in Chinese.

## Connect an AI client

**Check which Atlas the agent can read.** The cloud library and local demo are separate. If the cloud document has only a title, paste and save the [demo text](#try-it-locally) before asking the question below. If you followed the [Docker walkthrough](#deploy-with-docker), ask what happened in “Launch test” instead. That note records an offline start on machine A and gives no details about the fix or upgrades.

**For the local demo**, use a client on the same computer. Open **Agent connections** to copy the local setup instructions. On Atlas, select **Grant access**, name the connection, keep **Read only** and choose **Generate API key**. Enter the key as the **Bearer Token** in the client’s credential settings. Clients may forward what they read to a model provider. See [Codex CLI setup](MCP-SETUP.md#codex-cli-示例). Once connected, start a new conversation.

> How did we fix the Atlas startup problem? Did we test upgrades? Please cite the evidence.

Look for a `prism_search` call and open the cited revision while signed in. With the full demo text, the answer should distinguish a successful offline launch on machine A from an untested upgrade. If there is no call, ask the client to search Prism explicitly. Clients decide whether to pass initialization instructions to the model, and models may skip tools. For clients that require a local file, choose **Prism skills → Download official SKILL.md**. Update that copy manually.

### Optional project rules

In **Prism skills → New skill**, add a project convention such as “List tested and untested platforms separately.” Choose **Preview release**, select the receiving connections and approve the release. Agents can discover these rules with `prism_list_skills` and read them with `prism_get_skill`. Rules cannot grant access. To review edits before they take effect, issue a **Suggest only** key and use **Review suggestions**. See the [agent guide](AGENT-GUIDE.md) for tool arguments, conflicts and retries.

Check access or revoke a connection under **Agent connections**. Revocation blocks future requests. It cannot recall copies a client already received. Press Ctrl+C to end the demo.

## How Prism works

```mermaid
flowchart LR
    Web["Browser"] -->|Web API| Core["Prism service<br/>Permissions and revision checks"]
    Agent["AI client"] -->|MCP| Core
    Core --> DB[("SQLite<br/>Documents, history and search index")]
    Core --> Files["Attachment files"]
```

- **Keep conclusions and evidence together.** Collect a test log, an excerpt or a file once and link it to several documents. A regular source link follows the latest snapshot. A citation pins the snapshot and location that supported the claim. Prism does not fetch source URLs automatically.
- **Control what each agent sees.** Set exceptions anywhere in a document tree. A source first collected from a document copies its permissions once. Later changes are independent. Check **Source permissions** if an agent can see the review but needs access to the original log. A grant covers every snapshot and attachment of that source.
- **Review changes.** Web and MCP share the same search index, history and permission checks. Stale edits are rejected. Restoring an old version creates a new revision and keeps intervening changes. Text search works offline. [Local semantic search](OPERATIONS.md#检索和本机向量化) is optional and off by default.

Read about [a request through the system](ARCHITECTURE.md#从一次提问看架构), the [data model](design/domain-model.md) and the [product goals](PRODUCT.md).

## Keep your library

After installing dependencies as above, run `pnpm build` and `pnpm start` for local Web access. To enable local MCP as well, use `PRISM_LOCAL_MCP=1 pnpm start` for each start. In a second private terminal at the repository root, run `pnpm owner:init`. Enter the code at [Prism](http://127.0.0.1:8787) within ten minutes and set the owner username and a 15–128 character password. There is no default account. For password recovery use `pnpm owner:recover`.

The default directory is `data/server`. A new service library uses schema 16 and starts empty. Keep it separate from demo and [archived desktop](DESKTOP-ARCHIVE.md) data. Use [complete backups](OPERATIONS.md#终端命令) for recovery and [Markdown export](OPERATIONS.md#离线-markdown-副本) for offline reading.

### Deploy with Docker

Use a Linux AMD64 or ARM64 host with Docker Engine and the Compose plugin. The wizard requires a local Docker Unix socket and Compose support for `up --wait-timeout`. The default installation serves Web only at `http://127.0.0.1:18788` on the host. For a [cloud client](#connect-a-cloud-agent), point a dedicated hostname at the server and enable HTTPS and MCP.

- **Already running v0.9.1?** Compare `$HOME/prism-v0.9.1/REVISION` with the commit on the [release page](https://github.com/zhengwn/prism/releases/tag/v0.9.1). Rerunning the installer will not upgrade or overwrite an earlier build. Keep the files and volumes intact and [verify the original kit](DEPLOY-VERIFY.md#已装过-v091). If the volume check fails, leave the pending settings and restore marker in place. After archiving pending settings, [resume the restore with the original `prism.sh`](DEPLOY-VERIFY.md#归档后继续恢复) or use a verified installer from that exact build.
- **Moving from v0.9.0 or an older test package?** [Back it up and stop it first](DEPLOY-VERIFY.md#从旧版本迁移). Select restore during the first installation to keep your data.

Run this single command in a private terminal on the server, then choose an option in the [Docker wizard](DEPLOY-VERIFY.md#交互安装).

```sh
curl -fsSL https://github.com/zhengwn/prism/releases/latest/download/install.sh | sh
```

Choose **5** on the first screen to check the host and exit. A normal install runs the same checks automatically. The four deployment choices appear only on a new installation. With saved settings or an unfinished restore, the first screen offers **1** to review the current configuration or restore progress and **5** to check the host.

1. For a new installation with TCP ports 80 and 443 free and reachable from the internet, choose **2** for automatic HTTPS, enter the hostname without a scheme or path, then choose **2** to enable remote MCP. The defaults leave MCP off. If Nginx or Caddy already serves the site, choose [4 at the first prompt](DEPLOY-VERIFY.md#使用宿主机反向代理).
2. For a new library, press Enter at the restore prompt. Check the Web and MCP addresses and type `y`. Open the Web address within ten minutes, enter the terminal’s setup code and create the owner account. Expand **Missing or expired setup code?** only if you need a replacement. A restored library keeps its owner account and requires fresh agent grants.
3. Save a document titled `Atlas`. Select **Grant access → Create → Copy setup instructions** and paste them into a trusted cloud agent’s chat. Follow its authorization link and verify the Prism address and client callback. Choose Atlas and change **Read only** to **Read and create**. Select **Allow access**.
4. Ask the agent to create a child under Atlas called “Launch test” with the text “Machine A started offline”, read it back and return the revision link. Open that link while signed in and check the text, author and revision 1. Give a second agent its own **Read only** connection to Atlas to verify the handoff.

**API key option for earlier builds or clients without compatible OAuth.** On the latest version of Atlas, select **Grant access** and expand **Use an API key instead** if shown. Name the connection, choose **Read and create**, then **Generate API key**. In the client, set the Streamable HTTP URL to the displayed address ending in `/mcp` and enter the key alone in **Bearer Token**. Save it before choosing **I saved the key**. Keep credentials out of chat. Continue with step 4 above.

#### Standalone Compose for a NAS or control panel

Use a **separate project directory** for [standalone Compose](DEPLOY-VERIFY.md#标准-docker-compose). Never overwrite the wizard’s `$HOME/prism-v0.9.1/compose.yaml` or reuse its project name and volumes. This path skips the wizard.

1. From the same [release](https://github.com/zhengwn/prism/releases/tag/v0.9.1), download `SHA256SUMS`, the matching `prism-ubuntu-amd64.tar.gz` or `prism-ubuntu-arm64.tar.gz` archive and **one** template. The archive names are retained for compatibility. Verify both downloads. Check for an existing image with the same tag before importing `image.tar.gz` from inside the archive.
2. Save the [local Web template](https://github.com/zhengwn/prism/releases/download/v0.9.1/compose.yaml) or [HTTPS template](https://github.com/zhengwn/prism/releases/download/v0.9.1/compose.https.yaml) as `compose.yaml` in the new project. Set `PRISM_ARCH=arm64` on ARM64. The local Web template binds to loopback. For HTTPS, copy `configure.mjs` from the same archive next to the YAML file, set `PRISM_DOMAIN` to your dedicated hostname and make ports 80 and 443 available. Set `PRISM_GATEWAY_MCP=1` only if you want remote MCP.
3. Deploy the project. When `prism` is healthy, open its container terminal and run `node apps/server/dist/owner.js setup` from `/opt/prism`. Enter the code in the browser within ten minutes. With remote MCP enabled, continue from step 3 of the wizard walkthrough above.

[Operations](OPERATIONS.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [Roadmap](ROADMAP.md) · [Contributing](CONTRIBUTING.md)

## License

Prism's own service code and documentation use the [MIT + NO CLAUDE License (MITNC-1.0)](../LICENSE). This source-available license does not meet the OSI Open Source Definition. Section 2 excludes Anthropic, its affiliates and the people and systems specified there. Other users may modify, distribute and sell the work subject to the license, including its requirements to preserve the copyright notice, permission notice and exclusions.

Independent users may choose their own tools for purposes unrelated to Anthropic. That use grants Anthropic no rights to retain the work or train or evaluate models on it. See the [full terms](../LICENSE).

Copies previously licensed under GPL-3.0-or-later retain those terms. The [desktop archive](DESKTOP-ARCHIVE.md) and third-party components retain their respective licenses. See the [third-party notices](licenses/THIRD_PARTY_NOTICES.md) and [license texts](licenses/THIRD_PARTY_LICENSES.txt).
