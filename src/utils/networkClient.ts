import type { AutoLanguage, OnlineSearchResult, Track } from '../types/music';

interface MemoryCacheEntry<T> {
  data: T;
  storedAt: number;
}

interface StoredCacheEntry<T> {
  data: T;
  storedAt: number;
  lastAccessed: number;
}

const CACHE_STORAGE_PREFIX = 'yky_net_cache_v1::';
const MAX_MEMORY_ENTRIES = 140;
const MAX_STORAGE_ENTRIES = 70;
const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);

const memoryCache = new Map<string, MemoryCacheEntry<unknown>>();
const inFlightRequests = new Map<string, Promise<unknown>>();

// Cached backend availability detection so static hosts (e.g. GitHub Pages) skip failing /api/* probes
let backendAvailable: boolean | null = null;
let backendCheckedAt = 0;
const BACKEND_RECHECK_MS = 5 * 60 * 1000;
const SAAVN_API_BASE = 'https://jiosaavn-api-privatecvc2.vercel.app';
const AUDIUS_API_BASES = [
  'https://discoveryprovider.audius.co',
  'https://api.audius.co',
  'https://discoveryprovider2.audius.co',
] as const;
const AUTO_CACHE_PREFIX = 'auto-trending-v3::';
const MIN_FULL_SONG_SECONDS = 60;
const SHORT_OR_RINGTONE_PATTERN =
  /\b(ringtone|ringtones|caller[\s_-]?tune|dial[\s_-]?tone|alert[\s_-]?tone|alarm[\s_-]?tone|notification[\s_-]?tone|preview|teaser|snippet|short[\s_-]?clip|sfx|sound[\s_-]?effect|demo[\s_-]?clip|sample[\s_-]?pack)\b/i;
const DEVOTIONAL_TRACK_PATTERN =
  /\b(bhakti|bhajan|bhajans|aarti|arti|chalisa|mantra|stotra|shloka|stuti|kirtan|vandana|devotional|shiv|shiva|mahadev|bhole|shankar|krishna|kanha|radha|shyam|govind|ram|siya|siyavar|ramayan|ramayana|hanuman|bajrang|ganesh|ganpati|durga|mata|devi|ambey|vaishno|kali|lakshmi|saraswati|sai|narayan|vishnu|om|gayatri|gurbani|shabad|waheguru|nanak|gobind|khalsa|ardas|paath|japji|sukhmani|simran|prabhu|bhagwan|mahakal|khatu|salasar|shani|navratri|amritwani|suktam)\b/i;

function isKnownStaticHostname(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.location.protocol === 'file:') return true;
  const host = window.location.hostname.toLowerCase();
  return (
    host === 'appassets.androidplatform.net' ||
    host.endsWith('.github.io') ||
    host.endsWith('.gitlab.io') ||
    host.endsWith('.pages.dev') ||
    host.endsWith('.netlify.app') ||
    host.endsWith('.surge.sh') ||
    host.endsWith('.web.app') ||
    host.endsWith('.firebaseapp.com')
  );
}

export function isStaticHostMode(): boolean {
  if (isKnownStaticHostname()) {
    return true;
  }
  if (backendAvailable === false && Date.now() - backendCheckedAt < BACKEND_RECHECK_MS) {
    return true;
  }
  return false;
}

export function markBackendUnavailable(): void {
  markBackendStatus(false);
}

function markBackendStatus(available: boolean): void {
  backendAvailable = available;
  backendCheckedAt = Date.now();
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createAttemptSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      window.clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    },
  };
}

export interface RetryFetchOptions extends RequestInit {
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

export async function fetchWithRetry(
  url: string,
  options: RetryFetchOptions = {}
): Promise<Response> {
  const {
    timeoutMs = 8500,
    maxRetries = 2,
    retryDelayMs = 350,
    signal: rawExternalSignal,
    ...init
  } = options;
  const externalSignal = rawExternalSignal ?? undefined;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (externalSignal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }

    const attemptCtrl = createAttemptSignal(timeoutMs, externalSignal);
    try {
      const response = await fetch(url, {
        ...init,
        signal: attemptCtrl.signal,
      });
      attemptCtrl.cleanup();

      if (response.ok) {
        return response;
      }

      if (!RETRYABLE_STATUS_CODES.has(response.status) || attempt === maxRetries) {
        return response;
      }

      const retryAfterSec = Number(response.headers.get('retry-after') || 0);
      const backoffMs =
        retryAfterSec > 0
          ? Math.min(5000, retryAfterSec * 1000)
          : retryDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 140);

      await waitWithSignal(backoffMs, externalSignal);
    } catch (err) {
      attemptCtrl.cleanup();
      lastError = err;

      // Never retry caller-initiated aborts
      if (externalSignal?.aborted || (isAbortError(err) && !attemptCtrl.didTimeout())) {
        throw err;
      }

      if (attempt === maxRetries) {
        throw err;
      }

      const backoffMs = retryDelayMs * Math.pow(2, attempt) + Math.floor(Math.random() * 140);
      await waitWithSignal(backoffMs, externalSignal);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Network request failed');
}

function setMemoryCache<T>(key: string, data: T): MemoryCacheEntry<T> {
  if (memoryCache.size >= MAX_MEMORY_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey) memoryCache.delete(oldestKey);
  }
  const entry: MemoryCacheEntry<T> = { data, storedAt: Date.now() };
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  return entry;
}

function readPersistentCache<T>(key: string): StoredCacheEntry<T> | null {
  try {
    const raw = localStorage.getItem(`${CACHE_STORAGE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredCacheEntry<T>;
    if (!parsed || typeof parsed.storedAt !== 'number' || !('data' in parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function prunePersistentCache(): void {
  try {
    const entries: Array<{ key: string; lastAccessed: number }> = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(CACHE_STORAGE_PREFIX)) continue;
      let lastAccessed = 0;
      try {
        const parsed = JSON.parse(localStorage.getItem(k) || '{}') as { lastAccessed?: number };
        lastAccessed = typeof parsed.lastAccessed === 'number' ? parsed.lastAccessed : 0;
      } catch {
        lastAccessed = 0;
      }
      entries.push({ key: k, lastAccessed });
    }
    if (entries.length <= MAX_STORAGE_ENTRIES) return;
    entries.sort((a, b) => a.lastAccessed - b.lastAccessed);
    const removeCount = entries.length - MAX_STORAGE_ENTRIES + 10;
    for (let i = 0; i < removeCount && i < entries.length; i += 1) {
      localStorage.removeItem(entries[i].key);
    }
  } catch {
    // Ignore storage inspection issues
  }
}

function writePersistentCache<T>(key: string, data: T): void {
  const payload = JSON.stringify({
    data,
    storedAt: Date.now(),
    lastAccessed: Date.now(),
  } satisfies StoredCacheEntry<T>);

  try {
    localStorage.setItem(`${CACHE_STORAGE_PREFIX}${key}`, payload);
    prunePersistentCache();
  } catch {
    prunePersistentCache();
    try {
      localStorage.setItem(`${CACHE_STORAGE_PREFIX}${key}`, payload);
    } catch {
      // Gracefully skip persistent cache write if quota is full
    }
  }
}

function runWithExternalAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

export interface SmartFetchOptions {
  cacheKey: string;
  ttlMs: number;
  staleTtlMs?: number;
  persist?: boolean;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}

export async function smartCachedTask<T>(
  options: SmartFetchOptions,
  fetcher: (signal?: AbortSignal) => Promise<T>,
  isCacheable: (value: T) => boolean = () => true
): Promise<T> {
  const {
    cacheKey,
    ttlMs,
    staleTtlMs = ttlMs * 6,
    persist = false,
    forceRefresh = false,
    signal,
  } = options;
  const now = Date.now();

  let staleFallback: T | undefined;
  const mem = memoryCache.get(cacheKey) as MemoryCacheEntry<T> | undefined;
  if (mem) {
    const age = now - mem.storedAt;
    if (!forceRefresh && age < ttlMs) {
      return mem.data;
    }
    if (age < staleTtlMs) {
      staleFallback = mem.data;
    }
  } else if (persist) {
    const disk = readPersistentCache<T>(cacheKey);
    if (disk) {
      const age = now - disk.storedAt;
      if (!forceRefresh && age < ttlMs) {
        setMemoryCache(cacheKey, disk.data);
        return disk.data;
      }
      if (age < staleTtlMs) {
        staleFallback = disk.data;
      }
    }
  }

  // If offline and we have stale data, serve immediately without waiting for network failure
  if (typeof navigator !== 'undefined' && navigator.onLine === false && staleFallback !== undefined) {
    return staleFallback;
  }

  const existing = inFlightRequests.get(cacheKey) as Promise<T> | undefined;
  if (existing) {
    return runWithExternalAbort(existing, signal);
  }

  // Run shared request independently so one caller aborting does not cancel other subscribers
  const task = (async (): Promise<T> => {
    try {
      const result = await fetcher();
      if (isCacheable(result)) {
        setMemoryCache(cacheKey, result);
        if (persist) {
          writePersistentCache(cacheKey, result);
        }
      }
      return result;
    } catch (err) {
      if (staleFallback !== undefined) {
        return staleFallback;
      }
      throw err;
    } finally {
      inFlightRequests.delete(cacheKey);
    }
  })();

  inFlightRequests.set(cacheKey, task);
  return runWithExternalAbort(task, signal);
}

async function fetchBackendJson<T>(
  relativePath: string,
  options: RetryFetchOptions = {}
): Promise<{ ok: true; data: T } | { ok: false; staticFallback: boolean }> {
  if (isStaticHostMode()) {
    return { ok: false, staticFallback: true };
  }

  try {
    const res = await fetchWithRetry(relativePath, {
      timeoutMs: options.timeoutMs ?? 8500,
      maxRetries: options.maxRetries ?? 1,
      ...options,
    });

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    // Static hosts (GitHub Pages, Netlify, etc.) return 404/405/200 HTML for /api/* paths
    if (!contentType.includes('application/json')) {
      if (res.status === 404 || res.status === 405 || contentType.includes('text/html')) {
        markBackendStatus(false);
        return { ok: false, staticFallback: true };
      }
      return { ok: false, staticFallback: false };
    }

    if (!res.ok) {
      if (res.status === 404 || res.status === 405) {
        markBackendStatus(false);
        return { ok: false, staticFallback: true };
      }
      return { ok: false, staticFallback: false };
    }

    let data: T;
    try {
      data = (await res.json()) as T;
    } catch {
      markBackendStatus(false);
      return { ok: false, staticFallback: true };
    }

    markBackendStatus(true);
    return { ok: true, data };
  } catch (err) {
    if (options.signal?.aborted) throw err;
    markBackendStatus(false);
    return { ok: false, staticFallback: true };
  }
}

/**
 * Resolves any stored stream URL so tracks favorited under a Node/Express backend
 * seamlessly stream directly from CORS-enabled upstream CDNs when deployed statically (e.g. GitHub Pages).
 */
export function resolvePlayableStreamUrl(
  rawUrl: string,
  forceDirect = false,
  backupMirrorIndex: boolean | number = false
): string {
  if (!rawUrl) return rawUrl;
  if (rawUrl.startsWith('blob:') || rawUrl.startsWith('data:')) return rawUrl;

  const mirrorIdx =
    typeof backupMirrorIndex === 'number'
      ? Math.max(0, Math.min(AUDIUS_API_BASES.length - 1, backupMirrorIndex))
      : backupMirrorIndex
      ? 1
      : 0;
  const audiusBase = AUDIUS_API_BASES[mirrorIdx];

  if (rawUrl.startsWith('/api/online/stream') || rawUrl.startsWith('./api/online/stream')) {
    if (!forceDirect && backendAvailable === true && !isStaticHostMode()) {
      return rawUrl.startsWith('/') ? `.${rawUrl}` : rawUrl;
    }
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : 'https://localhost';
      const parsed = new URL(rawUrl, origin);
      const provider = parsed.searchParams.get('provider');
      if (provider === 'audius') {
        const id = parsed.searchParams.get('id');
        if (id) {
          return `${audiusBase}/v1/tracks/${encodeURIComponent(id)}/stream?app_name=yaarokayaar`;
        }
      } else if (provider === 'saavn') {
        const directUrl = parsed.searchParams.get('url');
        if (directUrl && directUrl.startsWith('https://')) {
          return directUrl;
        }
      }
    } catch {
      return rawUrl;
    }
  }

  if (mirrorIdx > 0) {
    for (const base of AUDIUS_API_BASES) {
      if (rawUrl.startsWith(base)) {
        return `${audiusBase}${rawUrl.slice(base.length)}`;
      }
    }
  }

  if (rawUrl.startsWith('/api/local-mp3s/file') || rawUrl.startsWith('./api/local-mp3s/file')) {
    return rawUrl.startsWith('/') ? `.${rawUrl}` : rawUrl;
  }

  return rawUrl;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .trim();
}

function upgradeToHttps(rawUrl?: string): string | undefined {
  if (!rawUrl || typeof rawUrl !== 'string') return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('http://')) {
    return `https://${trimmed.slice(7)}`;
  }
  return trimmed;
}

function isAllowedSaavnAudioUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.hostname.endsWith('.saavncdn.com');
  } catch {
    return false;
  }
}

interface SaavnRawSong {
  id?: string;
  name?: string;
  year?: string;
  language?: string;
  duration?: string | number;
  primaryArtists?: string;
  featuredArtists?: string;
  album?: { name?: string };
  image?: Array<{ quality?: string; link?: string; url?: string }>;
  downloadUrl?: Array<{ quality?: string; link?: string; url?: string }>;
}

function mapSaavnSongDirect(item: SaavnRawSong): OnlineSearchResult | null {
  const id = item.id ? String(item.id).trim() : '';
  const rawTitle = item.name ? decodeHtmlEntities(item.name) : '';
  if (!id || !rawTitle) return null;

  const durationSec = Math.round(Number(item.duration || 0));
  if (!Number.isFinite(durationSec) || durationSec < MIN_FULL_SONG_SECONDS) return null;
  if (SHORT_OR_RINGTONE_PATTERN.test(rawTitle)) return null;

  const downloads = Array.isArray(item.downloadUrl) ? item.downloadUrl : [];
  const preferredOrder = ['320kbps', '160kbps', '96kbps', '48kbps'];
  let audioLink = '';
  for (const q of preferredOrder) {
    const match = downloads.find((d) => d.quality === q && (d.link || d.url));
    if (match) {
      audioLink = match.link || match.url || '';
      break;
    }
  }
  if (!audioLink && downloads.length > 0) {
    const last = downloads[downloads.length - 1];
    audioLink = last?.link || last?.url || '';
  }
  const safeAudioLink = upgradeToHttps(audioLink) || '';
  if (!safeAudioLink || !isAllowedSaavnAudioUrl(safeAudioLink)) return null;

  const images = Array.isArray(item.image) ? item.image : [];
  const art = upgradeToHttps(
    images.find((i) => i.quality === '500x500')?.link ||
      images.find((i) => i.quality === '500x500')?.url ||
      images[images.length - 1]?.link ||
      images[images.length - 1]?.url
  );

  const artistRaw = item.primaryArtists || item.featuredArtists || 'Unknown Artist';
  const albumRaw = item.album?.name || 'Single';

  return {
    id: `saavn-${id}`,
    title: rawTitle,
    artist: decodeHtmlEntities(artistRaw),
    album: decodeHtmlEntities(albumRaw),
    duration: durationSec,
    year: item.year ? String(item.year) : undefined,
    artworkUrl: art,
    streamUrl: safeAudioLink,
    streamKind: 'Full Stream',
    provider: 'saavn',
  };
}

async function fetchDirectJsonResult<T>(
  url: string,
  signal?: AbortSignal,
  timeoutMs = 9500,
  maxRetries = 2
): Promise<{ ok: true; data: T } | { ok: false }> {
  try {
    const res = await fetchWithRetry(url, {
      timeoutMs,
      maxRetries,
      retryDelayMs: 400,
      signal,
    });
    if (!res.ok) return { ok: false };
    const data = (await res.json()) as T;
    if (
      data &&
      typeof data === 'object' &&
      ('status' in data || 'success' in data)
    ) {
      const record = data as { status?: unknown; success?: unknown };
      if (record.status === 'FAILED' || record.success === false) {
        return { ok: false };
      }
    }
    return { ok: true, data };
  } catch (err) {
    if (isAbortError(err)) throw err;
    return { ok: false };
  }
}

async function fetchDirectJson<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  const res = await fetchDirectJsonResult<T>(url, signal);
  return res.ok ? res.data : null;
}

async function fetchDirectAudiusJsonResult<T>(
  endpointPath: string,
  signal?: AbortSignal
): Promise<{ ok: true; data: T; base: string } | { ok: false }> {
  for (const base of AUDIUS_API_BASES) {
    const result = await fetchDirectJsonResult<T>(`${base}${endpointPath}`, signal, 8000, 1);
    if (result.ok) {
      return { ok: true, data: result.data, base };
    }
  }
  return { ok: false };
}

function normalizeOnlineSearchResults(rows: unknown): OnlineSearchResult[] {
  if (!Array.isArray(rows)) return [];
  const normalized: OnlineSearchResult[] = [];

  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Partial<OnlineSearchResult>;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const title = typeof item.title === 'string' ? decodeHtmlEntities(item.title) : '';
    const rawStreamUrl = typeof item.streamUrl === 'string' ? item.streamUrl.trim() : '';
    const duration = Math.round(Number(item.duration || 0));

    if (!id || !title || !rawStreamUrl) continue;
    if (!Number.isFinite(duration) || duration < MIN_FULL_SONG_SECONDS) continue;
    if (SHORT_OR_RINGTONE_PATTERN.test(title)) continue;

    const resolvedStream = resolvePlayableStreamUrl(rawStreamUrl);
    if (!resolvedStream) continue;

    normalized.push({
      id,
      title,
      artist:
        typeof item.artist === 'string' && item.artist.trim()
          ? decodeHtmlEntities(item.artist)
          : 'Unknown Artist',
      album:
        typeof item.album === 'string' && item.album.trim()
          ? decodeHtmlEntities(item.album)
          : 'Online Stream',
      duration,
      year: item.year ? String(item.year).trim() : undefined,
      artworkUrl: upgradeToHttps(item.artworkUrl),
      streamUrl: resolvedStream,
      streamKind: 'Full Stream',
      provider: item.provider === 'saavn' ? 'saavn' : 'audius',
    });
  }

  return normalized;
}

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rotateTierDaily<T>(items: T[], seedInput: string, dayNumber: number): T[] {
  if (items.length <= 1) return items;
  const arr = [...items];
  let state = hashSeed(seedInput) || 1;
  const nextRand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };

  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }

  const offset = dayNumber % arr.length;
  return offset === 0 ? arr : [...arr.slice(offset), ...arr.slice(0, offset)];
}

function deduplicateResults(tracks: OnlineSearchResult[]): OnlineSearchResult[] {
  const seenIds = new Set<string>();
  const seenSignatures = new Set<string>();
  const output: OnlineSearchResult[] = [];

  for (const track of tracks) {
    if (seenIds.has(track.id)) continue;
    const normTitle = track.title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
    const normArtist = track.artist
      .split(',')[0]
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
    const sig = `${normTitle}::${normArtist}::${Math.round(track.duration / 3)}`;

    if (seenSignatures.has(sig)) continue;
    seenIds.add(track.id);
    seenSignatures.add(sig);
    output.push(track);
  }
  return output;
}

interface AudiusTrackRaw {
  id?: string;
  title?: string;
  duration?: number;
  genre?: string;
  release_date?: string;
  created_at?: string;
  is_streamable?: boolean;
  preview_cid?: string | null;
  artwork?: { '480x480'?: string; '150x150'?: string };
  user?: { name?: string };
}

function mapAudiusDirectResults(
  rows: AudiusTrackRaw[],
  audiusBase: string = AUDIUS_API_BASES[0]
): OnlineSearchResult[] {
  const output: OnlineSearchResult[] = [];
  for (const item of rows) {
    if (!item.id || !item.title) continue;
    if (item.is_streamable === false || item.preview_cid) continue;
    if (typeof item.duration !== 'number' || item.duration < MIN_FULL_SONG_SECONDS) continue;
    if (SHORT_OR_RINGTONE_PATTERN.test(item.title)) continue;
    const trackId = String(item.id);
    const dateStr = item.release_date || item.created_at || '';
    const yearMatch = /\b(20\d{2})\b/.exec(dateStr);
    output.push({
      id: `audius-${trackId}`,
      title: decodeHtmlEntities(item.title),
      artist: decodeHtmlEntities(item.user?.name || 'Independent Artist'),
      album: decodeHtmlEntities(item.genre || 'Online Stream'),
      duration: Math.round(item.duration),
      year: yearMatch ? yearMatch[1] : undefined,
      artworkUrl: upgradeToHttps(item.artwork?.['480x480'] || item.artwork?.['150x150']),
      streamUrl: `${audiusBase}/v1/tracks/${encodeURIComponent(
        trackId
      )}/stream?app_name=yaarokayaar`,
      streamKind: 'Full Stream',
      provider: 'audius',
    });
  }
  return output;
}

async function fetchDirectSaavnSearch(
  query: string,
  signal?: AbortSignal
): Promise<{ ok: boolean; results: OnlineSearchResult[] }> {
  const pages = await Promise.all([
    fetchDirectJsonResult<{ data?: { results?: SaavnRawSong[] } }>(
      `${SAAVN_API_BASE}/search/songs?query=${encodeURIComponent(query)}&page=1&limit=40`,
      signal
    ),
    fetchDirectJsonResult<{ data?: { results?: SaavnRawSong[] } }>(
      `${SAAVN_API_BASE}/search/songs?query=${encodeURIComponent(query)}&page=2&limit=40`,
      signal
    ),
  ]);

  let anyOk = false;
  const mapped: OnlineSearchResult[] = [];
  for (const page of pages) {
    if (!page.ok) continue;
    anyOk = true;
    for (const raw of page.data?.data?.results || []) {
      const dto = mapSaavnSongDirect(raw);
      if (dto) mapped.push(dto);
    }
  }
  return { ok: anyOk, results: mapped };
}

function pruneStaleAutoCaches(activeDayKey: string): void {
  const keepToken = `::${activeDayKey}`;
  for (const memKey of Array.from(memoryCache.keys())) {
    if (
      memKey.startsWith('auto-trending') &&
      (!memKey.startsWith(AUTO_CACHE_PREFIX) || !memKey.endsWith(keepToken))
    ) {
      memoryCache.delete(memKey);
    }
  }

  try {
    if (typeof localStorage === 'undefined') return;
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const storageKey = localStorage.key(i);
      if (!storageKey) continue;
      const cacheKey = storageKey.startsWith(CACHE_STORAGE_PREFIX)
        ? storageKey.slice(CACHE_STORAGE_PREFIX.length)
        : '';
      if (
        cacheKey.startsWith('auto-trending') &&
        (!cacheKey.startsWith(AUTO_CACHE_PREFIX) || !cacheKey.endsWith(keepToken))
      ) {
        toRemove.push(storageKey);
      }
    }
    for (const k of toRemove) {
      localStorage.removeItem(k);
    }
  } catch {
    // Ignore storage access limitations
  }
}

async function fetchDirectArchiveAutoFallback(
  language: AutoLanguage,
  dayKey: string,
  dayNumber: number,
  signal?: AbortSignal
): Promise<{ ok: boolean; results: OnlineSearchResult[] }> {
  const archiveQueries: Record<AutoLanguage, string> = {
    english: '((english pop) OR (electronic hits)) mediatype:audio',
    hindi: '((hindi songs) OR (bollywood songs)) mediatype:audio',
    punjabi: '((punjabi songs) OR (bhangra)) mediatype:audio',
    haryanvi: '((haryanvi) OR (ragni)) mediatype:audio',
    'hindi-bhakti': '((hindi bhakti) OR bhajan OR chalisa) mediatype:audio',
    'punjabi-bhakti': '((gurbani shabad) OR (punjabi shabad)) mediatype:audio',
  };

  interface ArchiveSearchRes {
    response?: {
      docs?: Array<{
        identifier?: string;
        title?: string;
        creator?: string | string[];
        date?: string;
        year?: string | number;
      }>;
    };
  }
  interface ArchiveMetaRes {
    files?: Array<{ name?: string; length?: string | number; title?: string; artist?: string }>;
  }

  const searchRes = await fetchDirectJsonResult<ArchiveSearchRes>(
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(
      archiveQueries[language]
    )}&fl[]=identifier,title,creator,date,year&sort[]=publicdate+desc&rows=8&output=json`,
    signal,
    8000,
    1
  );

  if (!searchRes.ok) {
    return { ok: false, results: [] };
  }

  const docs = (searchRes.data?.response?.docs || [])
    .filter((d) => Boolean(d.identifier))
    .slice(0, 5);
  if (docs.length === 0) {
    return { ok: true, results: [] };
  }

  const metas = await Promise.all(
    docs.map((doc) =>
      fetchDirectJsonResult<ArchiveMetaRes>(
        `https://archive.org/metadata/${encodeURIComponent(doc.identifier as string)}`,
        signal,
        7000,
        0
      )
    )
  );

  const mapped: OnlineSearchResult[] = [];
  docs.forEach((doc, idx) => {
    const meta = metas[idx];
    if (!meta.ok || !Array.isArray(meta.data?.files)) return;
    const id = String(doc.identifier);
    const mp3Files = meta.data.files.filter(
      (f) =>
        typeof f.name === 'string' &&
        f.name.toLowerCase().endsWith('.mp3') &&
        !SHORT_OR_RINGTONE_PATTERN.test(f.name)
    );
    for (const file of mp3Files.slice(0, 6)) {
      const durationSec = Math.round(Number(file.length || 0));
      if (Number.isFinite(durationSec) && durationSec > 0 && durationSec < MIN_FULL_SONG_SECONDS) {
        continue;
      }
      if (Number.isFinite(durationSec) && durationSec > 1800) {
        continue;
      }
      const rawTitle =
        file.title ||
        file.name?.replace(/\.mp3$/i, '').replace(/[_-]+/g, ' ') ||
        doc.title ||
        'Audio Track';
      const creatorText = Array.isArray(doc.creator)
        ? doc.creator.join(', ')
        : doc.creator || file.artist || 'Online Stream';
      const yearMatch = /\b(20\d{2})\b/.exec(String(doc.year || doc.date || ''));
      const encodedName = encodeURIComponent(file.name as string).replace(/%2F/g, '/');

      mapped.push({
        id: `archive-${id}-${encodedName.slice(0, 24)}`,
        title: decodeHtmlEntities(String(rawTitle)),
        artist: decodeHtmlEntities(String(creatorText)),
        album: decodeHtmlEntities(String(doc.title || 'Archive Audio')),
        duration: durationSec > 0 ? durationSec : 210,
        year: yearMatch ? yearMatch[1] : undefined,
        streamUrl: `https://archive.org/download/${encodeURIComponent(id)}/${encodedName}`,
        streamKind: 'Full Stream',
        provider: 'audius',
      });
    }
  });

  return {
    ok: true,
    results: rotateTierDaily(deduplicateResults(mapped), `${dayKey}::${language}::archive`, dayNumber),
  };
}

async function fetchDirectAutoLanguagePlaylist(
  language: AutoLanguage,
  dayKey: string,
  signal?: AbortSignal
): Promise<OnlineSearchResult[]> {
  const parsedDateMs = Date.parse(`${dayKey}T00:00:00Z`);
  const dayNumber = Number.isFinite(parsedDateMs)
    ? Math.floor(parsedDateMs / 86_400_000)
    : Math.floor(Date.now() / 86_400_000);

  let anyUpstreamSucceeded = false;
  let finalTracks: OnlineSearchResult[] = [];

  if (language === 'hindi-bhakti' || language === 'punjabi-bhakti') {
    const isHindiBhakti = language === 'hindi-bhakti';
    const playlistQueries = isHindiBhakti
      ? ['hindi bhakti 2026', 'hindi bhajan']
      : ['punjabi shabad 2026', 'gurbani shabad'];
    const songQueries = isHindiBhakti
      ? [
          'hindi bhakti 2026',
          'hindi bhakti 2025',
          'krishna bhajan',
          'shiv bhajan',
          'hanuman chalisa',
        ]
      : [
          'punjabi shabad 2026',
          'punjabi shabad 2025',
          'gurbani shabad',
          'punjabi bhajan',
          'mata rani punjabi bhajan',
        ];

    interface PlaylistSearchRes {
      data?: { results?: Array<{ id?: string; name?: string; title?: string }> };
    }

    const [playlistSearches, songSearches] = await Promise.all([
      Promise.all(
        playlistQueries.map((pq) =>
          fetchDirectJsonResult<PlaylistSearchRes>(
            `${SAAVN_API_BASE}/search/playlists?query=${encodeURIComponent(pq)}&page=1&limit=4`,
            signal
          )
        )
      ),
      Promise.all(
        songQueries.map((sq) =>
          fetchDirectJsonResult<{ data?: { results?: SaavnRawSong[] } }>(
            `${SAAVN_API_BASE}/search/songs?query=${encodeURIComponent(sq)}&page=1&limit=25`,
            signal
          )
        )
      ),
    ]);

    for (const ps of playlistSearches) {
      if (ps.ok) anyUpstreamSucceeded = true;
    }
    for (const ss of songSearches) {
      if (ss.ok) anyUpstreamSucceeded = true;
    }

    const playlistIds = Array.from(
      new Set(
        playlistSearches
          .flatMap((ps) => (ps.ok ? ps.data?.data?.results || [] : []))
          .filter((p) => {
            const label = p.name || p.title || '';
            return !label || DEVOTIONAL_TRACK_PATTERN.test(label);
          })
          .map((p) => p.id)
          .filter((id): id is string => Boolean(id))
      )
    ).slice(0, 4);

    const playlistDetails = await Promise.all(
      playlistIds.map((pid) =>
        fetchDirectJsonResult<{ data?: { songs?: SaavnRawSong[] } }>(
          `${SAAVN_API_BASE}/playlists?id=${encodeURIComponent(pid)}`,
          signal
        )
      )
    );

    const tier1Trending2026: OnlineSearchResult[] = [];
    const tier2Trending2025: OnlineSearchResult[] = [];
    const tier3CuratedRecent: OnlineSearchResult[] = [];
    const tier4ClassicPool: OnlineSearchResult[] = [];
    const seenTrackIds = new Set<string>();

    const allowedLangs = isHindiBhakti
      ? new Set(['hindi', 'sanskrit', 'bhojpuri'])
      : new Set(['punjabi', 'hindi']);

    const pushBhaktiCandidate = (raw: SaavnRawSong, fromCuratedPlaylist: boolean) => {
      const langLower = (raw.language || '').toLowerCase();
      if (langLower && !allowedLangs.has(langLower)) return;
      const dur = Number(raw.duration || 0);
      if (dur > 1200) return;

      const dto = mapSaavnSongDirect(raw);
      if (!dto || seenTrackIds.has(dto.id)) return;
      const searchableText = `${dto.title} ${dto.album} ${dto.artist}`;
      if (!DEVOTIONAL_TRACK_PATTERN.test(searchableText)) {
        return;
      }
      if (
        language === 'punjabi-bhakti' &&
        langLower === 'hindi' &&
        !/\b(punjabi|shabad|gurbani|waheguru|nanak|gobind|khalsa|mata|sherawali|jot|chintpurni)\b/i.test(
          searchableText
        )
      ) {
        return;
      }

      seenTrackIds.add(dto.id);
      const releaseYear = Number(dto.year || raw.year || 0);

      if (releaseYear >= 2026) {
        tier1Trending2026.push(dto);
      } else if (releaseYear === 2025) {
        tier2Trending2025.push(dto);
      } else if (releaseYear >= 2023 || fromCuratedPlaylist) {
        tier3CuratedRecent.push(dto);
      } else {
        tier4ClassicPool.push(dto);
      }
    };

    for (const pl of playlistDetails) {
      if (!pl.ok) continue;
      anyUpstreamSucceeded = true;
      for (const raw of pl.data?.data?.songs || []) {
        pushBhaktiCandidate(raw, true);
      }
    }
    for (const sr of songSearches) {
      if (!sr.ok) continue;
      for (const raw of sr.data?.data?.results || []) {
        pushBhaktiCandidate(raw, false);
      }
    }

    finalTracks = deduplicateResults([
      ...rotateTierDaily(tier1Trending2026, `${dayKey}::${language}::t1`, dayNumber),
      ...rotateTierDaily(tier2Trending2025, `${dayKey}::${language}::t2`, dayNumber),
      ...rotateTierDaily(tier3CuratedRecent, `${dayKey}::${language}::t3`, dayNumber),
      ...rotateTierDaily(tier4ClassicPool, `${dayKey}::${language}::t4`, dayNumber),
    ]);
  } else {
    const queriesByLang: Record<
      'english' | 'hindi' | 'punjabi' | 'haryanvi',
      [string, string, string, string]
    > = {
      english: [
        'latest english songs 2026',
        'trending english songs 2025',
        'top english trending hits',
        'new english pop hits 2025 2026',
      ],
      hindi: [
        'latest hindi bollywood songs 2026',
        'trending hindi songs 2025',
        'trending hindi songs',
        'new hindi songs 2025 2026',
      ],
      punjabi: [
        'latest punjabi songs 2026',
        'trending punjabi songs 2025',
        'trending punjabi hits',
        'new punjabi hits 2025 2026',
      ],
      haryanvi: [
        'new haryanvi songs 2026',
        'trending haryanvi songs 2025',
        'top haryanvi hits',
        'latest haryanvi hits 2025 2026',
      ],
    };

    interface ModulesResponse {
      data?: {
        trending?: { songs?: Array<{ id?: string }> };
        albums?: Array<{ id?: string; type?: string; year?: string }>;
        charts?: Array<{ id?: string; title?: string }>;
      };
    }

    const searchQueries = queriesByLang[language];

    const [modulesRes, playlistSearchRes, ...searchResponses] = await Promise.all([
      fetchDirectJsonResult<ModulesResponse>(`${SAAVN_API_BASE}/modules?language=${language}`, signal),
      fetchDirectJsonResult<{ data?: { results?: Array<{ id?: string; title?: string }> } }>(
        `${SAAVN_API_BASE}/search/playlists?query=${encodeURIComponent(
          `${language} trending 2026`
        )}&page=1&limit=4`,
        signal
      ),
      ...searchQueries.map((q) =>
        fetchDirectJsonResult<{ data?: { results?: SaavnRawSong[] } }>(
          `${SAAVN_API_BASE}/search/songs?query=${encodeURIComponent(q)}&page=1&limit=35`,
          signal
        )
      ),
    ]);

    if (modulesRes.ok || playlistSearchRes.ok || searchResponses.some((r) => r.ok)) {
      anyUpstreamSucceeded = true;
    }

    const modData = modulesRes.ok ? modulesRes.data?.data : undefined;

    const songIds = [
      ...(modData?.trending?.songs || []).map((s) => s.id),
      ...(modData?.albums || []).filter((a) => a.type === 'song').map((a) => a.id),
    ].filter((id): id is string => Boolean(id));

    const albumIds = (modData?.albums || [])
      .filter((a) => a.type === 'album' && (!a.year || Number(a.year) >= 2024))
      .sort((a, b) => Number(b.year || 0) - Number(a.year || 0))
      .map((a) => a.id)
      .filter((id): id is string => Boolean(id))
      .slice(0, 4);

    const chartIdsFromModules = (modData?.charts || [])
      .filter((c) => {
        if (!c.id) return false;
        const title = c.title || '';
        if (/\b(1960s|1970s|1980s|1990s|2000s|2010s|retro|classic|oldies)\b/i.test(title)) {
          return false;
        }
        if (language === 'haryanvi' && /\bhindi\b/i.test(title)) {
          return false;
        }
        return true;
      })
      .map((c) => c.id as string);

    const fallbackChartIds = playlistSearchRes.ok
      ? (playlistSearchRes.data?.data?.results || [])
          .map((p) => p.id)
          .filter((id): id is string => Boolean(id))
      : [];

    const chartIds = Array.from(new Set([...chartIdsFromModules, ...fallbackChartIds])).slice(0, 4);
    const uniqueSongIds = Array.from(new Set(songIds)).slice(0, 25);

    const [songDetailsRes, ...extraDetails] = await Promise.all([
      uniqueSongIds.length > 0
        ? fetchDirectJsonResult<{ data?: SaavnRawSong[] }>(
            `${SAAVN_API_BASE}/songs?id=${encodeURIComponent(uniqueSongIds.join(','))}`,
            signal
          )
        : Promise.resolve(null),
      ...albumIds.map((aid) =>
        fetchDirectJsonResult<{ data?: { songs?: SaavnRawSong[] } }>(
          `${SAAVN_API_BASE}/albums?id=${encodeURIComponent(aid)}`,
          signal
        )
      ),
      ...chartIds.map((cid) =>
        fetchDirectJsonResult<{ data?: { songs?: SaavnRawSong[] } }>(
          `${SAAVN_API_BASE}/playlists?id=${encodeURIComponent(cid)}`,
          signal
        )
      ),
    ]);

    const officialModuleSongs: SaavnRawSong[] = [];
    if (songDetailsRes?.ok && Array.isArray(songDetailsRes.data?.data)) {
      anyUpstreamSucceeded = true;
      officialModuleSongs.push(...songDetailsRes.data.data);
    }
    for (const extra of extraDetails) {
      if (extra.ok && Array.isArray(extra.data?.data?.songs)) {
        anyUpstreamSucceeded = true;
        officialModuleSongs.push(...extra.data.data.songs);
      }
    }

    const tier1New2026Official: OnlineSearchResult[] = [];
    const tier1New2026Search: OnlineSearchResult[] = [];
    const tier2Trending2025: OnlineSearchResult[] = [];
    const tier3OfficialRecent: OnlineSearchResult[] = [];
    const tier4TrendingPool: OnlineSearchResult[] = [];
    const seenTrackIds = new Set<string>();

    const pushCandidate = (raw: SaavnRawSong, isOfficialReleaseFeed: boolean) => {
      if (raw.language && raw.language.toLowerCase() !== language) return;
      const dto = mapSaavnSongDirect(raw);
      if (!dto || seenTrackIds.has(dto.id)) return;
      seenTrackIds.add(dto.id);

      const releaseYear = Number(dto.year || raw.year || 0);
      const looksLikeReuploadCover = /\(\s*202[56]\s*\)\s*$/i.test(dto.title);

      if (releaseYear >= 2026 && !looksLikeReuploadCover) {
        if (isOfficialReleaseFeed) {
          tier1New2026Official.push(dto);
        } else {
          tier1New2026Search.push(dto);
        }
      } else if (releaseYear === 2025 && !looksLikeReuploadCover) {
        tier2Trending2025.push(dto);
      } else if (isOfficialReleaseFeed || releaseYear >= 2024) {
        tier3OfficialRecent.push(dto);
      } else {
        tier4TrendingPool.push(dto);
      }
    };

    for (const raw of officialModuleSongs) {
      pushCandidate(raw, true);
    }
    for (const sr of searchResponses) {
      if (!sr.ok) continue;
      for (const raw of sr.data?.data?.results || []) {
        pushCandidate(raw, false);
      }
    }

    finalTracks = deduplicateResults([
      ...rotateTierDaily(tier1New2026Official, `${dayKey}::${language}::t1a`, dayNumber),
      ...rotateTierDaily(tier1New2026Search, `${dayKey}::${language}::t1b`, dayNumber),
      ...rotateTierDaily(tier2Trending2025, `${dayKey}::${language}::t2`, dayNumber),
      ...rotateTierDaily(tier3OfficialRecent, `${dayKey}::${language}::t3`, dayNumber),
      ...rotateTierDaily(tier4TrendingPool, `${dayKey}::${language}::t4`, dayNumber),
    ]);
  }

  if (finalTracks.length > 0) {
    return finalTracks;
  }

  // Layer 2: Multi-mirror Audius fallback across 3 verified CORS endpoints if JioSaavn yields nothing or is blocked/down
  const audiusQueries: Record<AutoLanguage, [string, string]> = {
    english: ['top english hits 2026', 'pop hits 2025'],
    hindi: ['hindi bollywood hits', 'hindi 2025'],
    punjabi: ['punjabi hits', 'punjabi 2025'],
    haryanvi: ['haryanvi hits', 'haryanvi'],
    'hindi-bhakti': ['bhajan', 'hanuman chalisa'],
    'punjabi-bhakti': ['gurbani', 'shabad'],
  };

  const [primaryQuery, secondaryQuery] = audiusQueries[language];
  const [audiusPrimaryRes, audiusSecondaryRes, audiusTrendingRes] = await Promise.all([
    fetchDirectAudiusJsonResult<{ data?: AudiusTrackRaw[] }>(
      `/v1/tracks/search?query=${encodeURIComponent(primaryQuery)}&app_name=yaarokayaar&limit=40`,
      signal
    ),
    fetchDirectAudiusJsonResult<{ data?: AudiusTrackRaw[] }>(
      `/v1/tracks/search?query=${encodeURIComponent(secondaryQuery)}&app_name=yaarokayaar&limit=30`,
      signal
    ),
    language === 'english'
      ? fetchDirectAudiusJsonResult<{ data?: AudiusTrackRaw[] }>(
          '/v1/tracks/trending?app_name=yaarokayaar&limit=35',
          signal
        )
      : Promise.resolve({ ok: false as const }),
  ]);

  if (audiusPrimaryRes.ok || audiusSecondaryRes.ok || audiusTrendingRes.ok) {
    anyUpstreamSucceeded = true;
  }

  const audiusRows: OnlineSearchResult[] = [
    ...(audiusPrimaryRes.ok && Array.isArray(audiusPrimaryRes.data?.data)
      ? mapAudiusDirectResults(audiusPrimaryRes.data.data, audiusPrimaryRes.base)
      : []),
    ...(audiusSecondaryRes.ok && Array.isArray(audiusSecondaryRes.data?.data)
      ? mapAudiusDirectResults(audiusSecondaryRes.data.data, audiusSecondaryRes.base)
      : []),
    ...(audiusTrendingRes.ok && Array.isArray(audiusTrendingRes.data?.data)
      ? mapAudiusDirectResults(audiusTrendingRes.data.data, audiusTrendingRes.base)
      : []),
  ];

  const dedupedAudius = rotateTierDaily(
    deduplicateResults(audiusRows),
    `${dayKey}::${language}::audius`,
    dayNumber
  );

  if (dedupedAudius.length > 0) {
    return dedupedAudius;
  }

  // Layer 3: CORS-enabled Archive.org MP3 catalog fallback (ensures Bhakti/regional audio works even if both Saavn & Audius fail)
  const archiveFallback = await fetchDirectArchiveAutoFallback(language, dayKey, dayNumber, signal);
  if (archiveFallback.ok) {
    anyUpstreamSucceeded = true;
    if (archiveFallback.results.length > 0) {
      return archiveFallback.results;
    }
  }

  if (!anyUpstreamSucceeded) {
    throw new Error('Unable to reach live AUTO music services');
  }

  return [];
}

export async function fetchServerLocalLibrary(): Promise<Track[]> {
  try {
    const res = await fetchBackendJson<{ tracks?: Track[] }>('./api/local-mp3s', {
      timeoutMs: 4500,
      maxRetries: 1,
    });
    if (!res.ok || !Array.isArray(res.data.tracks)) return [];
    return res.data.tracks.map((item) => ({
      ...item,
      duration: item.duration || 0,
      source: 'local' as const,
      streamKind: 'Local MP3' as const,
      streamUrl: resolvePlayableStreamUrl(item.streamUrl),
      addedAt: Date.now(),
    }));
  } catch {
    return [];
  }
}

export async function fetchOnlineCatalog(
  term: string,
  signal?: AbortSignal
): Promise<OnlineSearchResult[]> {
  const trimmed = term.trim();
  const cacheKey = trimmed
    ? `online-search-v2::${trimmed.toLowerCase()}`
    : 'online-new-releases-v2';
  const ttlMs = trimmed ? 5 * 60 * 1000 : 10 * 60 * 1000;

  return smartCachedTask<OnlineSearchResult[]>(
    {
      cacheKey,
      ttlMs,
      staleTtlMs: 2 * 60 * 60 * 1000,
      persist: true,
      signal,
    },
    async () => {
      const backendPath = trimmed
        ? `./api/online/search?q=${encodeURIComponent(trimmed)}`
        : './api/online/new-releases';
      const backend = await fetchBackendJson<{ results?: OnlineSearchResult[] }>(backendPath, {
        timeoutMs: 9000,
        maxRetries: 2,
      });

      if (backend.ok && Array.isArray(backend.data.results)) {
        const parsedBackend = normalizeOnlineSearchResults(backend.data.results);
        if (parsedBackend.length > 0 || !backend.ok) {
          return deduplicateResults(parsedBackend);
        }
      }

      // Direct CORS-enabled JioSaavn + Audius fallback for static hosting (GitHub Pages) or backend outage
      if (!trimmed) {
        const [latest2026Res, modulesTrendingRes, audiusTrendingRes] = await Promise.all([
          fetchDirectJsonResult<{ data?: { results?: SaavnRawSong[] } }>(
            `${SAAVN_API_BASE}/search/songs?query=${encodeURIComponent(
              '2026 new hits'
            )}&page=1&limit=40`,
            signal
          ),
          fetchDirectJsonResult<{ data?: { trending?: { songs?: SaavnRawSong[] } } }>(
            `${SAAVN_API_BASE}/modules?language=hindi,english,punjabi`,
            signal
          ),
          fetchDirectAudiusJsonResult<{ data?: AudiusTrackRaw[] }>(
            '/v1/tracks/trending?app_name=yaarokayaar&limit=35',
            signal
          ),
        ]);

        const anyOk =
          latest2026Res.ok || modulesTrendingRes.ok || audiusTrendingRes.ok || backend.ok;
        if (!anyOk) {
          throw new Error('Unable to reach online music catalog');
        }

        const saavnTracks: OnlineSearchResult[] = [];
        if (modulesTrendingRes.ok) {
          for (const raw of modulesTrendingRes.data?.data?.trending?.songs || []) {
            const dto = mapSaavnSongDirect(raw);
            if (dto) saavnTracks.push(dto);
          }
        }
        if (latest2026Res.ok) {
          for (const raw of latest2026Res.data?.data?.results || []) {
            const dto = mapSaavnSongDirect(raw);
            if (dto) saavnTracks.push(dto);
          }
        }
        const audiusTracks = audiusTrendingRes.ok
          ? mapAudiusDirectResults(
              Array.isArray(audiusTrendingRes.data?.data) ? audiusTrendingRes.data.data : [],
              audiusTrendingRes.base
            )
          : [];

        return deduplicateResults(
          normalizeOnlineSearchResults([...saavnTracks, ...audiusTracks])
        );
      }

      const [saavnSearch, audiusSearchRes] = await Promise.all([
        fetchDirectSaavnSearch(trimmed, signal),
        fetchDirectAudiusJsonResult<{ data?: AudiusTrackRaw[] }>(
          `/v1/tracks/search?query=${encodeURIComponent(
            trimmed
          )}&app_name=yaarokayaar&limit=50`,
          signal
        ),
      ]);

      const anySearchOk = saavnSearch.ok || audiusSearchRes.ok || backend.ok;
      if (!anySearchOk) {
        throw new Error('Unable to reach online music catalog');
      }

      const saavnResults = saavnSearch.results;
      const audiusResults = audiusSearchRes.ok
        ? mapAudiusDirectResults(
            Array.isArray(audiusSearchRes.data?.data) ? audiusSearchRes.data.data : [],
            audiusSearchRes.base
          )
        : [];

      // Interleave mainstream catalog results with independent tracks just like dev server
      const interleaved: OnlineSearchResult[] = [];
      const maxLen = Math.max(saavnResults.length, audiusResults.length);
      for (let i = 0; i < maxLen; i += 1) {
        if (i < saavnResults.length) interleaved.push(saavnResults[i]);
        if (i < audiusResults.length) interleaved.push(audiusResults[i]);
      }

      return deduplicateResults(normalizeOnlineSearchResults(interleaved));
    },
    (list) => list.length > 0
  );
}

export async function fetchAutoLanguagePlaylist(
  language: AutoLanguage,
  dayKey: string,
  forceRefresh = false,
  signal?: AbortSignal
): Promise<OnlineSearchResult[]> {
  pruneStaleAutoCaches(dayKey);

  return smartCachedTask<OnlineSearchResult[]>(
    {
      cacheKey: `${AUTO_CACHE_PREFIX}${language}::${dayKey}`,
      ttlMs: 30 * 60 * 1000,
      staleTtlMs: 24 * 60 * 60 * 1000,
      persist: true,
      forceRefresh,
      signal,
    },
    async (taskSignal) => {
      const backend = await fetchBackendJson<{ results?: OnlineSearchResult[] }>(
        `./api/online/trending?language=${encodeURIComponent(language)}&date=${encodeURIComponent(
          dayKey
        )}`,
        { timeoutMs: 4500, maxRetries: 0, signal: taskSignal }
      );

      if (backend.ok && Array.isArray(backend.data.results)) {
        const normalizedBackend = normalizeOnlineSearchResults(backend.data.results);
        if (normalizedBackend.length > 0) {
          return deduplicateResults(normalizedBackend);
        }
      }

      return fetchDirectAutoLanguagePlaylist(language, dayKey, taskSignal);
    },
    (list) => list.length > 0
  );
}

export interface LyricsLookupPayload {
  syncedLyrics: string | null;
  plainLyrics: string | null;
  duration?: number | null;
}

export interface FetchLyricsOptions {
  trackId?: string;
  fileName?: string;
  album?: string;
  source?: 'local' | 'online';
  forceRefresh?: boolean;
}

const GENERIC_LOCAL_ARTISTS = new Set([
  'local library',
  'local storage',
  'device storage',
  'unknown artist',
  'unknown',
  'independent artist',
  'various artists',
  'various',
  'music',
  'songs',
  'audio',
  'downloads',
  'download',
  'my music',
]);

const PLACEHOLDER_LOCAL_TITLE_PATTERN =
  /^(?:track|song|audio|music|untitled|unknown|recording|voice|file|clip|aud|rec)[\s._-]*\d*$/i;

const MP3_SITE_NOISE_PATTERN =
  /\b(?:pagalworld|pagalnew|pagalfree|pendujatt|mr-?jatt|djpunjab|djyoungster|djjohal|riskyjatt|jattfm|mymp3song|songspk|downloadming|wapking|raagsong|webmusic|naasongs|sensongs|masstamilan|isaimini|tamilrockers|mp3tau|mp3juices|mp3khan|mp3quack|ytmp3|y2mate|spotidown|bhaktigana|bhajanmp3|vipmarathi|khatushyam)\b(?:\.[a-z0-9.]+)?/gi;

function cleanLyricsQueryPart(text: string): string {
  return decodeHtmlEntities(text)
    .replace(/\.(mp3|m4a|mp4|aac|wav|ogg|flac|wma)$/i, '')
    .replace(
      /\((?:\s*(?:from|feat\.?|ft\.?|featuring|with)\s+[^)]*|\s*[^)]*(?:mp3|kbps|video|audio|lyrical|cover|remix|live|version|extended|radio\s*edit|hd|4k|sped\s*up|slowed|reverb|nightcore|lofi|lo-fi|bass\s*boost|8d|dj\s*mix|mashup|edit|devotional|pagalworld|pendujatt|mr-?jatt|djpunjab|songspk|downloadming|mymp3song|webmusic|naasongs|masstamilan|isaimini|\.[a-z]{2,4})[^)]*)\)/gi,
      ''
    )
    .replace(
      /\[(?:\s*(?:from|feat\.?|ft\.?|featuring)\s+[^\]]*|\s*[^\]]*(?:mp3|kbps|video|audio|rmx|remix|official|hd|sped\s*up|slowed|reverb|nightcore|lofi|bass\s*boost|8d|dj|pagalworld|pendujatt|mr-?jatt|djpunjab|songspk|downloadming|mymp3song|\.[a-z]{2,4})[^\]]*)\]/gi,
      ''
    )
    .replace(MP3_SITE_NOISE_PATTERN, '')
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '')
    .replace(/\b(128|192|256|320)\s*kbps\b/gi, '')
    .replace(
      /\s*-\s*(?:from\s+["“].*?["”]|extended\s+version|zee\s+music\s+devotional|t-series\s+bhakti.*|official\s+(?:video|audio).*)$/gi,
      ''
    )
    .replace(
      /\b(sped\s*up|slowed\s*\+?\s*reverb|nightcore|bass\s*boosted|full\s*video|official\s*(?:music\s*)?(?:video|audio)|title\s*track|lyrical|full\s*song)\b/gi,
      ''
    )
    .replace(/[|_]+/g, ' ')
    .replace(/^\s*(?:track\s*)?\d{1,3}\s*[-._)]\s+(?=[a-z0-9\u0900-\u097F\u0A00-\u0A7F])/i, '')
    .replace(/\s+/g, ' ')
    .replace(/^[-–—.\s]+|[-–—.\s]+$/g, '')
    .trim();
}

function isJunkArtistLabel(value: string): boolean {
  const lower = value.trim().toLowerCase();
  if (!lower) return true;
  if (GENERIC_LOCAL_ARTISTS.has(lower)) return true;
  if (/^\d{1,3}$/.test(lower)) return true;
  if (/\.(com|in|net|org|pk|se|sb|cc|info|vip|me|xyz|fm)$/i.test(lower)) return true;
  return false;
}

function extractLyricsSearchMetadata(
  title: string,
  artist: string,
  options: FetchLyricsOptions
): {
  cleanTitle: string;
  cleanArtist: string;
  primaryArtist: string;
  albumHint: string;
} {
  let cleanTitle = cleanLyricsQueryPart(title);
  const cleanedFileName = options.fileName ? cleanLyricsQueryPart(options.fileName) : '';
  if (
    (!cleanTitle || PLACEHOLDER_LOCAL_TITLE_PATTERN.test(cleanTitle)) &&
    cleanedFileName &&
    !PLACEHOLDER_LOCAL_TITLE_PATTERN.test(cleanedFileName)
  ) {
    cleanTitle = cleanedFileName;
  }

  let cleanArtist = cleanLyricsQueryPart(artist);
  if (isJunkArtistLabel(cleanArtist)) {
    cleanArtist = '';
  }

  if (!cleanArtist && cleanTitle.includes(' - ')) {
    const [maybeArtist, ...rest] = cleanTitle.split(' - ');
    const left = (maybeArtist || '').trim();
    const right = rest.join(' - ').trim();
    if (left && right && !isJunkArtistLabel(left) && left.length <= 45) {
      cleanArtist = left;
      cleanTitle = right;
    } else if (right && (!left || isJunkArtistLabel(left))) {
      cleanTitle = right;
    }
  }

  const rawAlbum = options.album ? cleanLyricsQueryPart(options.album) : '';
  const albumHint =
    rawAlbum && !GENERIC_LOCAL_ARTISTS.has(rawAlbum.toLowerCase()) ? rawAlbum : '';

  if ((!cleanTitle || PLACEHOLDER_LOCAL_TITLE_PATTERN.test(cleanTitle)) && albumHint) {
    cleanTitle = albumHint;
  }

  const primaryArtist = cleanArtist
    ? cleanArtist.split(/,|&|\bfeat\.?\b|\bft\.?\b/i)[0].trim()
    : '';

  return { cleanTitle, cleanArtist, primaryArtist, albumHint };
}

function formatPlainLyricsLines(raw: string): string | null {
  const normalized = decodeHtmlEntities(raw)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?[^>]+>/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!normalized) return null;
  if (normalized.split('\n').length < 3) {
    return normalized
      .replace(/\s{2,}/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  return normalized.replace(/\n{3,}/g, '\n\n').trim();
}

const LYRICS_CORS_PROXIES: Array<(targetUrl: string) => string> = [
  (url) => `https://corsproxy.io/?url=${encodeURIComponent(url)}`,
  (url) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
  (url) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
  (url) => `https://api.cors.lol/?url=${encodeURIComponent(url)}`,
];

async function parseJsonIfValid<T>(res: Response): Promise<{ ok: true; data: T } | { ok: false }> {
  try {
    const text = await res.text();
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('<')) {
      return { ok: false };
    }
    return { ok: true, data: JSON.parse(trimmed) as T };
  } catch {
    return { ok: false };
  }
}

async function fetchJsonWithCorsFallback<T>(
  url: string,
  signal?: AbortSignal,
  timeoutMs = 6000,
  maxRetries = 1
): Promise<{ ok: true; data: T; responded: true } | { ok: false; status?: number; responded: boolean }> {
  let responded = false;
  let lastStatus: number | undefined;

  try {
    const directRes = await fetchWithRetry(url, {
      timeoutMs,
      maxRetries,
      signal,
      mode: 'cors',
      credentials: 'omit',
    });
    lastStatus = directRes.status;
    if (directRes.status === 404) {
      return { ok: false, status: 404, responded: true };
    }
    if (directRes.ok) {
      const parsed = await parseJsonIfValid<T>(directRes);
      if (parsed.ok) {
        return { ok: true, data: parsed.data, responded: true };
      }
    } else if (directRes.status < 500 && directRes.status !== 403 && directRes.status !== 429) {
      responded = true;
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  // CORS proxy fallback chain if direct cross-origin request was blocked or errored
  for (const buildProxyUrl of LYRICS_CORS_PROXIES) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    try {
      const proxyRes = await fetchWithRetry(buildProxyUrl(url), {
        timeoutMs: Math.min(6500, timeoutMs + 1000),
        maxRetries: 0,
        signal,
        mode: 'cors',
        credentials: 'omit',
      });
      if (proxyRes.status === 404) {
        return { ok: false, status: 404, responded: true };
      }
      if (!proxyRes.ok) continue;
      const parsed = await parseJsonIfValid<T>(proxyRes);
      if (parsed.ok) {
        return { ok: true, data: parsed.data, responded: true };
      }
    } catch (err) {
      if (signal?.aborted) throw err;
    }
  }

  return { ok: false, status: lastStatus, responded };
}

function scoreTitleSimilarity(candidateTitle: string, targetTitle: string): number {
  const clean = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\u0900-\u097F\u0A00-\u0A7F\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const a = clean(candidateTitle);
  const b = clean(targetTitle);
  if (!a || !b) return 0;
  if (a === b) return 40;
  if (a.includes(b) || b.includes(a)) return 25;
  const wordsB = new Set(b.split(' ').filter((w) => w.length > 1));
  const wordsA = a.split(' ').filter((w) => w.length > 1);
  if (wordsB.size === 0 || wordsA.length === 0) return 0;
  let overlap = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) overlap += 1;
  }
  return Math.round((overlap / Math.max(wordsB.size, wordsA.length)) * 20);
}

export async function fetchTrackLyrics(
  title: string,
  artist: string,
  duration: number,
  signal?: AbortSignal,
  options: FetchLyricsOptions = {}
): Promise<LyricsLookupPayload> {
  const { trackId, fileName = '', album = '', source, forceRefresh = false } = options;
  const normKey = `lyrics-v3::${(trackId || '').trim().toLowerCase()}::${title
    .trim()
    .toLowerCase()}::${artist.trim().toLowerCase()}::${fileName
    .trim()
    .toLowerCase()}::${album.trim().toLowerCase()}::${Math.round(duration || 0)}`;

  return smartCachedTask<LyricsLookupPayload>(
    {
      cacheKey: normKey,
      ttlMs: 7 * 24 * 60 * 60 * 1000,
      staleTtlMs: 30 * 24 * 60 * 60 * 1000,
      persist: true,
      forceRefresh,
      signal,
    },
    async (taskSignal) => {
      const params = new URLSearchParams({
        title,
        artist,
        duration: String(Math.round(duration || 0)),
      });
      if (trackId) {
        params.set('trackId', trackId);
      }

      const backend = await fetchBackendJson<LyricsLookupPayload>(
        `./api/lyrics?${params.toString()}`,
        { timeoutMs: 4500, maxRetries: 0, signal: taskSignal }
      );

      if (backend.ok && (backend.data.syncedLyrics || backend.data.plainLyrics)) {
        return {
          syncedLyrics: backend.data.syncedLyrics || null,
          plainLyrics: backend.data.plainLyrics || null,
          duration: typeof backend.data.duration === 'number' ? backend.data.duration : null,
        };
      }

      const { cleanTitle, primaryArtist, albumHint } = extractLyricsSearchMetadata(
        title,
        artist,
        options
      );

      if (!cleanTitle) {
        return { syncedLyrics: null, plainLyrics: null, duration: null };
      }

      interface LrcRecord {
        trackName?: string;
        artistName?: string;
        duration?: number;
        instrumental?: boolean;
        syncedLyrics?: string | null;
        plainLyrics?: string | null;
      }

      let anyProviderResponded = backend.ok;

      const pickBestLrcCandidate = (
        rows: LrcRecord[],
        expectedTitle: string,
        expectedArtist: string
      ): LrcRecord | null => {
        const candidates = rows.filter(
          (r) => !r.instrumental && (r.syncedLyrics || r.plainLyrics)
        );
        if (candidates.length === 0) return null;

        const scored = candidates.map((rec) => {
          let score = rec.syncedLyrics ? 50 : 10;
          score += scoreTitleSimilarity(rec.trackName || '', expectedTitle);
          if (expectedArtist) {
            score += Math.round(
              scoreTitleSimilarity(rec.artistName || '', expectedArtist) * 0.75
            );
          }
          if (duration > 0 && rec.duration && rec.duration > 0) {
            const diff = Math.abs(rec.duration - duration);
            if (diff <= 5) score += 24;
            else if (diff <= 15) score += 14;
            else if (diff <= 30) score += 4;
            else if (diff > 45) score -= 18;
          }
          return { rec, score };
        });

        scored.sort((a, b) => b.score - a.score);
        return scored[0]?.rec || null;
      };

      const queryLrclib = async (
        targetTitle: string,
        targetArtist: string
      ): Promise<LyricsLookupPayload | null> => {
        if (!targetTitle) return null;

        if (targetArtist) {
          const getParams = new URLSearchParams({
            track_name: targetTitle,
            artist_name: targetArtist,
          });
          if (duration > 0) {
            getParams.set('duration', String(Math.round(duration)));
          }
          const exactRes = await fetchJsonWithCorsFallback<LrcRecord>(
            `https://lrclib.net/api/get?${getParams.toString()}`,
            taskSignal,
            5500,
            1
          );
          if (exactRes.responded) anyProviderResponded = true;
          if (
            exactRes.ok &&
            !exactRes.data.instrumental &&
            (exactRes.data.syncedLyrics || exactRes.data.plainLyrics)
          ) {
            return {
              syncedLyrics: exactRes.data.syncedLyrics || null,
              plainLyrics: exactRes.data.plainLyrics || null,
              duration:
                typeof exactRes.data.duration === 'number' ? exactRes.data.duration : null,
            };
          }
        }

        const lrclibUrls: string[] = [];
        if (targetArtist) {
          lrclibUrls.push(
            `https://lrclib.net/api/search?track_name=${encodeURIComponent(
              targetTitle
            )}&artist_name=${encodeURIComponent(targetArtist)}`
          );
          lrclibUrls.push(
            `https://lrclib.net/api/search?q=${encodeURIComponent(`${targetTitle} ${targetArtist}`)}`
          );
        } else if (albumHint && albumHint.toLowerCase() !== targetTitle.toLowerCase()) {
          lrclibUrls.push(
            `https://lrclib.net/api/search?q=${encodeURIComponent(`${targetTitle} ${albumHint}`)}`
          );
        }
        lrclibUrls.push(`https://lrclib.net/api/search?q=${encodeURIComponent(targetTitle)}`);

        const lrclibResults = await Promise.all(
          lrclibUrls.map(async (url) => {
            const res = await fetchJsonWithCorsFallback<LrcRecord[]>(url, taskSignal, 6500, 1);
            if (res.responded) anyProviderResponded = true;
            if (!res.ok || !Array.isArray(res.data)) return null;
            return pickBestLrcCandidate(res.data, targetTitle, targetArtist);
          })
        );

        const bestSynced = lrclibResults.find((r) => Boolean(r?.syncedLyrics));
        if (bestSynced) {
          return {
            syncedLyrics: bestSynced.syncedLyrics || null,
            plainLyrics: bestSynced.plainLyrics || null,
            duration: typeof bestSynced.duration === 'number' ? bestSynced.duration : null,
          };
        }

        const bestPlain = lrclibResults.find((r) => Boolean(r?.plainLyrics));
        if (bestPlain) {
          return {
            syncedLyrics: null,
            plainLyrics: bestPlain.plainLyrics || null,
            duration: typeof bestPlain.duration === 'number' ? bestPlain.duration : null,
          };
        }

        return null;
      };

      // Step 1 & 2: LRCLIB exact + search with CORS proxy fallback
      const initialLrc = await queryLrclib(cleanTitle, primaryArtist);
      if (initialLrc?.syncedLyrics) {
        return initialLrc;
      }

      // Step 3: Resolve canonical song & artist metadata via JioSaavn + iTunes when local MP3
      // tags are missing/messy, then re-query LRCLIB for accurate synced lyrics
      let resolvedArtist = primaryArtist;
      let resolvedTitle = cleanTitle;

      interface SaavnLyricsSearchItem {
        id?: string;
        name?: string;
        title?: string;
        primaryArtists?: string;
        artists?: { primary?: Array<{ name?: string }> };
        hasLyrics?: string | boolean;
      }

      const tryFetchSaavnLyricsById = async (saavnSongId: string): Promise<string | null> => {
        if (!saavnSongId) return null;
        const res = await fetchJsonWithCorsFallback<{ data?: { lyrics?: string } }>(
          `${SAAVN_API_BASE}/lyrics?id=${encodeURIComponent(saavnSongId)}`,
          taskSignal,
          6500,
          1
        );
        if (res.responded) anyProviderResponded = true;
        if (res.ok && typeof res.data?.data?.lyrics === 'string') {
          return formatPlainLyricsLines(res.data.data.lyrics);
        }
        return null;
      };

      const directSaavnId =
        trackId && trackId.startsWith('saavn-') ? trackId.slice('saavn-'.length).trim() : '';

      let saavnMatchWithLyricsId: string | undefined;

      if (!directSaavnId && (source === 'local' || !primaryArtist || !initialLrc)) {
        const searchQueries = Array.from(
          new Set(
            [
              [cleanTitle, primaryArtist].filter(Boolean).join(' ').trim(),
              albumHint && albumHint.toLowerCase() !== cleanTitle.toLowerCase()
                ? `${cleanTitle} ${albumHint}`.trim()
                : '',
              cleanTitle,
            ].filter(Boolean)
          )
        );

        const [saavnRes, itunesRes] = await Promise.all([
          fetchJsonWithCorsFallback<{ data?: { results?: SaavnLyricsSearchItem[] } }>(
            `${SAAVN_API_BASE}/search/songs?query=${encodeURIComponent(searchQueries[0])}&page=1&limit=5`,
            taskSignal,
            6000,
            1
          ),
          source === 'local' || !primaryArtist
            ? fetchJsonWithCorsFallback<{
                results?: Array<{ trackName?: string; artistName?: string }>;
              }>(
                `https://itunes.apple.com/search?term=${encodeURIComponent(
                  searchQueries[0]
                )}&media=music&entity=song&limit=3`,
                taskSignal,
                5500,
                0
              )
            : Promise.resolve({ ok: false as const, responded: false }),
        ]);

        if (saavnRes.responded) anyProviderResponded = true;
        if (itunesRes.responded) anyProviderResponded = true;

        let saavnRows = saavnRes.ok ? saavnRes.data?.data?.results || [] : [];
        if (saavnRows.length === 0 && searchQueries.length > 1) {
          const fallbackSaavn = await fetchJsonWithCorsFallback<{
            data?: { results?: SaavnLyricsSearchItem[] };
          }>(
            `${SAAVN_API_BASE}/search/songs?query=${encodeURIComponent(cleanTitle)}&page=1&limit=5`,
            taskSignal,
            6000,
            0
          );
          if (fallbackSaavn.responded) anyProviderResponded = true;
          if (fallbackSaavn.ok) {
            saavnRows = fallbackSaavn.data?.data?.results || [];
          }
        }

        const saavnLyricsHit = saavnRows.find(
          (r) => r.id && (r.hasLyrics === 'true' || r.hasLyrics === true)
        );
        if (saavnLyricsHit?.id) {
          saavnMatchWithLyricsId = saavnLyricsHit.id;
        }

        const canonicalSaavn = saavnLyricsHit || saavnRows[0];
        const saavnArtist =
          canonicalSaavn?.artists?.primary
            ?.map((a) => a.name)
            .filter(Boolean)[0] ||
          canonicalSaavn?.primaryArtists?.split(',')[0]?.trim() ||
          '';
        const saavnTitle = cleanLyricsQueryPart(
          canonicalSaavn?.name || canonicalSaavn?.title || ''
        );

        const itunesHit = itunesRes.ok ? itunesRes.data?.results?.[0] : undefined;
        const itunesArtist = itunesHit?.artistName?.split(/,|&/)[0]?.trim() || '';
        const itunesTitle = cleanLyricsQueryPart(itunesHit?.trackName || '');

        if (!resolvedArtist || source === 'local') {
          if (saavnArtist && !isJunkArtistLabel(saavnArtist)) {
            resolvedArtist = saavnArtist;
            if (saavnTitle) resolvedTitle = saavnTitle;
          } else if (itunesArtist && !isJunkArtistLabel(itunesArtist)) {
            resolvedArtist = itunesArtist;
            if (itunesTitle) resolvedTitle = itunesTitle;
          }
        }

        // Re-query LRCLIB with newly discovered artist/title if it improves on our initial query
        if (
          resolvedArtist &&
          (resolvedArtist.toLowerCase() !== primaryArtist.toLowerCase() ||
            resolvedTitle.toLowerCase() !== cleanTitle.toLowerCase())
        ) {
          const enrichedLrc = await queryLrclib(resolvedTitle, resolvedArtist);
          if (enrichedLrc?.syncedLyrics) {
            return enrichedLrc;
          }
          if (!initialLrc && enrichedLrc?.plainLyrics) {
            return enrichedLrc;
          }
        }
      }

      if (initialLrc?.plainLyrics) {
        return initialLrc;
      }

      // Step 4: JioSaavn Lyrics endpoint (direct ID or matched search result)
      const saavnIdToFetch = directSaavnId || saavnMatchWithLyricsId;
      if (saavnIdToFetch) {
        const saavnLyrics = await tryFetchSaavnLyricsById(saavnIdToFetch);
        if (saavnLyrics) {
          return {
            syncedLyrics: null,
            plainLyrics: saavnLyrics,
            duration: duration > 0 ? Math.round(duration) : null,
          };
        }
      }

      // Step 5: Lyrics.ovh backup provider for plain lyrics (using original or enriched artist)
      const ovhArtist = resolvedArtist || primaryArtist;
      const ovhTitle = resolvedTitle || cleanTitle;
      if (ovhArtist && ovhTitle) {
        const ovhRes = await fetchJsonWithCorsFallback<{ lyrics?: string }>(
          `https://api.lyrics.ovh/v1/${encodeURIComponent(ovhArtist)}/${encodeURIComponent(
            ovhTitle
          )}`,
          taskSignal,
          6500,
          1
        );
        if (ovhRes.responded) anyProviderResponded = true;
        if (ovhRes.ok && typeof ovhRes.data?.lyrics === 'string') {
          const formatted = formatPlainLyricsLines(ovhRes.data.lyrics);
          if (formatted) {
            return {
              syncedLyrics: null,
              plainLyrics: formatted,
              duration: duration > 0 ? Math.round(duration) : null,
            };
          }
        }
      }

      if (!anyProviderResponded) {
        throw new Error('Unable to reach live lyrics services');
      }

      return { syncedLyrics: null, plainLyrics: null, duration: null };
    },
    (payload) => Boolean(payload.syncedLyrics || payload.plainLyrics)
  );
}

export interface ArtworkLookupPayload {
  artworkUrl: string | null;
  matchedTitle?: string;
  matchedArtist?: string;
  matchedAlbum?: string | null;
}

export async function fetchTrackArtwork(track: Track): Promise<ArtworkLookupPayload> {
  const cacheKey = `artwork::${track.title.trim().toLowerCase()}::${track.artist
    .trim()
    .toLowerCase()}`;

  return smartCachedTask<ArtworkLookupPayload>(
    {
      cacheKey,
      ttlMs: 7 * 24 * 60 * 60 * 1000,
      staleTtlMs: 30 * 24 * 60 * 60 * 1000,
      persist: true,
    },
    async () => {
      const params = new URLSearchParams({
        title: track.title,
        artist: track.artist,
        album: track.album,
      });
      if (track.lyrics) {
        params.set('lyrics', track.lyrics.slice(0, 600));
      }

      const backend = await fetchBackendJson<ArtworkLookupPayload>(
        `./api/artwork?${params.toString()}`,
        { timeoutMs: 7500, maxRetries: 1 }
      );
      if (backend.ok) {
        return backend.data;
      }

      // Direct CORS iTunes + JioSaavn + Audius artwork fallback for static hosting
      const term = `${track.title} ${
        ['local library', 'unknown artist', 'independent artist'].includes(track.artist.toLowerCase())
          ? ''
          : track.artist
      }`.trim();
      if (!term) return { artworkUrl: null };

      const [itunesData, saavnData, audiusData] = await Promise.all([
        fetchDirectJson<{
          results?: Array<{
            trackName?: string;
            artistName?: string;
            collectionName?: string;
            artworkUrl100?: string;
          }>;
        }>(
          `https://itunes.apple.com/search?term=${encodeURIComponent(
            term
          )}&media=music&entity=song&limit=4`
        ),
        fetchDirectJson<{ data?: { results?: SaavnRawSong[] } }>(
          `${SAAVN_API_BASE}/search/songs?query=${encodeURIComponent(term)}&page=1&limit=4`
        ),
        fetchDirectJson<{ data?: AudiusTrackRaw[] }>(
          `https://discoveryprovider.audius.co/v1/tracks/search?query=${encodeURIComponent(
            term
          )}&app_name=yaarokayaar&limit=4`
        ),
      ]);

      const itunesHit = itunesData?.results?.find((r) => r.artworkUrl100 && r.trackName);
      if (itunesHit?.artworkUrl100) {
        return {
          artworkUrl: itunesHit.artworkUrl100.replace(/\/\d+x\d+bb\./i, '/600x600bb.'),
          matchedTitle: itunesHit.trackName,
          matchedArtist: itunesHit.artistName,
          matchedAlbum: itunesHit.collectionName || null,
        };
      }

      const saavnHit = (saavnData?.data?.results || [])
        .map(mapSaavnSongDirect)
        .find((s): s is OnlineSearchResult => Boolean(s?.artworkUrl));
      if (saavnHit?.artworkUrl) {
        return {
          artworkUrl: saavnHit.artworkUrl,
          matchedTitle: saavnHit.title,
          matchedArtist: saavnHit.artist,
          matchedAlbum: saavnHit.album || null,
        };
      }

      const audiusHit = (audiusData?.data || []).find(
        (r) => r.artwork?.['480x480'] || r.artwork?.['150x150']
      );
      if (audiusHit) {
        return {
          artworkUrl: audiusHit.artwork?.['480x480'] || audiusHit.artwork?.['150x150'] || null,
          matchedTitle: audiusHit.title,
          matchedArtist: audiusHit.user?.name,
          matchedAlbum: audiusHit.genre || null,
        };
      }

      return { artworkUrl: null };
    },
    (payload) => Boolean(payload.artworkUrl)
  );
}

const DOWNLOAD_CORS_PROXIES: Array<(targetUrl: string) => string> = [
  (url) => `https://api.allorigins.win/raw?url=${encodeURIComponent(url)}`,
  (url) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(url)}`,
  (url) => `https://cors.eu.org/${url}`,
];

function getConfiguredCorsProxyBuilders(): Array<(targetUrl: string) => string> {
  const builders: Array<(targetUrl: string) => string> = [];
  try {
    const customBase =
      (typeof localStorage !== 'undefined' && localStorage.getItem('yky_cors_proxy_url')) || '';
    const trimmed = customBase.trim();
    if (trimmed && (trimmed.startsWith('https://') || trimmed.startsWith('http://'))) {
      builders.push((url) =>
        trimmed.includes('{url}')
          ? trimmed.replace('{url}', encodeURIComponent(url))
          : `${trimmed}${trimmed.includes('?') ? '&' : '?'}url=${encodeURIComponent(url)}`
      );
    }
  } catch {
    // Ignore storage read errors
  }
  return [...builders, ...DOWNLOAD_CORS_PROXIES];
}

async function fetchViaAllOriginsJsonWrapper(
  targetUrl: string,
  timeoutMs: number
): Promise<Blob | null> {
  try {
    const res = await fetchWithRetry(
      `https://api.allorigins.win/get?url=${encodeURIComponent(targetUrl)}`,
      { timeoutMs, maxRetries: 0, mode: 'cors', credentials: 'omit' }
    );
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      contents?: string;
      status?: { http_code?: number };
    };
    if (
      typeof payload?.contents === 'string' &&
      payload.contents.startsWith('data:') &&
      payload.contents.includes(';base64,')
    ) {
      const dataRes = await fetch(payload.contents);
      const blob = await dataRes.blob();
      if (blob.size > 2048) return blob;
    }
  } catch {
    // Ignore wrapper fallback error
  }
  return null;
}

async function isValidDownloadedAudioBlob(res: Response, blob: Blob): Promise<boolean> {
  if (blob.size <= 2048) return false;
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (
    contentType.includes('text/html') ||
    contentType.includes('application/json') ||
    contentType.includes('text/plain') ||
    contentType.includes('application/xml')
  ) {
    return false;
  }

  // Guard against proxies returning HTML challenge or JSON error pages with generic octet-stream type
  const headText = new TextDecoder('utf-8', { fatal: false })
    .decode(new Uint8Array(await blob.slice(0, 64).arrayBuffer()))
    .trimStart()
    .toLowerCase();
  if (
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.startsWith('<?xml') ||
    headText.startsWith('{"error') ||
    headText.startsWith('{"status')
  ) {
    return false;
  }

  return true;
}

async function fetchFreshSaavnDownloadUrls(saavnTrackId: string): Promise<string[]> {
  try {
    const cleanId = saavnTrackId.replace(/^saavn-/, '').trim();
    if (!cleanId) return [];
    const res = await fetchWithRetry(
      `${SAAVN_API_BASE}/songs?id=${encodeURIComponent(cleanId)}`,
      { timeoutMs: 8000, maxRetries: 1, mode: 'cors', credentials: 'omit' }
    );
    if (!res.ok) return [];
    const data = (await res.json()) as {
      data?: Array<{ downloadUrl?: Array<{ link?: string; url?: string }> }>;
    };
    const links = data?.data?.[0]?.downloadUrl || [];
    return links
      .map((item) => upgradeToHttps(item.link || item.url))
      .filter((u): u is string => Boolean(u && isAllowedSaavnAudioUrl(u)))
      .reverse();
  } catch {
    return [];
  }
}

/**
 * Downloads an online audio stream on static hosting (e.g. GitHub Pages) by trying:
 * 1) Direct CORS fetch across primary CDN & Audius mirrors
 * 2) Fresh JioSaavn CDN resolution if trackId is saavn-*
 * 3) CORS proxy endpoints if the upstream host blocks cross-origin requests
 */
export async function downloadAudioViaCorsFallback(
  rawStreamUrl: string,
  timeoutMs = 60_000,
  trackId?: string
): Promise<Blob> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('You appear to be offline. Reconnect to download this MP3.');
  }

  const candidateUrls: string[] = [];
  const pushCandidate = (candidate: string) => {
    const trimmed = candidate.trim();
    if (
      trimmed &&
      (trimmed.startsWith('https://') || trimmed.startsWith('http://')) &&
      !candidateUrls.includes(trimmed)
    ) {
      candidateUrls.push(trimmed);
    }
  };

  pushCandidate(resolvePlayableStreamUrl(rawStreamUrl, true, 0));
  for (let m = 1; m < AUDIUS_API_BASES.length; m += 1) {
    pushCandidate(resolvePlayableStreamUrl(rawStreamUrl, true, m));
  }

  if (trackId && trackId.startsWith('audius-')) {
    const audiusId = trackId.slice('audius-'.length).trim();
    if (audiusId) {
      for (const base of AUDIUS_API_BASES) {
        pushCandidate(`${base}/v1/tracks/${encodeURIComponent(audiusId)}/stream?app_name=yaarokayaar`);
      }
    }
  }

  if (candidateUrls.length === 0 && (!trackId || !trackId.startsWith('saavn-'))) {
    throw new Error('Invalid stream URL for MP3 download.');
  }

  const tryDirectFetch = async (url: string): Promise<Blob | null> => {
    try {
      const res = await fetchWithRetry(url, {
        timeoutMs,
        maxRetries: 1,
        mode: 'cors',
        credentials: 'omit',
      });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (await isValidDownloadedAudioBlob(res, blob)) {
        return blob;
      }
    } catch {
      // Continue to next mirror or CORS proxy
    }
    return null;
  };

  // 1. Direct CORS attempts (zero-overhead when CDN sends Access-Control-Allow-Origin)
  for (const url of candidateUrls) {
    const blob = await tryDirectFetch(url);
    if (blob) return blob;
  }

  // 2. Refresh JioSaavn CDN links if an older saved streamUrl failed/expired
  if (trackId && trackId.startsWith('saavn-')) {
    const freshLinks = await fetchFreshSaavnDownloadUrls(trackId);
    for (const freshUrl of freshLinks) {
      if (!candidateUrls.includes(freshUrl)) {
        candidateUrls.push(freshUrl);
        const blob = await tryDirectFetch(freshUrl);
        if (blob) return blob;
      }
    }
  }

  // 3. CORS proxy fallback chain when direct cross-origin fetch is blocked
  const proxyBuilders = getConfiguredCorsProxyBuilders();
  const proxyTargets = candidateUrls.slice(0, 2);
  for (const target of proxyTargets) {
    for (const buildProxyUrl of proxyBuilders) {
      try {
        const proxyUrl = buildProxyUrl(target);
        const res = await fetchWithRetry(proxyUrl, {
          timeoutMs,
          maxRetries: 0,
          mode: 'cors',
          credentials: 'omit',
        });
        if (!res.ok) continue;
        const blob = await res.blob();
        if (await isValidDownloadedAudioBlob(res, blob)) {
          return blob;
        }
      } catch {
        // Try next CORS proxy
      }
    }

    const wrappedBlob = await fetchViaAllOriginsJsonWrapper(target, timeoutMs);
    if (wrappedBlob) return wrappedBlob;
  }

  throw new Error('Download blocked by remote host or network timeout. Please retry.');
}


