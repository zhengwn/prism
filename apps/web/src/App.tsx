import { useEffect, useState } from 'react';
import {
  ArrowUpRight, BookOpen, ChevronRight, FileText, Globe2, Library,
  Monitor, Moon, Network, RefreshCw, Sun,
} from 'lucide-react';
import type { Health } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { themes, useTheme } from '@/hooks/useTheme';
import { languages } from '@/i18n';
import { getHealth } from '@/lib/api';

const chapters = [
  { id: 'welcome', icon: BookOpen },
  { id: 'library', icon: Library },
  { id: 'handoff', icon: Network },
] as const;
const appearances = { light: Sun, dark: Moon, system: Monitor };

function currentChapter() {
  return chapters.find(c => c.id === location.hash.slice(1)) ?? chapters[0];
}

function ServiceStatus() {
  const { t } = useLanguage();
  const [attempt, setAttempt] = useState(0);
  const [health, setHealth] = useState<Health | 'offline' | 'checking'>('checking');
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
    setHealth('checking');
    void getHealth(signal).then(
      result => { if (!controller.signal.aborted) setHealth(result); },
      () => { if (!controller.signal.aborted) setHealth('offline'); },
    );
    return () => controller.abort();
  }, [attempt]);
  const state = typeof health === 'string' ? health : health.status;
  return (
    <div className="flex items-center gap-2 text-xs text-muted">
      <span className={`h-2 w-2 rounded-full ${state === 'ok' ? 'bg-ready' : state === 'checking' ? 'bg-muted' : 'bg-warning'}`} />
      <span role="status">{t('health.' + state)}{typeof health !== 'string' && ' · ' + health.version}</span>
      <button type="button" aria-label={t('health.retry')} onClick={() => setAttempt(n => n + 1)}
        className="rounded-md p-2 hover:bg-selected hover:text-accent" disabled={state === 'checking'}>
        <RefreshCw size={14} />
      </button>
    </div>
  );
}

function Preferences() {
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

export function App() {
  const { t, language } = useLanguage();
  const [chapter, setChapter] = useState(currentChapter);
  const title = t(chapter.id + '.title');
  useEffect(() => {
    const switchPage = () => {
      setChapter(currentChapter());
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', switchPage);
    return () => window.removeEventListener('hashchange', switchPage);
  }, []);
  useEffect(() => {
    document.documentElement.lang = language === 'zh' ? 'zh-CN' : 'en';
    document.title = title + ' · Prism';
  }, [title, language]);

  return (
    <div className="min-h-screen md:grid md:grid-cols-[15rem_minmax(0,1fr)]">
      <aside className="flex flex-col gap-5 border-line bg-sidebar p-4 md:gap-9 md:border-r">
        <div className="flex items-center gap-2.5 px-2 pt-2 text-xl font-bold tracking-tight text-ink">
          <img src="/favicon.svg" alt="" width={28} height={28} />Prism
        </div>
        <nav aria-label={t('nav')} className="flex flex-wrap gap-1 md:flex-col">
          <div className="mb-1 hidden px-3 text-xs text-muted md:block">{t('nav')}</div>
          {chapters.map(({ id, icon: Icon }) => (
            <a key={id} href={'#' + id} aria-current={chapter.id === id ? 'page' : undefined}
              className="flex items-center gap-2.5 rounded-lg px-3 py-2 text-sm hover:bg-selected aria-[current=page]:bg-selected aria-[current=page]:font-medium aria-[current=page]:text-accent">
              <Icon size={16} />{t(id + '.title')}
            </a>
          ))}
        </nav>
        <div className="mt-auto border-t border-line px-2 pt-3"><ServiceStatus /></div>
      </aside>
      <main>
        <div className="flex min-h-16 flex-wrap items-center justify-between gap-2 border-b border-line px-5 py-2 md:px-8">
          <div className="hidden items-center gap-2 text-sm text-muted lg:flex">
            <FileText size={15} />{t('nav')}<ChevronRight size={14} /><span className="text-body">{title}</span>
          </div>
          <Preferences />
        </div>
        <article className="mx-auto max-w-3xl px-6 py-10 md:px-10 md:py-16">
          <h1 className="text-3xl font-bold tracking-tight text-ink md:text-4xl">{title}</h1>
          <p className="mt-5 text-base leading-8">{t(chapter.id + '.intro')}</p>
          <h2 className="mb-3 mt-9 text-xl font-semibold text-ink">{t(chapter.id + '.section')}</h2>
          <p className="leading-8">{t(chapter.id + '.body')}</p>
          <blockquote className="mt-5 rounded-r-lg border-l-[3px] border-accent bg-sidebar px-5 py-4 text-[15px] leading-7">
            {t(chapter.id + '.example')}
          </blockquote>
          <h2 className="mb-2 mt-9 text-base font-semibold text-ink">{t(chapter.id + '.more')}</h2>
          {chapters.filter(item => item !== chapter).map(({ id, icon: Icon }) => (
            <a key={id} href={'#' + id} className="flex items-center gap-3 border-b border-line py-3 text-sm text-accent hover:underline">
              <Icon size={16} />{t(id + '.title')}<ArrowUpRight size={15} className="ml-auto" />
            </a>
          ))}
          <p className="mt-6 text-sm leading-6 text-muted">{t(chapter.id + '.note')}</p>
        </article>
      </main>
    </div>
  );
}
