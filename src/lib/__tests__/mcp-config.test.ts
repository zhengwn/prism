import { afterEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.clearAllMocks();
});

it("keeps Windows paths and the selected profile but never exports the HTTP token", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const mcpCommand = String.raw`C:\Program Files\Prism\prism-sidecar.exe`;
  const mcpDataDir = String.raw`D:\Prism Data\资料`;
  vi.mocked(invoke).mockResolvedValueOnce({
    url: "http://127.0.0.1:8765", token: "test-secret", mcpCommand, mcpDataDir,
  });
  const { api } = await import("../api");
  const text = await api.mcpConfig();
  expect(invoke).toHaveBeenCalledWith("get_sidecar_url");
  expect(JSON.parse(text!)).toEqual({
    mcpServers: { prism: { command: mcpCommand, args: ["mcp", "--data-dir", mcpDataDir] } },
  });
  expect(text).not.toContain("test-secret");
});

it("does not advertise a missing frozen runtime in browser mode", async () => {
  const { api } = await import("../api");
  expect(await api.mcpConfig()).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});
