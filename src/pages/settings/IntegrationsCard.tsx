import { AgentConnections } from "./AgentConnections";
import { useQuery } from "@tanstack/react-query";
import { Plug } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { useLanguage } from "@/hooks/useLanguage";
import { api, isTauri } from "@/lib/api";

export function IntegrationsCard() {
  const { t } = useLanguage();
  const config = useQuery({
    queryKey: ["mcp-config"],
    queryFn: () => api.mcpConfig(),
    enabled: isTauri(),
    staleTime: Infinity,
  });
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-2">
          <Plug className="h-4 w-4" />
          <CardTitle className="text-base">{t("settings.integrationsTitle")}</CardTitle>
        </div>
        <CardDescription>{t("settings.integrationsDescription")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="font-medium">{t("settings.integrationMcp")}</p>
        <p className="text-xs text-muted-foreground">
          {t(config.data ? "settings.integrationMcpDescription" : "settings.mcpDev")}
        </p>
        {config.data && (
          <pre className="select-text overflow-x-auto rounded-md bg-muted p-3 text-xs" data-testid="mcp-config">
            {config.data}
          </pre>
        )}
        {isTauri() && <>
          <Separator />
          <AgentConnections config={config.data} />
        </>}
        <Separator />
        <div>
          <p className="font-medium">{t("settings.integrationSkill")}</p>
          <p className="text-xs text-muted-foreground">{t("settings.integrationSkillDescription")}</p>
        </div>
      </CardContent>
    </Card>
  );
}
