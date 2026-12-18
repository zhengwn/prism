import { QuickNote } from "./Notes";
import { ActivityCenter } from "./ActivityCenter";
import { Search, Sun, Moon, Monitor } from "lucide-react";
import { Button } from "@/components/ui/button";
import { usePrismStore } from "@/store";
import { useTheme } from "@/hooks/useTheme";
import { useLanguage } from "@/hooks/useLanguage";
import type { Theme } from "@/lib/theme";

export function TopBar() {
  const setCommandPaletteOpen = usePrismStore((s) => s.setCommandPaletteOpen);
  const { theme, setTheme } = useTheme();
  const { t } = useLanguage();

  const cycleTheme = () => {
    // light -> dark -> system -> light
    const next: Theme = theme === "light" ? "dark" : theme === "dark" ? "system" : "light";
    setTheme(next);
  };

  return (
    <header className="flex h-14 shrink-0 items-center gap-1.5 border-b bg-card/30 px-2 min-[1150px]:gap-3 min-[1150px]:px-4">
      <Button variant="outline" size="sm" className="min-w-0 max-w-xl flex-1 justify-start text-muted-foreground [container-type:inline-size]"
        aria-label={t("search.global")} data-testid="command-palette-trigger"
        onClick={() => setCommandPaletteOpen(true)}>
        <Search aria-hidden className="h-4 w-4 shrink-0" />
        <span className="truncate">{t("search.global")}</span>
        <kbd aria-hidden className="ml-auto rounded border bg-muted px-1.5 font-mono text-xs [@container(max-width:10rem)]:hidden">
          {/Mac/.test(navigator.platform) ? "⌘K" : "Ctrl+K"}
        </kbd>
      </Button>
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
