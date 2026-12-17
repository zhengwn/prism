import { act, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { useEvidenceNotifications } from "../useEvidenceNotifications";
import { usePrismStore } from "@/store";
import { notify } from "@/lib/notifications";
import { api } from "@/lib/api";

vi.mock("@/lib/api", () => ({ api: { savedQuestions: vi.fn(async () => [{ id: "q1", newCount: 2 }]) } }));
vi.mock("@/lib/notifications", async (load) => ({
  ...(await load<typeof import("@/lib/notifications")>()), notify: vi.fn(async () => {}),
}));

function Observer() {
  useEvidenceNotifications();
  return null;
}

it("gates alerts behind opt-in and only notifies for newly arrived evidence", async () => {
  usePrismStore.setState({ notificationsEnabled: false });
  const qc = new QueryClient();
  render(<QueryClientProvider client={qc}><Observer /></QueryClientProvider>);
  expect(api.savedQuestions).not.toHaveBeenCalled();
  act(() => usePrismStore.setState({ notificationsEnabled: true }));
  await waitFor(() => expect(qc.getQueryData(["saved-questions"])).toEqual([{ id: "q1", newCount: 2 }]));
  expect(notify).not.toHaveBeenCalled();
  act(() => { qc.setQueryData(["saved-questions"], [{ id: "q1", newCount: 3 }]); });
  await waitFor(() => expect(notify).toHaveBeenCalledWith("qa.alertTitle", "qa.alertBody"));
  act(() => { qc.setQueryData(["saved-questions"], [{ id: "q1", newCount: 0 }]); });
  expect(notify).toHaveBeenCalledTimes(1);
});
