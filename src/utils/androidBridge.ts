import type { FilterSummary, Track } from '../types/music';
import { classifyAudioExclusion, cleanFileTitle } from './audioFilter';
import type { InputFileWithPath } from './localLibraryDb';

export type AndroidPickerMode = 'files' | 'folder' | 'auto';

export interface AndroidSelectedMp3Item {
  uri?: string;
  url?: string;
  path?: string;
  name?: string;
  fileName?: string;
  relativePath?: string;
  title?: string;
  artist?: string;
  album?: string;
  duration?: number;
  size?: number;
  fileSize?: number;
  base64?: string;
  mimeType?: string;
  artworkUrl?: string;
}

export interface AndroidWrappedPayload {
  type?: string;
  cancelled?: boolean;
  files?: Array<string | AndroidSelectedMp3Item>;
  uris?: Array<string | AndroidSelectedMp3Item>;
  tracks?: Array<string | AndroidSelectedMp3Item>;
  items?: Array<string | AndroidSelectedMp3Item>;
  data?: Array<string | AndroidSelectedMp3Item>;
  payload?: AndroidMp3Payload;
}

export type AndroidMp3Payload =
  | string
  | AndroidSelectedMp3Item
  | AndroidWrappedPayload
  | Array<string | AndroidSelectedMp3Item>;

export interface AndroidNativeBridgeInterface {
  openMp3Picker?: (mode?: string) => void;
  openMp3FolderPicker?: () => void;
  openFilePicker?: (mimeType?: string) => void;
  openDocumentPicker?: (mode?: string) => void;
  openAudioPicker?: (mode?: string) => void;
  openPicker?: (mode?: string) => void;
  pickMp3Files?: (mode?: string) => void;
  selectAudioFiles?: (mode?: string) => void;
  selectMp3Files?: (mode?: string) => void;
  pickAudio?: (mode?: string) => void;
  pickFiles?: (mode?: string) => void;
  chooseMp3?: (mode?: string) => void;
  selectFiles?: (mode?: string) => void;
  launchFilePicker?: (mode?: string) => void;
  readMp3AsBase64?: (uri: string) => string | Promise<string>;
  readFileAsBase64?: (uri: string) => string | Promise<string>;
  getAudioBase64?: (uri: string) => string | Promise<string>;
}

export interface ParsedAndroidSelection {
  filesForIngestion: InputFileWithPath[];
  uriTracks: Track[];
  summary: FilterSummary;
}

declare global {
  interface Window {
    YaaroAndroid?: AndroidNativeBridgeInterface;
    AndroidBridge?: AndroidNativeBridgeInterface;
    AndroidFilePicker?: AndroidNativeBridgeInterface;
    Android?: AndroidNativeBridgeInterface;
    NativeBridge?: AndroidNativeBridgeInterface;
    WebViewBridge?: AndroidNativeBridgeInterface;
    AndroidInterface?: AndroidNativeBridgeInterface;
    AppBridge?: AndroidNativeBridgeInterface;
    MusicBridge?: AndroidNativeBridgeInterface;
    FilePickerBridge?: AndroidNativeBridgeInterface;
    MP3Bridge?: AndroidNativeBridgeInterface;
    JSBridge?: AndroidNativeBridgeInterface;
    onAndroidMp3FilesSelected?: (payload: AndroidMp3Payload) => void;
    receiveAndroidMp3Files?: (payload: AndroidMp3Payload) => void;
    onMp3Selected?: (payload: AndroidMp3Payload) => void;
    onFilesSelected?: (payload: AndroidMp3Payload) => void;
    onFilePicked?: (payload: AndroidMp3Payload) => void;
    onAndroidAudioSelected?: (payload: AndroidMp3Payload) => void;
  }
}

type SelectionListener = (payload: AndroidMp3Payload) => void;

let activeListener: SelectionListener | null = null;
const pendingPayloads: AndroidMp3Payload[] = [];

const BRIDGE_GLOBAL_KEYS = [
  'YaaroAndroid',
  'AndroidBridge',
  'AndroidFilePicker',
  'Android',
  'NativeBridge',
  'WebViewBridge',
  'AndroidInterface',
  'AppBridge',
  'MusicBridge',
  'FilePickerBridge',
  'MP3Bridge',
  'JSBridge',
] as const;

const PICKER_METHOD_NAMES = [
  'openMp3FolderPicker',
  'openMp3Picker',
  'openDocumentPicker',
  'openFilePicker',
  'openAudioPicker',
  'openPicker',
  'pickMp3Files',
  'selectAudioFiles',
  'selectMp3Files',
  'pickAudio',
  'pickFiles',
  'chooseMp3',
  'selectFiles',
  'launchFilePicker',
] as const;

function getAvailableBridge(): AndroidNativeBridgeInterface | null {
  if (typeof window === 'undefined') return null;
  const winRecord = window as unknown as Record<string, unknown>;
  for (const key of BRIDGE_GLOBAL_KEYS) {
    const candidate = winRecord[key] as AndroidNativeBridgeInterface | undefined;
    if (!candidate || typeof candidate !== 'object') continue;
    for (const method of PICKER_METHOD_NAMES) {
      if (typeof candidate[method] === 'function') {
        return candidate;
      }
    }
  }
  return null;
}

export function hasAndroidNativePicker(): boolean {
  return getAvailableBridge() !== null;
}

/**
 * Android WebView @JavascriptInterface methods strictly require matching parameter counts.
 * Calling a 0-arg Java/Kotlin method with 1 arg throws synchronously, so we try each
 * candidate arity safely and stop immediately on the first invocation that succeeds.
 */
function tryInvokeBridgeMethod(
  bridge: AndroidNativeBridgeInterface,
  methodName: keyof AndroidNativeBridgeInterface,
  argSets: unknown[][]
): boolean {
  const fn = bridge[methodName] as ((...args: unknown[]) => unknown) | undefined;
  if (typeof fn !== 'function') return false;

  for (const args of argSets) {
    try {
      fn.apply(bridge, args);
      return true;
    } catch {
      // Retry next arity only when JavaBridge throws synchronously on signature mismatch
    }
  }
  return false;
}

export function openAndroidNativePicker(mode: AndroidPickerMode = 'files'): boolean {
  const bridge = getAvailableBridge();
  if (!bridge) return false;

  if (mode === 'folder') {
    if (tryInvokeBridgeMethod(bridge, 'openMp3FolderPicker', [[], ['folder']])) {
      return true;
    }
  }

  const orderedInvocations: Array<{
    method: keyof AndroidNativeBridgeInterface;
    argSets: unknown[][];
  }> = [
    { method: 'openMp3Picker', argSets: [[mode], []] },
    { method: 'openDocumentPicker', argSets: [[mode], ['audio/mpeg'], []] },
    { method: 'openFilePicker', argSets: [['audio/mpeg'], [mode], []] },
    { method: 'openAudioPicker', argSets: [[mode], ['audio/mpeg'], []] },
    { method: 'openPicker', argSets: [[mode], ['audio/mpeg'], []] },
    { method: 'pickMp3Files', argSets: [[], [mode]] },
    { method: 'selectAudioFiles', argSets: [[], [mode]] },
    { method: 'selectMp3Files', argSets: [[], [mode]] },
    { method: 'pickAudio', argSets: [[], [mode]] },
    { method: 'pickFiles', argSets: [['audio/mpeg'], [mode], []] },
    { method: 'chooseMp3', argSets: [[], [mode]] },
    { method: 'selectFiles', argSets: [['audio/mpeg'], [mode], []] },
    { method: 'launchFilePicker', argSets: [['audio/mpeg'], [mode], []] },
  ];

  for (const entry of orderedInvocations) {
    if (tryInvokeBridgeMethod(bridge, entry.method, entry.argSets)) {
      return true;
    }
  }

  return false;
}

export async function tryResolveAndroidUriViaBridge(
  uri: string,
  fileName: string,
  mimeType = 'audio/mpeg'
): Promise<File | null> {
  const bridge = getAvailableBridge();
  if (!bridge) return null;

  const readerMethods: Array<keyof AndroidNativeBridgeInterface> = [
    'readMp3AsBase64',
    'readFileAsBase64',
    'getAudioBase64',
  ];

  for (const method of readerMethods) {
    const fn = bridge[method] as ((arg: string) => string | Promise<string>) | undefined;
    if (typeof fn !== 'function') continue;
    try {
      const result = await Promise.resolve(fn.call(bridge, uri));
      if (typeof result === 'string' && result.trim().length > 0) {
        const file = base64ToFile(result, fileName, mimeType);
        if (file) return file;
      }
    } catch {
      // Continue trying fallback reader methods
    }
  }

  return null;
}

function dispatchIncomingAndroidPayload(payload: AndroidMp3Payload): void {
  if (activeListener) {
    activeListener(payload);
  } else {
    pendingPayloads.push(payload);
  }
}

const MESSAGE_EVENT_TYPES = new Set([
  'ANDROID_MP3_SELECTED',
  'MP3_FILES_SELECTED',
  'ANDROID_AUDIO_SELECTED',
  'LOAD_MP3',
]);

export function registerAndroidMp3SelectionHandler(listener: SelectionListener): () => void {
  activeListener = listener;

  if (typeof window !== 'undefined') {
    window.onAndroidMp3FilesSelected = dispatchIncomingAndroidPayload;
    window.receiveAndroidMp3Files = dispatchIncomingAndroidPayload;
    window.onMp3Selected = dispatchIncomingAndroidPayload;
    window.onFilesSelected = dispatchIncomingAndroidPayload;
    window.onFilePicked = dispatchIncomingAndroidPayload;
    window.onAndroidAudioSelected = dispatchIncomingAndroidPayload;
  }

  const onCustomEvent = (event: Event) => {
    const custom = event as CustomEvent<AndroidMp3Payload>;
    if (custom.detail !== undefined) {
      dispatchIncomingAndroidPayload(custom.detail);
    }
  };

  const onWindowMessage = (event: MessageEvent) => {
    const raw = event.data;
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as AndroidWrappedPayload;
    if (typeof msg.type === 'string' && MESSAGE_EVENT_TYPES.has(msg.type.toUpperCase())) {
      const nextPayload = msg.payload ?? msg.files ?? msg.uris ?? msg.tracks ?? msg.items ?? msg.data;
      if (nextPayload !== undefined) {
        dispatchIncomingAndroidPayload(nextPayload as AndroidMp3Payload);
      }
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('androidMp3FilesSelected', onCustomEvent as EventListener);
    window.addEventListener('androidAudioSelected', onCustomEvent as EventListener);
    window.addEventListener('mp3FilesSelected', onCustomEvent as EventListener);
    window.addEventListener('message', onWindowMessage);
  }

  if (pendingPayloads.length > 0) {
    const queued = pendingPayloads.splice(0, pendingPayloads.length);
    for (const item of queued) {
      listener(item);
    }
  }

  return () => {
    if (activeListener === listener) {
      activeListener = null;
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('androidMp3FilesSelected', onCustomEvent as EventListener);
      window.removeEventListener('androidAudioSelected', onCustomEvent as EventListener);
      window.removeEventListener('mp3FilesSelected', onCustomEvent as EventListener);
      window.removeEventListener('message', onWindowMessage);
    }
  };
}

function base64ToFile(base64Raw: string, fileName: string, mimeType = 'audio/mpeg'): File | null {
  try {
    const cleaned = base64Raw.includes(',') ? base64Raw.split(',')[1] || '' : base64Raw;
    if (!cleaned) return null;
    const binaryString = atob(cleaned);
    const bytes = new Uint8Array(binaryString.length);
    for (let i = 0; i < binaryString.length; i += 1) {
      bytes[i] = binaryString.charCodeAt(i);
    }
    return new File([bytes], fileName, { type: mimeType });
  } catch {
    return null;
  }
}

function extractFileNameFromUriOrPath(raw: string): string {
  const withoutQuery = raw.split('?')[0].split('#')[0];
  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    decoded = withoutQuery;
  }
  const parts = decoded.split(/[/:\\]/).filter(Boolean);
  const last = parts[parts.length - 1] || 'track.mp3';
  return /\.[a-z0-9]{2,5}$/i.test(last) ? last : `${last}.mp3`;
}

function normalizeAndroidStreamUri(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('javascript:') || lower.startsWith('vbscript:')) {
    return '';
  }
  if (
    lower.startsWith('https://') ||
    lower.startsWith('http://') ||
    lower.startsWith('content://') ||
    lower.startsWith('file://') ||
    lower.startsWith('blob:') ||
    lower.startsWith('data:')
  ) {
    return trimmed;
  }
  if (trimmed.startsWith('/')) {
    return `file://${trimmed}`;
  }
  return trimmed;
}

function stableHash(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function unwrapPayloadItems(parsed: unknown): Array<string | AndroidSelectedMp3Item> {
  if (!parsed) return [];
  if (Array.isArray(parsed)) {
    return parsed as Array<string | AndroidSelectedMp3Item>;
  }
  if (typeof parsed === 'object') {
    const obj = parsed as AndroidWrappedPayload & AndroidSelectedMp3Item;
    if (obj.cancelled) return [];
    const nested = obj.files ?? obj.uris ?? obj.tracks ?? obj.items ?? obj.data;
    if (Array.isArray(nested)) {
      return nested;
    }
    if (obj.payload !== undefined) {
      return unwrapPayloadItems(obj.payload);
    }
    return [obj];
  }
  if (typeof parsed === 'string' && parsed.trim()) {
    return [parsed.trim()];
  }
  return [];
}

export function parseAndroidMp3Payload(payload: AndroidMp3Payload): ParsedAndroidSelection {
  let rawItems: Array<string | AndroidSelectedMp3Item> = [];

  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        rawItems = unwrapPayloadItems(parsed);
      } catch {
        rawItems = trimmed ? [trimmed] : [];
      }
    } else if (trimmed) {
      rawItems = [trimmed];
    }
  } else {
    rawItems = unwrapPayloadItems(payload);
  }

  const filesForIngestion: InputFileWithPath[] = [];
  const uriTracks: Track[] = [];
  const seenIds = new Set<string>();

  const summary: FilterSummary = {
    loadedCount: 0,
    filteredCount: 0,
    reasons: {
      nonMp3: 0,
      voiceRecording: 0,
      callRecording: 0,
      systemAudio: 0,
      tooShort: 0,
    },
  };

  for (const entry of rawItems) {
    const item: AndroidSelectedMp3Item =
      typeof entry === 'string' ? { uri: entry } : entry || {};

    const rawSource = item.uri || item.url || item.path || '';
    const fileName = (
      item.fileName ||
      item.name ||
      (rawSource ? extractFileNameFromUriOrPath(rawSource) : 'track.mp3')
    ).trim();
    const relativePath = item.relativePath || item.path || fileName;
    const effectiveMime =
      item.mimeType ||
      (/\.[a-z0-9]{2,5}$/i.test(fileName) ? undefined : 'audio/mpeg');

    // 1. If Android supplied base64 audio bytes, ingest as a real File (supports ID3 + IndexedDB storage)
    if (item.base64) {
      const file = base64ToFile(item.base64, fileName, effectiveMime || 'audio/mpeg');
      if (file) {
        filesForIngestion.push({ file, relativePath });
        continue;
      }
    }

    const streamUrl = normalizeAndroidStreamUri(rawSource);
    if (!streamUrl) continue;

    // 2. Run standard non-music / call recording / voice recording / non-MP3 filter
    const durationSec =
      typeof item.duration === 'number' && Number.isFinite(item.duration) && item.duration > 0
        ? Math.round(item.duration)
        : 0;

    const exclusion = classifyAudioExclusion({
      fileName,
      relativePath,
      mimeType: effectiveMime || 'audio/mpeg',
      title: item.title,
      album: item.album,
      duration: durationSec > 0 ? durationSec : undefined,
    });

    if (exclusion) {
      summary.filteredCount += 1;
      if (exclusion === 'non_mp3') summary.reasons.nonMp3 += 1;
      else if (exclusion === 'voice_recording') summary.reasons.voiceRecording += 1;
      else if (exclusion === 'call_recording') summary.reasons.callRecording += 1;
      else if (exclusion === 'system_audio') summary.reasons.systemAudio += 1;
      else if (exclusion === 'too_short') summary.reasons.tooShort += 1;
      continue;
    }

    const parsedMeta = cleanFileTitle(fileName);
    const id = `android-local-${stableHash(`${streamUrl}::${relativePath}`)}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const fileSize =
      typeof item.fileSize === 'number'
        ? item.fileSize
        : typeof item.size === 'number'
        ? item.size
        : undefined;

    uriTracks.push({
      id,
      title: item.title?.trim() || parsedMeta.title,
      artist: item.artist?.trim() || parsedMeta.artist,
      album: item.album?.trim() || 'Device Storage',
      duration: durationSec,
      source: 'local',
      streamUrl,
      artworkUrl: item.artworkUrl,
      fileName,
      relativePath,
      fileSize,
      streamKind: 'Local MP3',
      addedAt: Date.now(),
    });
    summary.loadedCount += 1;
  }

  return { filesForIngestion, uriTracks, summary };
}
