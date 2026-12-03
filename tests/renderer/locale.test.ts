import { afterEach, describe, expect, it } from 'vitest';
import { localizeDiagnostic, setLocalePreference } from '../../src/renderer/locale';

describe('localizeDiagnostic', () => {
  afterEach(async () => {
    await setLocalePreference('en');
  });

  it('strips Electron IPC error prefixes in both English and Simplified Chinese', async () => {
    const raw =
      "Error invoking remote method 'fermata:get-background-video-info': Error: Path is not authorized (re-import file from disk to grant access)";
    await setLocalePreference('en');
    expect(localizeDiagnostic(raw)).toBe('Path is not authorized (re-import file from disk to grant access)');
    await setLocalePreference('zh-CN');
    expect(localizeDiagnostic(raw)).toBe('未获准访问此路径（请从磁盘重新导入文件以授权）');
  });

  it('unwraps and translates background video open/decode errors without double-wrapping', async () => {
    const openErr =
      'Could not open background video "C:\\clips\\demo.mp4": Error invoking remote method \'fermata:get-background-video-info\': Error: Missing background video: demo.mp4';
    const decodeErr = 'Could not decode background video "C:\\clips\\demo.mp4": Video track has no decodable frames';

    await setLocalePreference('en');
    expect(localizeDiagnostic(openErr, 'Could not open background video')).toBe(
      'Could not open background video "C:\\clips\\demo.mp4": Missing background video: demo.mp4',
    );

    await setLocalePreference('zh-CN');
    expect(localizeDiagnostic(openErr, 'Could not open background video')).toBe(
      '无法打开背景视频“C:\\clips\\demo.mp4”：找不到背景视频：demo.mp4',
    );
    expect(localizeDiagnostic(decodeErr, 'Could not open background video')).toBe(
      '无法解码背景视频“C:\\clips\\demo.mp4”：视频轨道中没有可解码的帧',
    );
  });
});
