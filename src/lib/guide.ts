const guideKey = "prism-guide-dismissed";

export function guideDismissed(): boolean {
  try { return localStorage.getItem(guideKey) === "1"; } catch { return false; }
}

export function dismissGuide(): void {
  try { localStorage.setItem(guideKey, "1"); } catch { /* Storage is optional. */ }
}
