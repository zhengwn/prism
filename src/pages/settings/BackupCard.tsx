import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useLanguage } from "@/hooks/useLanguage";
import { api, PrismAPIError } from "@/lib/api";
import { usePrismStore } from "@/store";

export function BackupCard() {
  const { t } = useLanguage();
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const checksum = useRef("");
  const [file, setFile] = useState<File | null>(null);
  const action = useMutation({
    mutationFn: async (mode: "save" | "preview" | "restore") => {
      if (mode === "save") return api.createBackup();
      if (!file || (mode === "restore" && !checksum.current)) throw new Error();
      return api.restoreBackup(file, mode === "restore" ? checksum.current : undefined);
    },
    onSuccess: (info, mode) => {
      if (mode === "preview") checksum.current = info.checksum;
      if (mode !== "restore") return;
      usePrismStore.getState().setSelectedSource(null);
      usePrismStore.getState().focusProblem("");
      usePrismStore.getState().setTagFilter(null);
      void qc.invalidateQueries();
      setFile(null);
      if (input.current) input.current.value = "";
    },
  });
  const result = action.data;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("backup.title")}</CardTitle>
        <CardDescription>{t("backup.description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <Button size="sm" onClick={() => action.mutate("save")} disabled={action.isPending}>{t("backup.create")}</Button>
        <label className="block space-y-2">
          <span>{t("backup.select")}</span>
          <Input ref={input} type="file" accept=".json,application/json" disabled={action.isPending}
            onChange={(e) => { action.reset(); setFile(e.target.files?.[0] ?? null); }} />
        </label>
        {file && !(action.variables === "preview" && result) && (
          <Button size="sm" variant="outline" disabled={action.isPending}
            onClick={() => action.mutate("preview")}>{t("backup.verify")}</Button>
        )}
        {action.isPending && <p role="status">{t("backup.busy")}</p>}
        {action.isError && <p role="alert" className="text-destructive">
          {t(action.error instanceof PrismAPIError && action.error.status === 409 ? "backup.active" : "backup.error")}
        </p>}
        {result && (
          <div className="space-y-2 rounded-md border border-border p-3">
            <p role="status">{t("backup.counts", { ...result })}</p>
            <p>{t("agents.backup", { n: result.agentRecords ?? 0 })}</p>
            <p>{t("notes.backup", { n: result.notes ?? 0 })}</p>
            <p>{t("units.backup", { n: result.units ?? 0 })}</p>
            {action.variables === "preview" ? (
              <>
                <p className="text-destructive">{t("backup.warning")}</p>
                <Button size="sm" variant="destructive" onClick={() => action.mutate("restore")}>
                  {t("backup.restore")}
                </Button>
              </>
            ) : (
              <p className="select-text break-all">{t(action.variables === "save" ? "backup.saved" : "backup.restored", { path: result.path })}</p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
