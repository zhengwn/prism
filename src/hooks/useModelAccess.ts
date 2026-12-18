import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";

// A disconnected network does not prevent access to the loopback Sidecar.
// Sidebar and ActivityCenter already refresh the shared health and processing queries.
export function useModelAccess() {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const connected = () => setOnline(true);
    const disconnected = () => setOnline(false);
    window.addEventListener("online", connected);
    window.addEventListener("offline", disconnected);
    return () => {
      window.removeEventListener("online", connected);
      window.removeEventListener("offline", disconnected);
    };
  }, []);
  const health = useQuery({ queryKey: ["health"], queryFn: api.health });
  const processing = useQuery({ queryKey: ["processing"], queryFn: api.processing });
  const privacy = useQuery({
    queryKey: ["privacy"], queryFn: api.privacy,
    refetchInterval: query => query.state.status === "error" ? 5000 : false,
  });
  const status = processing.data;
  const choices = privacy.data;
  const pending = health.isPending || processing.isPending || privacy.isPending;
  const disconnected = health.isError || health.data?.ok === false;
  const blocked = disconnected ? "service" : !online ? "offline"
    : pending ? "checking"
    : processing.isError || privacy.isError || !status || !choices ? "unknown"
    : status.dailyLimit > 0 && status.used >= status.dailyLimit ? "limit" : null;
  const model = blocked ?? (status?.keyInvalid ? "invalid"
    : !status?.configured || !health.data?.distillerConfigured ? "missing" : null);
  const distillation = blocked ?? (choices?.distillation ? model : "private");
  const answers = blocked ?? (choices?.answers ? model : "private");
  const vectors = blocked ?? (choices?.vectors ? null : "private");

  function summaryLabel(sourceId: string, skipped?: boolean) {
    if (skipped) return "quality.raw";
    if (distillation || status?.pausedSources.includes(sourceId)) return "access.original";
    return "inbox.pendingDistill";
  }
  return { disconnected, distillation, answers, vectors, summaryLabel };
}
