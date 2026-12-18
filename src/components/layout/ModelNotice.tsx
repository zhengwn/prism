import { Link } from "react-router-dom";
import { useLanguage } from "@/hooks/useLanguage";
import type { useModelAccess } from "@/hooks/useModelAccess";

type Reason = ReturnType<typeof useModelAccess>["distillation"];

export function ModelNotice({ reason }: { reason: Reason }) {
  const { t } = useLanguage();
  if (!reason || reason === "checking") return null;
  const target = reason === "private" ? "privacy" : reason === "service" ? "service"
    : reason === "missing" || reason === "invalid" || reason === "limit" ? "model" : null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-relaxed text-muted-foreground">
      <span>{t(`access.${reason}`)}</span>
      {target && <Link className="font-medium text-primary underline underline-offset-2"
        to={`/settings#${target}`}>{t(`access.${target}Settings`)}</Link>}
    </div>
  );
}
