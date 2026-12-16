import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useLanguage } from "@/hooks/useLanguage";
import { api, PrismAPIError } from "@/lib/api";
import type { AgentMode } from "@/types";

export function AgentConnections({ config }: { config?: string | null }) {
  const { t } = useLanguage();
  const client = useQueryClient();
  const access = useQuery({ queryKey: ["agents"], queryFn: api.agentAccess });
  const [name, setName] = useState("");
  const [project, setProject] = useState("");
  const [newProject, setNewProject] = useState("");
  const [canSuggest, setSuggest] = useState(false);
  const [mode, setMode] = useState<AgentMode>("read");
  const [issued, setIssued] = useState<{ id: string; config: string }>();
  const update = useMutation({
    mutationFn: async (id?: string) => {
      if (id) {
        await api.revokeAgent(id);
        if (issued?.id === id) setIssued(undefined);
        return;
      }
      const server = config ? JSON.parse(config).mcpServers.prism : await api.devProjectServer();
      const { grant, token } = await api.issueAgent({
        name: name.trim(), mode, canSuggest, ...(project ? { projectId: project } : { newProject: newProject.trim() }),
      });
      // The credential stays out of the query cache, persisted state and command line.
      const scoped = { ...server, args: [...server.args, "--project"], env: { PRISM_AGENT_TOKEN: token } };
      setIssued({ id: grant.id, config: JSON.stringify({ mcpServers: { ["prism-" + grant.id]: scoped } }, null, 2) });
      setName("");
      setProject("");
      setNewProject("");
      setMode("read");
      setSuggest(false);
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ["agents"] }),
  });
  return (
    <section className="space-y-3">
      <h3 className="font-medium">{t("agents.connections")}</h3>
      <p className="text-xs text-muted-foreground">{t("agents.scope")}</p>
      {access.isError && <Button variant="outline" onClick={() => void access.refetch()}>{t("knowledge.retry")}</Button>}
      {access.data?.grants.map(grant => (
        <div key={grant.id} className="flex items-center justify-between gap-3 rounded-md border p-3">
          <div className="min-w-0 break-words">
            <p>{grant.name} · {access.data.projects.find(p => p.id === grant.projectId)?.name}</p>
            <p className="text-xs text-muted-foreground">{t(`agents.${grant.mode}`)} · {grant.id.slice(0, 8)}{grant.canSuggest && ` · ${t("agents.suggest")}`}</p>
          </div>
          <Button variant="outline" size="sm" disabled={update.isPending}
            onClick={() => update.mutate(grant.id)}>{t("agents.revoke")}</Button>
        </div>
      ))}
      {issued ? <div className="space-y-2">
        <p className="font-medium">{t("agents.once")}</p>
        <pre className="select-text overflow-auto rounded-md bg-muted p-3 text-xs">{issued.config}</pre>
        <Button variant="outline" size="sm" onClick={() => setIssued(undefined)}>{t("agents.hide")}</Button>
      </div> : <fieldset className="space-y-3" disabled={!access.data || update.isPending || config === undefined}>
        <label className="block">{t("agents.name")}
          <Input maxLength={100} value={name} onChange={e => setName(e.target.value)} />
        </label>
        <label className="block">{t("agents.project")}
          <select className="block w-full rounded-md border bg-background p-2" value={project} onChange={e => setProject(e.target.value)}>
            <option value="">{t("agents.newProject")}</option>
            {access.data?.projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        {!project && <Input aria-label={t("agents.newProject")} maxLength={100} placeholder={t("agents.newProject")}
          value={newProject} onChange={e => setNewProject(e.target.value)} />}
        <label className="block">{t("agents.mode")}
          <select className="block w-full rounded-md border bg-background p-2" value={mode} onChange={e => { setMode(e.target.value as AgentMode); setSuggest(false); }}>
            {(["read","pending","direct"] as const).map(m => <option key={m} value={m}>{t(`agents.${m}`)}</option>)}
          </select>
        </label>
        {mode !== "read" && <label className="flex items-center gap-2">
          <input type="checkbox" checked={canSuggest} onChange={e => setSuggest(e.target.checked)} />
          {t("agents.suggest")}
        </label>}
        <Button size="sm" disabled={!name.trim() || !(project || newProject.trim())}
          onClick={() => update.mutate(undefined)}>{t("agents.issue")}</Button>
      </fieldset>}
      {update.isError && <p role="alert" className="text-destructive">{t(update.error instanceof PrismAPIError && update.error.status === 409 ? "agents.duplicate" : "agents.error")}</p>}
    </section>
  );
}
