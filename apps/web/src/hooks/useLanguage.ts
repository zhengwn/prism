import { useTranslation } from 'react-i18next';
import { languages } from '@/i18n';

export function useLanguage() {
  const { t, i18n } = useTranslation();
  function changeLanguage(value: string) {
    if (!Object.hasOwn(languages, value)) return;
    localStorage.setItem('prism.language', value);
    void i18n.changeLanguage(value);
  }
  return { t, language: i18n.language, changeLanguage };
}
