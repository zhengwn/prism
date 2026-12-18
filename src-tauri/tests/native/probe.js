// Loaded only by the dedicated debug native-smoke build. No browser mock.
(async () => {
  if (window.__prismProbe) return;
  window.__prismProbe = true;
  const invoke = (name, params) => window.__TAURI_INTERNALS__.invoke(name, params);
  const steps = [];
  const startup = { initialVisibility: document.visibilityState };
  let phase = "startup";
  const enter = async (name) => {
    phase = name;
    await invoke("plugin:event|emit", { event: "prism-native-phase", payload: name });
  };
  const check = (value) => { if (!value) throw Error(phase); };
  const wait = async (probe) => {
    // A background WebView may coalesce timers. Bound each wait by elapsed time.
    const deadline = performance.now() + 90_000;
    while (performance.now() < deadline) {
      try { const result = await probe(); if (result) return result; } catch { /* still starting */ }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw Error(phase);
  };
  const finish = (ok) => invoke("plugin:event|emit", {
    event: "prism-native-result", payload: { ok, phase, steps, startup },
  });
  try {
    await enter("startup");
    const connection = await invoke("get_sidecar_url");
    check(connection.mcpCommand && connection.token && connection.port === 18765);
    await wait(() => document.querySelector('[data-testid="startup"]') || document.querySelector('[href="/briefs"]'));
    if (document.querySelector('[data-testid="startup"]')) {
      check(!document.querySelector("nav") && !document.querySelector("aside"));
      steps.push("isolated-startup");
    }
    const api = async (path, payload) => {
      const response = await fetch(connection.url + path, {
        method: payload ? "POST" : "GET",
        headers: { "Content-Type": "application/json", "X-Prism-Token": connection.token },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      check(response.ok);
      return response.json();
    };
    // Both timestamps are relative to WebView navigation, not process launch.
    await wait(async () => {
      if (!(await api("/health")).ok) return false;
      startup.healthMs ??= Math.round(performance.now());
      return document.querySelector('[href="/briefs"]');
    });
    startup.navigationMs = Math.round(performance.now());
    startup.readyVisibility = document.visibilityState;
    check(!(await invoke("get_llm_config")).configured);
    check((await api("/api/sources")).length > 0);
    steps.push(phase);
    const click = async (id) => {
      const button = await wait(() => document.querySelector(`[data-testid="${id}"]:not(:disabled)`));
      button.click();
    };
    const setValue = (input, value) => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value").set.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };
    const fill = (id, value) => setValue(document.querySelector(`[data-testid="${id}"]`), value);
    const button = (pattern, scope = document) => wait(() =>
      [...scope.querySelectorAll("button:not(:disabled)")].find(el => pattern.test(el.textContent.trim())));
    await enter("content-policy");
    // The debug probe runs via native eval. A new inline script must remain blocked.
    const blocked = document.createElement("script");
    blocked.textContent = "window.__prismUnexpectedInline = true";
    document.head.appendChild(blocked);
    blocked.remove();
    check(!window.__prismUnexpectedInline);
    steps.push(phase);
    await enter("offline-capture");
    check((await api("/api/items")).length === 0);
    document.querySelector('[href="/start"]').click();
    await wait(() => document.querySelector('[data-testid="guide"]'));
    (await button(/^(Quick note|随手记)$/)).click();
    const initial = "OfflineFixture · 干净环境复验";
    setValue(await wait(() => document.querySelector("dialog[open] textarea")), initial);
    (await button(/^(Close|关闭)$/, document.querySelector("dialog[open]"))).click();
    (await button(/^(Keep draft|保留草稿)$/)).click();
    await wait(() => !document.querySelector("dialog[open]"));
    check((await api("/api/notes?q=OfflineFixture")).length === 0);
    (await button(/^(Write a note|写一条笔记)$/)).click();
    check((await wait(() => document.querySelector("dialog[open] textarea"))).value === initial);
    steps.push("local-draft");
    (await button(/^(Save|保存)$/, document.querySelector("dialog[open]"))).click();
    await wait(() => !document.querySelector("dialog[open]"));
    const savedLink = await wait(() => document.querySelector('[href="/knowledge#notes"]'));
    savedLink.click();
    await wait(() => [...document.querySelectorAll("main button")].some(el => el.textContent.includes("OfflineFixture")));
    steps.push("guide-note");
    const note = (await api("/api/notes?q=OfflineFixture"))[0];
    check(note.body === initial && note.revision === 1);
    steps.push(phase);
    await enter("offline-restart");
    await invoke("restart_sidecar");
    await wait(async () => (await api("/api/notes?q=OfflineFixture"))[0]?.id === note.id);
    check(!(await api("/health")).distillerConfigured);
    await enter("global-search");
    await click("command-palette-trigger");
    setValue(await wait(() => document.querySelector('[data-testid="command-palette-input"]')), "OfflineFixture");
    (await wait(() => document.querySelector('[data-command-item="note-' + note.id + '"]'))).click();
    const preview = await wait(() => document.querySelector("dialog[open]"));
    check(preview.textContent.includes(initial));
    (await button(/^(Close|关闭)$/, preview)).click();
    await wait(() => !document.querySelector("dialog[open]"));
    steps.push(phase);
    await enter("offline-restart");
    document.querySelector('[href="/knowledge"]').click();
    (await button(/^(Private notes|私人记录)/)).click();
    const search = await wait(() => document.querySelector('[data-testid="page-filter"]'));
    setValue(search, "OfflineFixture");
    (await button(/OfflineFixture/)).click();
    const dialog = await wait(() => document.querySelector("dialog[open]"));
    (await button(/^(Edit|编辑)$/, dialog)).click();
    const markdown = "# OfflineFixture\n- revised";
    setValue(await wait(() => dialog.querySelector("textarea")), markdown);
    dialog.querySelector("summary").click();
    const conditions = [...dialog.querySelectorAll("label")].find(el => /^(When it applies|适用条件)/.test(el.textContent));
    setValue(conditions.querySelector("textarea"), "CleanSystemFixture");
    (await button(/^(Save|保存)$/, dialog)).click();
    await wait(() => !document.querySelector("dialog[open]"));
    setValue(search, "CleanSystemFixture");
    (await button(/CleanSystemFixture/)).click();
    const summary = await wait(() => document.querySelector("dialog[open] summary"));
    summary.click();
    (await button(/^(Restore as new revision|恢复为新版本)$/, summary.parentElement)).click();
    await wait(() => !document.querySelector("dialog[open]"));
    const versions = await api("/api/notes/" + note.id + "/history");
    check(versions.length === 3 && versions[0].body === initial && versions[1].body === markdown);
    check(versions[1].conditions === "CleanSystemFixture" && versions[2].revision === 1);
    setValue(search, "");
    steps.push(phase);
    await enter("guide");
    document.querySelector('[href="/start"]').click();
    await click("guide-add");
    await wait(() => document.querySelector('[data-testid="add-source-name"]'));
    fill("add-source-name", "PrismFixture");
    fill("add-source-url", "http://127.0.0.1:__FIXTURE_PORT__/feed");
    await click("add-source-submit");
    await click("guide-sync");
    await click("guide-read");
    await click("guide-check");
    await click("guide-find");
    await wait(() => document.querySelector('[data-testid="guide"] blockquote')?.textContent.includes("PrismFixture"));
    await click("guide-protect");
    await click("guide-backup");
    await click("guide-finish");
    steps.push(phase);
    await enter("offline-ask");
    document.querySelector('[href="/ask"]').click();
    await wait(() => document.querySelector('[data-testid="qa-question"]'));
    await wait(() => document.querySelector('main a[href="/settings#model"]'));
    const options = [...document.querySelectorAll('main form input[type="checkbox"]')];
    check(options.length === 2 && options.every(option => option.disabled && !option.checked));
    fill("qa-question", "PrismFixture");
    await click("qa-submit");
    await wait(() => document.querySelectorAll('main a[href^="https://example.org/orion/"]').length === 2);
    check((await api("/api/processing")).used === 0);
    steps.push(phase);
    await enter("evidence");
    const answer = await api("/api/qa", { question: "PrismFixture", semantic: false, generate: false });
    check(answer.evidence.length === 2);
    steps.push(phase);
    await enter("brief");
    document.querySelector('[href="/briefs"]').click();
    const card = await wait(() => document.querySelector('[data-testid="event-card"]'));
    check(card.querySelectorAll('a[href^="https://example.org/orion/"]').length === 2);
    card.querySelector("li button").click();
    await wait(() => document.querySelector("aside details")?.textContent.includes("PrismFixture"));
    steps.push(phase);
    await enter("knowledge-unit");
    await click("unit-create");
    await wait(() => document.querySelector('[data-testid="unit-title"]'));
    fill("unit-problem", "How do I reuse this method?");
    fill("unit-title", "Fixture lesson");
    fill("unit-claim", "A local source is available.");
    fill("unit-quote", "PrismFixture");
    await click("unit-save");
    await wait(() => !document.querySelector('[data-testid="unit-save"]'));
    document.querySelector('[href="/knowledge"]').click();
    await click("unit-locate");
    await wait(() => document.querySelector("aside mark")?.textContent === "PrismFixture");
    steps.push(phase);
    await enter("unit-revision");
    await click("unit-edit");
    await wait(() => document.querySelector('[data-testid="unit-title"]'));
    fill("unit-title", "Revised fixture");
    await click("unit-save");
    await wait(() => document.querySelector("article h3")?.textContent === "Revised fixture");
    await click("unit-review");
    await click("unit-history");
    await click("unit-snapshot");
    await click("unit-restore");
    await click("unit-restore-confirm");
    await wait(() => document.querySelector("article h3")?.textContent === "Fixture lesson");
    steps.push(phase);
    await enter("unit-evidence");
    document.querySelector('[href="/ask"]').click();
    await wait(() => document.querySelector('[data-testid="qa-question"]'));
    fill("qa-question", "How do I reuse this method?");
    await click("qa-submit");
    await wait(() => document.querySelector('[data-testid="unit-answer"]')?.textContent.includes("Fixture lesson"));
    const verified = await api("/api/qa", { question: "How do I reuse this method?", generate: false, semantic: false });
    check(verified.status === "insufficient" && !verified.unitEvidence[0].usable && verified.unitEvidence[0].revision === 3);
    steps.push(phase);
    await enter("mcp-config");
    document.querySelector('[href="/settings"]').click();
    await enter("settings-sections");
    for (const id of ["privacy", "model", "backup", "connections"]) {
      const link = await wait(() => document.querySelector(`main a[href="/settings#${id}"]`));
      link.click();
      await wait(() => link.getAttribute("aria-current") === "location" &&
        document.getElementById(id).getBoundingClientRect().top < innerHeight);
    }
    steps.push(phase);
    await enter("mcp-config");
    const configNode = await wait(() => document.querySelector('[data-testid="mcp-config"]'));
    const mcp = JSON.parse(configNode.textContent).mcpServers.prism;
    check(mcp.command === connection.mcpCommand && mcp.args[0] === "mcp");
    check(!configNode.textContent.includes(connection.token));
    steps.push(phase);
    await enter("project-authorization");
    const issue = await wait(() => [...document.querySelectorAll("fieldset:not(:disabled)")]
      .find(el => el.querySelector("option[value=direct]")));
    const inputs = issue.querySelectorAll("input");
    setValue(inputs[0], "NativeAgent");
    setValue(inputs[1], "NativeProject");
    const mode = issue.querySelector("option[value=pending]").parentElement;
    mode.value = "pending";
    mode.dispatchEvent(new Event("change", { bubbles: true }));
    (await wait(() => issue.querySelector('input[type="checkbox"]'))).click();
    (await wait(() => issue.querySelector("button:not(:disabled)"))).click();
    const node = await wait(() => [...document.querySelectorAll("pre")].find(el => el.textContent.includes("PRISM_AGENT_TOKEN")));
    const scoped = Object.values(JSON.parse(node.textContent).mcpServers)[0];
    check(scoped.command === connection.mcpCommand && scoped.args.includes("--project"));
    check(!node.textContent.includes(connection.token) && scoped.env.PRISM_AGENT_TOKEN);
    const access = await api("/api/agents");
    check(access.grants.length === 1 && access.grants[0].canSuggest && access.grants[0].mode === "pending");
    check(!JSON.stringify(access).includes(scoped.env.PRISM_AGENT_TOKEN));
    (await button(/^(Revoke|撤销授权)$/)).click();
    await wait(async () => !(await api("/api/agents")).grants.length && !node.isConnected);
    steps.push(phase);
    await enter("keystore");
    const config = await invoke("set_llm_config", { config: {
      provider: "deepseek", apiKey: "prism-native-test-only-4391",
    } });
    check(config.configured && config.keyLast4 === "4391" && !config.apiKey);
    await wait(async () => (await api("/health")).distillerConfigured);
    check((await invoke("get_llm_config")).keyLast4 === "4391");
    steps.push(phase);
    await enter("restart");
    await invoke("restart_sidecar");
    await wait(async () => (await api("/health")).distillerConfigured);
    check((await api("/api/items?q=PrismFixture")).length === 2);
    const restored = (await api("/api/units?state=candidate"))[0];
    check(restored.title === "Fixture lesson" && restored.revision === 3 && restored.historyCount === 2);
    const problems = await api("/api/units/problems");
    check(problems[0].problem === "How do I reuse this method?" && problems[0].candidates === 1);
    steps.push(phase);
    await enter("notification");
    if (await invoke("plugin:notification|is_permission_granted")) {
      await invoke("plugin:notification|notify", { options: { title: "Prism", body: "Prism · Native smoke test" } });
      steps.push("notification-request");
    } else {
      steps.push("notification-permission-unavailable");
    }
    await enter("exit");
    await finish(true);
  } catch (err) {
    console.error("Native smoke failed", phase, err);
    await finish(false);
  }
})();
