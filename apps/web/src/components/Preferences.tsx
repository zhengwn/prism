import { Globe2, Monitor, Moon, Sun } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { themes, useTheme } from '@/hooks/useTheme';
import { languages } from '@/i18n';

const appearances = { light: Sun, dark: Moon, system: Monitor };

export function Preferences() {
  const { t, language, changeLanguage } = useLanguage();
  const { theme, setTheme } = useTheme();
  return (
    <div className="flex items-center gap-4 text-muted">
      <label className="flex items-center gap-1 text-xs">
        <Globe2 size={15} />
        <select aria-label={t('language')} className="bg-transparent py-2 text-ink"
          value={language} onChange={e => changeLanguage(e.target.value)}>
          {Object.entries(languages).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>
      <div className="flex gap-0.5 rounded-lg bg-sidebar p-1" role="group" aria-label={t('appearance')}>
        {themes.map(option => {
          const Icon = appearances[option];
          return (
            <button key={option} type="button" aria-label={t(option)} title={t(option)}
              aria-pressed={theme === option} onClick={() => setTheme(option)}
              className="rounded-md p-2 hover:text-accent aria-pressed:bg-selected aria-pressed:text-accent">
              <Icon size={15} />
            </button>
          );
        })}
      </div>
    </div>
  );
}
