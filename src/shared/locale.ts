import { inspectorMessages } from './locale-inspector';
import { studioMessages } from './locale-studio';

export type AppLocale = 'en' | 'zh-CN';
export type LocalePreference = 'system' | AppLocale;
export interface LocaleSettings {
  preference: LocalePreference;
  locale: AppLocale;
}
export type MessageValues = Readonly<Record<string, string | number>>;

const chineseLanguage = /^(?:zh|chi|zho|cdo|cjy|cmn|cpx|czh|czo|gan|hak|hsn|lzh|mnp|nan|wuu|yue)(?:[-_]|$)/i;
const messages: Readonly<Record<string, string>> = { ...inspectorMessages, ...studioMessages };

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === 'system' || value === 'en' || value === 'zh-CN';
}

export function resolveAppLocale(preferredLanguage?: string, fallbackLanguage?: string): AppLocale {
  const language = preferredLanguage?.trim() || fallbackLanguage?.trim();
  return language && chineseLanguage.test(language) ? 'zh-CN' : 'en';
}

export function translate(locale: AppLocale, message: string, values?: MessageValues): string {
  const template = locale === 'zh-CN' && Object.hasOwn(messages, message) ? messages[message]! : message;
  return values
    ? template.replace(/\{(\w+)\}/g, (token, name: string) =>
        Object.hasOwn(values, name) ? String(values[name]) : token,
      )
    : template;
}
