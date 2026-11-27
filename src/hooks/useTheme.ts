import { useEffect, useSyncExternalStore } from "react";
import { applyTheme, getStoredTheme, getSystemTheme, resolveTheme, setStoredTheme, type Theme } from "@/lib/theme";

let theme = getStoredTheme() ?? "system";
const themeListeners = new Set<() => void>();

function subscribeTheme(listener: () => void) {
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
}

function getTheme() {
  return theme;
}

function setTheme(next: Theme) {
  theme = next;
  setStoredTheme(next);
  applyTheme(resolveTheme(next));
  themeListeners.forEach((listener) => listener());
}

function subscribeSystemTheme(listener: () => void) {
  const query = window.matchMedia?.("(prefers-color-scheme: dark)");
  if (!query) return () => {};
  if (query.addEventListener) {
    query.addEventListener("change", listener);
    return () => query.removeEventListener("change", listener);
  }
  query.addListener(listener);
  return () => query.removeListener(listener);
}

export function useTheme() {
  const theme = useSyncExternalStore(subscribeTheme, getTheme);
  const systemTheme = useSyncExternalStore(subscribeSystemTheme, getSystemTheme);
  const resolvedTheme = theme === "system" ? systemTheme : theme;

  useEffect(() => {
    applyTheme(resolvedTheme);
  }, [resolvedTheme]);

  return { theme, setTheme, resolvedTheme };
}
