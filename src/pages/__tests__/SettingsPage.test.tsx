import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { SettingsPage } from "../SettingsPage";
import { usePrismStore } from "@/store";
import * as api from "@/lib/api";
import * as notifications from "@/lib/notifications";
import type { DistillProgress, LlmConfig, ProviderSchema } from "@/types";

// `useTheme` calls `window.matchMedia` for the system-mode live listener.
// jsdom doesn't ship one; mock it before any module that touches the hook
// imports. The handler is a no-op — we don't assert on theme state, just on
// the AI section rendering.
beforeAll(() => {
  if (!window.matchMedia) {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  }
});

vi.mock("@/lib/api", () => ({
  api: {
    privacy: vi.fn(async () => ({ distillation: true, vectors: true, answers: true, webhooks: true })),
    setPrivacy: vi.fn(),
    processing: vi.fn(async () => {
      const counts = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
      return { configured: true, pausedSources: [], distill: counts, embed: counts, used: 0,
        dailyLimit: 0, keyInvalid: false, vectorsAvailable: false };
    }),
    health: vi.fn(),
    agentAccess: vi.fn(async () => ({ grants: [], projects: [] })),
    issueAgent: vi.fn(),
    revokeAgent: vi.fn(),
    mcpConfig: vi.fn(async () => null),
    sidecarEndpoint: vi.fn(async () => "http://127.0.0.1:8765"),
    listProviders: vi.fn(),
    getLlmConfig: vi.fn(),
    setLlmConfig: vi.fn(),
    getPendingDistillCount: vi.fn(),
    redistill: vi.fn(),
    syncAll: vi.fn(),
    // RedistillBlock mounts useDistillProgress(): seed via getDistillStatus()
    // then subscribe. Pending seed keeps it at the idle snapshot; the
    // subscription is a no-op that returns an unsubscribe fn.
    getDistillStatus: vi.fn(() => new Promise(() => {})),
    subscribeDistillProgress: vi.fn(() => () => {}),
  },
  isTauri: vi.fn(() => false),
  SIDECAR_BASE: "http://127.0.0.1:8765",
  PrismAPIError: class PrismAPIError extends Error {
    constructor(public status: number, message: string) {
      super(message);
      this.name = "PrismAPIError";
    }
  },
}));

// Keep the real localStorage-backed getStored/setStored (the store imports
// them); stub the permission request + notify.
vi.mock("@/lib/notifications", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/notifications")>();
  return { ...actual, ensureNotificationPermission: vi.fn(), notify: vi.fn() };
});

beforeEach(() => {
  vi.mocked(api.isTauri).mockReturnValue(false);
});

// v0.2a+: only 2 providers, both key-required. `defaultModel` carries
// the USER-FACING model id (no litellm routing prefix) — the distiller
// prepends the prefix internally.
const FAKE_SCHEMAS: ProviderSchema[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    hint: "Best for Chinese, cheap",
    requiresKey: true,
    defaultModel: "deepseek-v4-pro",
    fields: [
      { name: "api_key", label: "API key", required: true, placeholder: "sk-…" },
    ],
  },
  {
    id: "minimax",
    label: "MiniMax",
    hint: "M3 — 1M context, OpenAI-compatible",
    requiresKey: true,
    defaultModel: "MiniMax-M3",
    fields: [
      { name: "api_key", label: "API key", required: true, placeholder: "ey…" },
    ],
  },
];

const FAKE_LLM_CONFIG: LlmConfig = {
  provider: "deepseek",
  configured: true,
  // Simulate the trailing-4 + length surface the Tauri sidecar ships:
  // real builds populate both together from the keystore decrypt.
  keyLast4: "1dh4",
  keyLength: 35,
  model: "deepseek-v4-pro",
};

function renderWithQuery(ui: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return render(<QueryClientProvider client={qc}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>);
}

/**
 * Wait until the provider dropdown has finished hydrating from React Query:
 * the schemas query must have resolved, the config query must have resolved,
 * and the controlled `<select>` must reflect the active provider. Without
 * this, assertions on the field set can race the initial render and see
 * a half-rendered (no options, no apiKey) form.
 */
async function waitForSchemasLoaded() {
  // The 2nd option (minimax) only exists once the schemas query resolves,
  // so waiting for it is a clean sync barrier.
  await screen.findByRole("option", { name: /MiniMax/ });
}

describe("SettingsPage — Provider switcher (AiSection)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.api.listProviders).mockResolvedValue(FAKE_SCHEMAS);
    vi.mocked(api.api.getLlmConfig).mockResolvedValue(FAKE_LLM_CONFIG);
    vi.mocked(api.api.setLlmConfig).mockImplementation(async (update) => ({
      provider: update.provider,
      configured: Boolean(update.apiKey),
      model: update.model,
      baseUrl: update.baseUrl,
    }));
    vi.mocked(api.api.health).mockResolvedValue({
      ok: true,
      version: "test",
      sourcesCount: 0,
      itemsCount: 0,
      distillerConfigured: true,
      dbPath: "/tmp/test.db",
      uptimeSec: 0,
    });
    vi.mocked(api.api.getPendingDistillCount).mockResolvedValue({ pending: 0 });
  });

  it("initial render with deepseek shows the API key input and the inline model field", async () => {
    renderWithQuery(<SettingsPage />);
    await waitForSchemasLoaded();

    const select = screen.getByTestId("provider-select");
    expect(select).toHaveValue("deepseek");

    // API key is present
    expect(screen.getByTestId("provider-api-key")).toBeInTheDocument();

    // Model field is inline (no "Advanced" disclosure in v0.2a+).
    const model = screen.getByTestId("provider-model");
    expect(model).toBeInTheDocument();
    // The placeholder should carry the user-facing model id (no
    // litellm routing prefix leaking into the UI).
    expect(model).toHaveAttribute("placeholder", "deepseek-v4-pro");

    // v0.2a+: no ollama / base-url / no-key-hint / advanced-disclosure
    expect(screen.queryByTestId("provider-ollama-host")).not.toBeInTheDocument();
    expect(screen.queryByTestId("provider-base-url")).not.toBeInTheDocument();
    expect(screen.queryByTestId("provider-no-key-hint")).not.toBeInTheDocument();
    expect(screen.queryByTestId("provider-advanced")).not.toBeInTheDocument();
  });

  it("switching to minimax updates the model placeholder to 'M3' (user-facing id)", async () => {
    renderWithQuery(<SettingsPage />);
    await waitForSchemasLoaded();

    const select = screen.getByTestId("provider-select");
    fireEvent.change(select, { target: { value: "minimax" } });

    // Both providers need a key, so the api-key field stays.
    expect(screen.getByTestId("provider-api-key")).toBeInTheDocument();

    // Model field stays inline. Placeholder switches to the user-facing
    // MiniMax id "MiniMax-M3" — the litellm "openai/" prefix must NOT
    // leak into the UI placeholder.
    const model = screen.getByTestId("provider-model");
    expect(model).toHaveAttribute("placeholder", "MiniMax-M3");
  });

  it("switching back to deepseek restores the 'deepseek-v4-pro' placeholder", async () => {
    renderWithQuery(<SettingsPage />);
    await waitForSchemasLoaded();

    const select = screen.getByTestId("provider-select");
    fireEvent.change(select, { target: { value: "minimax" } });
    fireEvent.change(select, { target: { value: "deepseek" } });

    const model = screen.getByTestId("provider-model");
    expect(model).toHaveAttribute("placeholder", "deepseek-v4-pro");
  });

  it("creates a scoped configuration once and revokes its grant", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    const server = { command: "/example/prism-sidecar", args: ["mcp", "--data-dir", "/sample"] };
    vi.mocked(api.api.mcpConfig).mockResolvedValueOnce(JSON.stringify({ mcpServers: { prism: server } }));
    const grant = { id: "abc", name: "Writer", projectId: "p", mode: "pending" as const, canSuggest: true };
    vi.mocked(api.api.issueAgent).mockResolvedValueOnce({ grant, token: "example" });
    vi.mocked(api.api.agentAccess).mockResolvedValueOnce({ grants: [], projects: [] })
      .mockResolvedValueOnce({ grants: [grant], projects: [{ id: "p", name: "Demo" }] });
    renderWithQuery(<SettingsPage />);
    await screen.findByTestId("mcp-config");
    expect(await screen.findByLabelText("agents.mode")).toHaveValue("read");
    fireEvent.change(screen.getByLabelText("agents.name"), { target: { value: "Writer" } });
    fireEvent.change(screen.getByLabelText("agents.newProject"), { target: { value: "Demo" } });
    fireEvent.change(screen.getByLabelText("agents.mode"), { target: { value: "pending" } });
    expect(screen.getByLabelText("agents.suggest")).not.toBeChecked();
    fireEvent.click(screen.getByLabelText("agents.suggest"));
    fireEvent.click(screen.getByText("agents.issue"));
    const generated = await screen.findByText(/PRISM_AGENT_TOKEN/);
    expect(api.api.issueAgent).toHaveBeenCalledWith({ name: "Writer", newProject: "Demo", mode: "pending", canSuggest: true });
    expect(JSON.parse(generated.textContent!).mcpServers["prism-abc"]).toEqual({
      command: server.command, args: [...server.args, "--project"], env: { PRISM_AGENT_TOKEN: "example" },
    });
    fireEvent.click(screen.getByText("agents.hide"));
    expect(screen.queryByText(/PRISM_AGENT_TOKEN/)).toBeNull();
    fireEvent.click(await screen.findByText("agents.revoke"));
    await waitFor(() => expect(api.api.revokeAgent).toHaveBeenCalledWith("abc"));
  });

  it("shows the installed stdio command without exposing the loopback token", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    const server = { command: "/Applications/Prism.app/Contents/MacOS/prism-sidecar", args: ["mcp"] };
    vi.mocked(api.api.mcpConfig).mockResolvedValueOnce(JSON.stringify({ mcpServers: { prism: server } }));
    renderWithQuery(<SettingsPage />);
    const config = await screen.findByTestId("mcp-config");
    expect(JSON.parse(config.textContent!)).toEqual({ mcpServers: { prism: server } });
  });

  it("clicking save calls api.setLlmConfig with provider and the typed apiKey", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    renderWithQuery(<SettingsPage />);
    await waitForSchemasLoaded();

    // Provider schemas and the saved config load separately. A real user
    // cannot focus the field until the config has populated the form.
    await waitFor(() => expect(screen.getByTestId("provider-api-key")).toBeEnabled());
    // Type into the API key field while still on deepseek
    const keyInput = screen.getByTestId("provider-api-key");
    fireEvent.focus(keyInput);
    fireEvent.change(keyInput, { target: { value: "sk-test-1234" } });

    // Click save
    fireEvent.click(screen.getByTestId("provider-save"));

    await waitFor(() => {
      expect(api.api.setLlmConfig).toHaveBeenCalled();
    });

    const call = vi.mocked(api.api.setLlmConfig).mock.calls[0]?.[0];
    expect(call).toBeDefined();
    expect(call!.provider).toBe("deepseek");
    expect(call!.apiKey).toBe("sk-test-1234");
    expect(call!.model).toBeUndefined();
  });

  it("saves a trimmed DeepSeek model and displays the persisted value in the desktop app", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    renderWithQuery(<SettingsPage />);

    const model = screen.getByTestId("provider-model");
    await waitFor(() => expect(model).toHaveValue("deepseek-v4-pro"));
    fireEvent.change(model, { target: { value: "  deepseek-custom  " } });
    fireEvent.click(screen.getByTestId("provider-save"));

    await waitFor(() => expect(api.api.setLlmConfig).toHaveBeenCalledWith({
      provider: "deepseek",
      model: "deepseek-custom",
    }));
    await waitFor(() => expect(model).toHaveValue("deepseek-custom"));
  });

  it("preserves the saved DeepSeek model when switching back from MiniMax", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.api.getLlmConfig).mockResolvedValue({
      provider: "minimax",
      configured: false,
      model: "MiniMax-M3",
    });
    renderWithQuery(<SettingsPage />);
    await waitForSchemasLoaded();

    const select = screen.getByTestId("provider-select");
    await waitFor(() => expect(select).toHaveValue("minimax"));
    fireEvent.change(select, { target: { value: "deepseek" } });
    const model = screen.getByTestId("provider-model");
    expect(model).toHaveValue("");
    expect(model).toHaveAttribute("placeholder", "deepseek-v4-pro");

    const savedConfig = { ...FAKE_LLM_CONFIG, model: "deepseek-custom" };
    vi.mocked(api.api.setLlmConfig).mockResolvedValue(savedConfig);
    vi.mocked(api.api.getLlmConfig).mockResolvedValue(savedConfig);
    fireEvent.click(screen.getByTestId("provider-save"));

    await waitFor(() => expect(api.api.setLlmConfig).toHaveBeenCalledWith({ provider: "deepseek" }));
    await waitFor(() => expect(model).toHaveValue("deepseek-custom"));
  });

  it("explicitly resets a DeepSeek model cleared in the desktop app", async () => {
    vi.mocked(api.isTauri).mockReturnValue(true);
    vi.mocked(api.api.getLlmConfig).mockResolvedValue({ ...FAKE_LLM_CONFIG, model: "deepseek-custom" });
    vi.mocked(api.api.setLlmConfig).mockResolvedValue(FAKE_LLM_CONFIG);
    renderWithQuery(<SettingsPage />);

    const model = screen.getByTestId("provider-model");
    await waitFor(() => expect(model).toHaveValue("deepseek-custom"));
    fireEvent.change(model, { target: { value: "  " } });
    vi.mocked(api.api.getLlmConfig).mockResolvedValue(FAKE_LLM_CONFIG);
    fireEvent.click(screen.getByTestId("provider-save"));

    await waitFor(() => expect(api.api.setLlmConfig).toHaveBeenCalledWith({ provider: "deepseek", model: "" }));
    await waitFor(() => expect(model).toHaveValue("deepseek-v4-pro"));
  });

  it("reports a redistillation that finishes before the start request resolves", async () => {
    const startedAt = "2026-11-27T12:00:00Z";
    let publishProgress: ((progress: DistillProgress) => void) | undefined;
    vi.mocked(api.api.getPendingDistillCount).mockResolvedValue({ pending: 1 });
    vi.mocked(api.api.subscribeDistillProgress).mockImplementationOnce((publish) => {
      publishProgress = publish;
      return () => {};
    });
    vi.mocked(api.api.redistill).mockImplementationOnce(async () => {
      publishProgress?.({
        isRunning: false,
        startedAt,
        finishedAt: "2026-11-27T12:00:01Z",
        pending: 1,
        distilled: 1,
        failed: 0,
      });
      return { startedAt, startedPending: 1, distilled: 0, failed: 0, keyInvalid: false, sampleFailures: [], background: true };
    });
    renderWithQuery(<SettingsPage />);

    const button = screen.getByTestId("redistill-pending");
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByTestId("redistill-feedback")).toHaveTextContent("settings.redistill.result"));
  });
});

describe("SettingsPage — Notifications card", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.api.listProviders).mockResolvedValue(FAKE_SCHEMAS);
    vi.mocked(api.api.getLlmConfig).mockResolvedValue(FAKE_LLM_CONFIG);
    vi.mocked(api.api.health).mockRejectedValue(new Error("Sidecar unavailable"));
    vi.mocked(api.api.getPendingDistillCount).mockResolvedValue({ pending: 0 });
    usePrismStore.setState({ notificationsEnabled: false });
    localStorage.clear();
  });

  it("enables notifications when permission is granted", async () => {
    vi.mocked(notifications.ensureNotificationPermission).mockResolvedValue(true);
    renderWithQuery(<SettingsPage />);

    const toggle = await screen.findByTestId("notifications-toggle");
    expect(toggle).toHaveAttribute("data-enabled", "false");

    fireEvent.click(toggle);

    await waitFor(() => expect(notifications.ensureNotificationPermission).toHaveBeenCalled());
    await waitFor(() => expect(usePrismStore.getState().notificationsEnabled).toBe(true));
    expect(toggle).toHaveAttribute("data-enabled", "true");
  });

  it("stays off and shows a hint when permission is denied", async () => {
    vi.mocked(notifications.ensureNotificationPermission).mockResolvedValue(false);
    renderWithQuery(<SettingsPage />);

    const toggle = await screen.findByTestId("notifications-toggle");
    fireEvent.click(toggle);

    await waitFor(() => expect(screen.getByTestId("notifications-denied")).toBeInTheDocument());
    expect(usePrismStore.getState().notificationsEnabled).toBe(false);
    expect(toggle).toHaveAttribute("data-enabled", "false");
  });
});
