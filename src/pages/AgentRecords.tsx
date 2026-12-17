import { useEffect, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AgentRevisions } from "./AgentRevisions";
import { Button } from "@/components/ui/button";
import { useLanguage } from "@/hooks/useLanguage";
import { api } from "@/lib/api";
import { usePrismStore } from "@/store";
import type { AgentAction, AgentState } from "@/types";

const fields = ["attempts", "method", "result", "verification", "limitations"] as const;

export function AgentRecords() {
  const { t } = useLanguage();
  const client = useQueryClient();
  const search = usePrismStore(s => s.knowledgeQuery);
  const [q, setQuery] = useState(search.trim());
  const [state, setState] = useState<AgentState>("accepted");
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [search]);
  const access = useQuery({ queryKey: ["agents"], queryFn: api.agentAccess, retry: false });
  const list = useInfiniteQuery({
    queryKey: ["agent-records", state, q],
    queryFn: ({ pageParam }) => api.agentRecords(state, q, pageParam),
    initialPageParam: 0, retry: false,
    getNextPageParam: (rows, _, offset) => rows.length === 30 ? offset + 30 : undefined,
  });
  const review = useMutation({
    mutationFn: ({ id, action, revision }: { id: string; action: AgentAction; revision: number }) => api.reviewAgent(id, action, revision),
    onSettled: () => client.invalidateQueries({ queryKey: ["agent-records"] }),
  });
  const rows = list.data?.pages.flat() ?? [];
  return (
    <section className="h-full space-y-4 overflow-y-auto p-5 text-sm">
      <div className="flex flex-wrap gap-2">
        {(["accepted", "pending", "rejected"] as const).map(value => (
          <Button key={value} size="sm" variant={state === value ? "secondary" : "ghost"}
            aria-pressed={state === value} onClick={() => setState(value)}>{t(`agents.${value}Tab`)}</Button>
        ))}
        <Button className="ml-auto" size="sm" variant="outline" disabled={list.isFetching}
          onClick={() => { void access.refetch(); void list.refetch(); }}>{t("agents.refresh")}</Button>
      </div>
      <p className="text-muted-foreground">{t("agents.reviewHint")}</p>
      {(list.isError || access.isError || review.isError) && <p role="alert" className="text-destructive">{t("agents.error")}</p>}
      {list.isPending && <p role="status">{t("units.loading")}</p>}
      {list.isSuccess && !rows.length && <p>{t("agents.empty")}</p>}
      {rows.map(row => (
        <article key={row.id} className="select-text space-y-3 break-words rounded-xl border bg-card p-4">
          <div className="text-xs text-muted-foreground">
            {access.data?.projects.find(p => p.id === row.projectId)?.name ?? row.projectId} · {row.author} ({row.agentId.slice(0,8)}) · {new Date(row.createdAt).toLocaleString()} · {t(`agents.${row.mode}`)}
          </div>
          <h3 className="font-semibold">{row.content.task} · v{row.revision}</h3>
          {row.editedAt && <p className="text-xs text-muted-foreground">
            {t(row.proposalId ? "agents.fromSuggestion" : "agents.userEdit")} · {new Date(row.editedAt).toLocaleString()}
          </p>}
          <p className="whitespace-pre-wrap">{row.content.body}</p>
          {fields.map(key => row.content[key] && <div key={key}>
            <h4 className="font-medium">{t(`agents.${key}`)}</h4>
            <p className="whitespace-pre-wrap">{row.content[key]}</p>
          </div>)}
          <div className="flex flex-wrap items-center gap-2">
            {row.reviewedAt && <span className="text-xs">{t("agents.reviewed")} · {new Date(row.reviewedAt).toLocaleString()}</span>}
            {row.confirmedAt && <span className="text-xs">{t("agents.confirmed")} · {new Date(row.confirmedAt).toLocaleString()}</span>}
            {row.state === "accepted" && !row.confirmedAt && <span className="text-xs">{t("agents.unverified")}</span>}
            {(["accept", "reject", "confirm"] as const).map(action =>
              (action === "confirm" ? row.state === "accepted" && !row.confirmedAt : row.state === "pending") &&
              <Button key={action} size="sm" variant={action === "reject" ? "outline" : "secondary"} disabled={review.isPending}
                onClick={() => review.mutate({ id: row.id, action, revision: row.revision })}>{t(`agents.${action}`)}</Button>)}
          </div>
          {row.state === "accepted" && <AgentRevisions record={row} />}
        </article>
      ))}
      {list.hasNextPage && <Button disabled={list.isFetching} onClick={() => void list.fetchNextPage()}>{t("inbox.loadMore")}</Button>}
    </section>
  );
}
