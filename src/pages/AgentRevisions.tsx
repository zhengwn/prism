import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { useLanguage } from "@/hooks/useLanguage";
import { api, PrismAPIError } from "@/lib/api";
import type { AgentChanges, AgentRecord } from "@/types";

const keys = ["body", "attempts", "method", "result", "verification", "limitations"] as const;

type Edit = { original: AgentRecord; changes: AgentChanges };
type Operation = Edit | { id: string; action: "accept" | "reject" };

export function AgentRevisions({ record }: { record: AgentRecord }) {
  const { t } = useLanguage();
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Edit>();
  const detail = useQuery({
    queryKey: ["agent-records", "history", record.id],
    queryFn: () => api.agentHistory(record.id),
    enabled: open,
  });
  const save = useMutation({
    mutationFn: async (op: Operation) => {
      if ("action" in op) await api.decideProposal(op.id, op.action);
      else await api.editAgent(record.id, op.original.revision, op.changes);
    },
    onSuccess: () => setDraft(undefined),
    onSettled: () => client.invalidateQueries({ queryKey: ["agent-records"] }),
  });
  const history = detail.data?.history ?? [];
  const current = history[0] ?? record;
  const stale = draft && current.revision !== draft.original.revision;
  const error = save.error instanceof PrismAPIError && save.error.status === 409 ? "agents.conflict" : "agents.invalid";
  return (
    <div className="space-y-3 border-t pt-3">
      <Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t("agents.versions")}{!!record.pendingProposals && ` · ${t("agents.waiting", { n: record.pendingProposals })}`}
      </Button>
      {open && <>
        {detail.isPending && <p role="status">{t("units.loading")}</p>}
        {detail.isError && <Button variant="outline" onClick={() => void detail.refetch()}>{t("knowledge.retry")}</Button>}
        {save.isError && <p role="alert" className="text-destructive">{t(error)}</p>}
        {detail.data && <>
          <p className="text-xs text-muted-foreground">{t("agents.editHint")} · {record.id}</p>
          {draft ? <fieldset className="space-y-3" disabled={save.isPending}>
            {keys.map(key => draft.original.content[key] !== undefined &&
              <label key={key} className="block">{t(`agents.${key}`)}
                <textarea rows={key === "body" ? 5 : 2} maxLength={10000}
                  className="block w-full rounded-md border bg-background p-2"
                  value={draft.changes[key] ?? draft.original.content[key]}
                  onChange={e => {
                    const changes = { ...draft.changes, [key]: e.target.value };
                    if (changes[key] === draft.original.content[key]) delete changes[key];
                    setDraft({ ...draft, changes });
                  }} />
                {stale && <span className="whitespace-pre-wrap text-muted-foreground">v{current.revision} · {current.content[key]}</span>}
              </label>)}
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={() => { setDraft(undefined); save.reset(); }}>{t("agents.cancel")}</Button>
              <Button size="sm" disabled={stale || !Object.keys(draft.changes).length}
                onClick={() => save.mutate(draft)}>{t("agents.revise")}</Button>
            </div>
          </fieldset> : <Button size="sm" disabled={save.isPending || current.revision !== record.revision}
            onClick={() => { save.reset(); setDraft({ original: current, changes: {} }); }}>{t("agents.edit")}</Button>}
          {detail.data.proposals.map(p => {
            const base = history.find(r => r.revision === p.revision);
            return <section key={p.id} className="space-y-2 rounded-md border p-3">
              <h4 className="font-medium">{t("agents.proposal")} · {p.author} ({p.agentId.slice(0,8)}) · v{p.revision}</h4>
              <p className="text-xs text-muted-foreground">{new Date(p.createdAt).toLocaleString()} · {t(`agents.${p.state}Tab`)}</p>
              {keys.map(key => p.changes[key] !== undefined && <div key={key}>
                <b>{t(`agents.${key}`)}</b>
                <p className="whitespace-pre-wrap text-muted-foreground">{t("agents.before")} · {base?.content[key]}</p>
                <p className="whitespace-pre-wrap">{t("agents.after")} · {p.changes[key] || t("agents.clear")}</p>
              </div>)}
              {p.state === "pending" && <div className="flex flex-wrap items-center gap-2">
                {p.revision !== current.revision ? <span>{t("agents.outdated")}</span> :
                  <Button size="sm" disabled={save.isPending || !!draft} onClick={() => save.mutate({ id: p.id, action: "accept" })}>{t("agents.apply")}</Button>}
                <Button size="sm" variant="outline" disabled={save.isPending || !!draft}
                  onClick={() => save.mutate({ id: p.id, action: "reject" })}>{t("agents.reject")}</Button>
              </div>}
            </section>;
          })}
          {history.slice(1).map(item => (
            <details key={item.revision} className="space-y-2 rounded-md border p-3">
              <summary className="cursor-pointer">v{item.revision} · {new Date(item.editedAt ?? item.createdAt).toLocaleString()} · {t(item.confirmedAt ? "agents.confirmed" : "agents.unverified")}</summary>
              {keys.map(key => item.content[key] && <p key={key} className="whitespace-pre-wrap"><b>{t(`agents.${key}`)}</b>{"\n"}{item.content[key]}</p>)}
            </details>
          ))}
        </>}
      </>}
    </div>
  );
}
