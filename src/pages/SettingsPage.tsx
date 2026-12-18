import { useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { PrivacyCard } from "./settings/PrivacyCard";
import { BackupCard } from "./settings/BackupCard";
import { useLanguage } from "@/hooks/useLanguage";
import { type Language } from "@/lib/language";
import { AppearanceCard } from "./settings/AppearanceCard";
import { LanguageCard } from "./settings/LanguageCard";
import { NotificationsCard } from "./settings/NotificationsCard";
import { AiSection } from "./settings/AiSection";
import { SidecarStatusCard } from "./settings/SidecarStatusCard";
import { IntegrationsCard } from "./settings/IntegrationsCard";
import { DevToolsCard } from "./settings/DevToolsCard";

const sections = ["general", "privacy", "model", "backup", "connections", "service"] as const;
type Section = (typeof sections)[number];

export function SettingsPage() {
  const { t } = useLanguage();
  const { hash, key } = useLocation();
  const panel = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<Section>("general");

  // Keep every card mounted so switching sections preserves drafts and backup previews.
  useLayoutEffect(() => {
    const id = sections.find(name => hash === "#" + name);
    if (!id) {
      if (panel.current) panel.current.scrollTop = 0;
      setActive("general");
      return;
    }
    const target = document.getElementById(id);
    target?.scrollIntoView({ block: "start" });
    target?.focus({ preventScroll: true });
    setActive(id);
  }, [hash, key]);

  function trackSection() {
    const root = panel.current;
    if (!root) return;
    const top = root.getBoundingClientRect().top;
    let current: Section = "general";
    for (const id of sections) {
      const section = document.getElementById(id);
      if (section && section.getBoundingClientRect().top <= top + 20) current = id;
    }
    setActive(current);
  }

  const groups = {
    general: <><AppearanceCard /><LanguageCard /><NotificationsCard /></>,
    privacy: <PrivacyCard />,
    model: <AiSection />,
    backup: <BackupCard />,
    connections: <IntegrationsCard />,
    service: <><SidecarStatusCard /><DevToolsCard /></>,
  };
  return (
    <div className="flex h-full min-w-0 flex-col">
      <div className="shrink-0 border-b bg-background px-4">
        <div className="mx-auto max-w-3xl py-3">
          <div className="flex flex-wrap items-baseline gap-x-3">
            <h2 className="text-lg font-semibold">{t("settings.title")}</h2>
            <p className="text-xs text-muted-foreground">{t("settings.description")}</p>
          </div>
          <nav className="mt-2 flex flex-wrap gap-1" aria-label={t("settings.sections.title")}>
            {sections.map(id => (
              <Link key={id} to={`/settings#${id}`} replace
                aria-current={active === id ? "location" : undefined}
                className="rounded-md px-2.5 py-1.5 text-sm font-medium text-muted-foreground hover:bg-accent hover:text-accent-foreground aria-[current=location]:bg-secondary aria-[current=location]:text-secondary-foreground">
                {t(`settings.sections.${id}`)}
              </Link>
            ))}
          </nav>
        </div>
      </div>
      <div ref={panel} onScroll={trackSection} className="min-h-0 flex-1 overflow-y-auto px-4">
        {sections.map(id => (
          <section key={id} id={id} tabIndex={-1} aria-label={t(`settings.sections.${id}`)}
            className="mx-auto max-w-3xl space-y-4 pt-4 outline-none last:min-h-full last:pb-5">
            {groups[id]}
          </section>
        ))}
      </div>
    </div>
  );
}

// `Language` type is re-exported for any sibling file that wants to constrain
// the value, e.g. an MCP tool that accepts a language code.
export type { Language };
