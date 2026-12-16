import { QuickNote } from "./Notes";
import { ActivityCenter } from "./ActivityCenter";
import { Search, Command, Sun, Moon, Monitor } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { usePrismStore } from "@/store";
import { useTheme } from "@/hooks/useTheme";
import { useLanguage } from "@/hooks/useLanguage";
import type { Theme } from "@/lib/theme";

export function TopBar({ knowledge = false }: { knowledge?: boolean }) {
  const searchQuery = usePrismStore((s) => knowledge ? s.knowledgeQuery : s.searchQuery);
  const setSearchQuery = usePrismStore((s) => knowledge ? s.setKnowledgeQuery : s.setSearchQuery);
  const setCommandPaletteOpen = usePrismStore((s) => s.setCommandPaletteOpen);
  const { theme, setTheme } = useTheme();
  const { t } = useLanguage();

  const cycleTheme = () => {
    // light -> dark -> system -> light
    const next: Theme = theme === "light" ? "dark" : theme === "dark" ? "system" : "light";
    setTheme(next);
  };

  return (
    <header className="flex h-14 shrink-0 items-center gap-3 border-b bg-card/30 px-4">
      {/* Search */}
      <div className="relative flex-1 max-w-xl">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={t("search.placeholder")}
          className="h-8 pl-8 pr-16 text-sm"
        />
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          title={t("commandPalette.placeholder")}
          aria-label={t("commandPalette.placeholder")}
          data-testid="command-palette-trigger"
          className="absolute right-2 top-1/2 hidden h-5 -translate-y-1/2 select-none items-center gap-1 rounded border bg-muted px-1.5 font-mono text-[10px] font-medium opacity-100 transition-colors hover:bg-accent sm:flex"
        >
          <Command className="h-2.5 w-2.5" />K
        </button>
      </div>

      <div className="ml-auto" />

      <QuickNote />
      <ActivityCenter />
      <ThemeToggle theme={theme} onCycle={cycleTheme} />
    </header>
  );
}

function ThemeToggle({
  theme,
  onCycle,
}: {
  theme: Theme;
  onCycle: () => void;
}) {
  const { t } = useLanguage();
  const Icon = theme === "light" ? Sun : theme === "dark" ? Moon : Monitor;
  const label =
    theme === "light"
      ? t("theme.cycleLight")
      : theme === "dark"
      ? t("theme.cycleDark")
      : t("theme.cycleSystem");
  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={onCycle}
      title={label}
      aria-label={label}
      className="h-8 w-8"
    >
      <Icon className="h-3.5 w-3.5" />
    </Button>
  );
}
