import { useEffect, useState } from 'react';

export const themes = ['light', 'dark', 'system'] as const;
type Theme = (typeof themes)[number];

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    const stored = localStorage.getItem('prism.theme');
    return themes.find(t => t === stored) ?? 'system';
  });
  useEffect(() => {
    const system = matchMedia('(prefers-color-scheme: dark)');
    const apply = () => document.documentElement.classList.toggle('dark', theme === 'dark' || (theme === 'system' && system.matches));
    apply();
    localStorage.setItem('prism.theme', theme);
    system.addEventListener('change', apply);
    return () => system.removeEventListener('change', apply);
  }, [theme]);
  return { theme, setTheme };
}
