import type { TrackInfo } from '@core/model/timeline';
import { resolveAppLocale, translate, type AppLocale, type LocalePreference, type MessageValues } from '../shared/locale';

let locale: AppLocale = 'en';

function browserLocale(): AppLocale {
  return resolveAppLocale(navigator.languages?.[0], navigator.language);
}

function applyLocale(nextLocale: AppLocale): void {
  locale = nextLocale;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
}

export async function initializeLocale(): Promise<LocalePreference> {
  const settings = typeof window !== 'undefined'
    ? await window.fermata?.getLocaleSettings?.().catch(() => undefined)
    : undefined;
  applyLocale(settings?.locale ?? browserLocale());
  return settings?.preference ?? 'system';
}

export async function setLocalePreference(preference: LocalePreference): Promise<void> {
  const effective = typeof window !== 'undefined' && window.fermata?.setLocalePreference
    ? await window.fermata.setLocalePreference(preference)
    : preference === 'system' ? browserLocale() : preference;
  applyLocale(effective);
}

export function t(message: string, values?: MessageValues): string {
  return translate(locale, message, values);
}

export function formatTrackName(track: TrackInfo, sourceTracks: readonly TrackInfo[]): string {
  if (locale === 'en' || sourceTracks.find((source) => source.id === track.id)?.name !== track.name) {
    return track.name;
  }
  const staff = track.staff;
  const label = staff === 1 ? 'Right Hand' : staff === 2 ? 'Left Hand' : `Staff ${staff}`;
  const voiceSuffix = track.voice === undefined ? '' : ` — Voice ${track.voice}`;
  const suffix = ` — ${label}${voiceSuffix}`;
  if (!track.name.endsWith(suffix)) return track.name;
  const translatedLabel = staff === 1 || staff === 2 ? t(label) : t('Staff {staff}', { staff });
  const translatedVoice = track.voice === undefined ? '' : ` — ${t('Voice {voice}', { voice: track.voice })}`;
  return `${track.name.slice(0, -suffix.length)} — ${translatedLabel}${translatedVoice}`;
}

// Translate known diagnostic envelopes while retaining paths and raw platform/library details.
const pathErrors = [
  'Background video is not a regular file: ',
  'Background video file size is out of range: ',
  'Missing background video: ',
  'Cannot access background video: ',
  'Missing asset file: ',
  'Path escapes allowed root directory: ',
  'Unknown export stream: ',
];
const nestedErrors = [
  'Malformed MusicXML: ',
  'Invalid or corrupted MXL archive: ',
  'Invalid or corrupted MuseScore archive: ',
  'Verovio failed to load MusicXML: ',
  'Verovio failed to apply options: ',
  'Could not export MusicXML from the MuseScore score: ',
  'MuseScore could not export playback MIDI: ',
  'MuseScore could not render playback audio: ',
  'MuseScore native page layout could not be exported: ',
];

export function localizeDiagnostic(message: string, context?: string): string {
  // Electron prepends an IPC channel and error type to failures crossing the bridge.
  const detail = message.replace(/^Error invoking remote method 'fermata:[^']+': (?:Error: )?/, '');
  const bgVideo = /^Could not (open|decode) background video "([^"]+)": ([\s\S]+)$/.exec(detail);
  if (bgVideo) {
    const action = bgVideo[1] === 'decode' ? 'decode' : 'open';
    const template =
      action === 'decode'
        ? 'Could not decode background video "{path}": {detail}'
        : 'Could not open background video "{path}": {detail}';
    return t(template, { path: bgVideo[2]!, detail: localizeDiagnostic(bgVideo[3]!) });
  }
  if (locale === 'en') return detail;
  const translated = t(detail);
  if (translated !== detail) return translated;

  const pathPrefix = pathErrors.find((prefix) => detail.startsWith(prefix));
  if (pathPrefix) return t(`${pathPrefix}{path}`, { path: detail.slice(pathPrefix.length) });
  const nestedPrefix = nestedErrors.find((prefix) => detail.startsWith(prefix));
  if (nestedPrefix) return t(`${nestedPrefix}{detail}`, { detail: localizeDiagnostic(detail.slice(nestedPrefix.length)) });

  const codec = /^Unsupported video codec (\S+) \(([^)]*)\) at (\d+x\d+) @ (\d+) fps$/.exec(detail);
  if (codec) {
    return t('Unsupported video codec {codec} ({profile}) at {resolution} @ {fps} fps', {
      codec: codec[1]!, profile: codec[2]!, resolution: codec[3]!, fps: codec[4]!,
    });
  }
  const textureSize = /^WebGPU adapter maxTextureDimension2D \((\d+)\) is below 4096 required for 4K rendering\.$/.exec(detail);
  if (textureSize) {
    return t('WebGPU adapter maxTextureDimension2D ({size}) is below 4096 required for 4K rendering.', { size: textureSize[1]! });
  }
  const unlinkedNotes = /^MuseScore MIDI could not be linked to (\d+) note\(s\); those notes use MusicXML dynamics and beat positions\.$/.exec(detail);
  if (unlinkedNotes) {
    return t('MuseScore MIDI could not be linked to {count} note(s); those notes use MusicXML dynamics and beat positions.', { count: unlinkedNotes[1]! });
  }
  const shortenedTies = /^MuseScore MIDI ended before (\d+) written tie\(s\); those notes use MusicXML release positions\.$/.exec(detail);
  if (shortenedTies) {
    return t('MuseScore MIDI ended before {count} written tie(s); those notes use MusicXML release positions.', { count: shortenedTies[1]! });
  }

  return context ? t('{context}: {detail}', { context: t(context), detail }) : detail;
}
