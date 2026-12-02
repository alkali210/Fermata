import { describe, expect, it } from 'vitest';
import { resolveAppLocale, translate } from '../../src/shared/locale';

describe('app locale', () => {
  it.each(['zh', 'zh-CN', 'zh-Hans-SG', 'zh-Hant-TW', 'zh-HK', 'ZH_MO', 'yue-Hant-HK'])('uses Simplified Chinese for %s', (locale) => {
    expect(resolveAppLocale(locale)).toBe('zh-CN');
  });

  it.each(['en-US', 'fr-CA', 'ja-JP', 'zhoops'])('uses English for %s', (locale) => {
    expect(resolveAppLocale(locale)).toBe('en');
  });

  it('uses the system fallback only when the preferred language is unavailable', () => {
    expect(resolveAppLocale('en-US', 'zh-CN')).toBe('en');
    expect(resolveAppLocale(undefined, 'zh-Hant')).toBe('zh-CN');
    expect(resolveAppLocale()).toBe('en');
  });

  it('translates surrounding dialog copy without replacing tokens in an asset name', () => {
    const message = 'Project "{name}" references files outside its folder.';
    const name = 'My {name} $&.fermata.json';
    expect(translate('en', message, { name })).toBe(`Project "${name}" references files outside its folder.`);
    expect(translate('zh-CN', message, { name })).toBe(`项目“${name}”引用了项目文件夹之外的文件。`);
  });
});
