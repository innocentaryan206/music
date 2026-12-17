import { spawn } from 'child_process';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import { classifyAudioExclusion, cleanFileTitle } from './src/utils/audioFilter.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const LOCAL_MUSIC_DIR = path.resolve(__dirname, 'local-music');

interface OnlineTrackDto {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  year?: string;
  artworkUrl?: string;
  streamUrl: string;
  streamKind: 'Full Stream';
  provider: 'saavn' | 'audius';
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

function isAllowedSaavnAudioUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return parsed.hostname.endsWith('.saavncdn.com');
  } catch {
    return false;
  }
}

const MIN_FULL_SONG_SECONDS = 60;
const SHORT_OR_RINGTONE_PATTERN =
  /\b(ringtone|ringtones|caller[\s_-]?tune|dial[\s_-]?tone|alert[\s_-]?tone|alarm[\s_-]?tone|notification[\s_-]?tone|preview|teaser|snippet|short[\s_-]?clip|sfx|sound[\s_-]?effect|demo[\s_-]?clip|sample[\s_-]?pack)\b/i;

interface AudiusRawTrack {
  id?: string;
  title?: string;
  duration?: number;
  genre?: string;
  tags?: string | null;
  orig_filename?: string | null;
  preview_cid?: string | null;
  is_streamable?: boolean;
  play_count?: number;
  artwork?: { '480x480'?: string; '150x150'?: string };
  user?: { name?: string };
}

function isFullLengthSong(item: AudiusRawTrack): boolean {
  if (!item.id || !item.title) return false;
  if (item.is_streamable === false) return false;
  if (item.preview_cid) return false;
  if (typeof item.duration !== 'number' || item.duration < MIN_FULL_SONG_SECONDS) {
    return false;
  }

  const haystacks = [item.title, item.orig_filename].filter(
    (v): v is string => typeof v === 'string' && v.trim().length > 0
  );
  for (const text of haystacks) {
    if (SHORT_OR_RINGTONE_PATTERN.test(text)) {
      return false;
    }
  }
  return true;
}

function scanDirectoryRecursive(dir: string, baseDir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...scanDirectoryRecursive(fullPath, baseDir));
    } else if (entry.isFile()) {
      results.push(path.relative(baseDir, fullPath));
    }
  }
  return results;
}

function hasValidMp3Header(bytes: Uint8Array): boolean {
  if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
    return true;
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) {
    return true;
  }
  return false;
}

async function encodeToTempMp3File(
  inputSource: string,
  meta: { title?: string; artist?: string; album?: string },
  signal?: AbortSignal
): Promise<{ tmpDir: string; mp3Path: string; size: number }> {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'yky-mp3-'));
  const mp3Path = path.join(tmpDir, 'track.mp3');

  const ffmpegArgs = [
    '-y',
    '-loglevel',
    'error',
    '-i',
    inputSource,
    '-vn',
    '-c:a',
    'libmp3lame',
    '-b:a',
    '320k',
    '-ar',
    '44100',
    '-ac',
    '2',
    '-write_xing',
    '1',
    '-id3v2_version',
    '3',
  ];
  if (meta.title) ffmpegArgs.push('-metadata', `title=${meta.title}`);
  if (meta.artist) ffmpegArgs.push('-metadata', `artist=${meta.artist}`);
  if (meta.album) ffmpegArgs.push('-metadata', `album=${meta.album}`);
  ffmpegArgs.push('-f', 'mp3', mp3Path);

  try {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderrText = '';
      proc.stderr.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString();
      });

      const onAbort = () => {
        if (!proc.killed) proc.kill('SIGKILL');
        reject(new Error('Encoding aborted'));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      proc.on('error', (err) => {
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      });

      proc.on('close', (code) => {
        signal?.removeEventListener('abort', onAbort);
        if (code === 0) resolve();
        else reject(new Error(stderrText || `ffmpeg exited with code ${code}`));
      });
    });

    const stats = await fs.promises.stat(mp3Path);
    if (stats.size < 1024) {
      throw new Error('Encoded MP3 output is empty');
    }
    return { tmpDir, mp3Path, size: stats.size };
  } catch (err) {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function fetchJsonWithTimeout<T>(
  url: string,
  signal: AbortSignal,
  retries = 1
): Promise<T | null> {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (signal.aborted) return null;
    try {
      const res = await fetch(url, { signal });
      if (res.ok) {
        return (await res.json()) as T;
      }
      if (attempt < retries && [408, 429, 500, 502, 503, 504].includes(res.status)) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        continue;
      }
      return null;
    } catch {
      if (signal.aborted || attempt === retries) return null;
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
  }
  return null;
}

async function fetchAudiusTracks(query: string): Promise<OnlineTrackDto[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8500);
  try {
    const normalizedQuery = query.replace(/[^\p{L}\p{N}\s'-]+/gu, ' ').replace(/\s+/g, ' ').trim();
    const tokens = normalizedQuery
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !['the', 'and', 'for', 'with', 'song', 'songs', 'mp3', 'full'].includes(t.toLowerCase()));

    const trackSearchPromises: Array<Promise<{ data?: AudiusRawTrack[] } | null>> = [
      fetchJsonWithTimeout<{ data?: AudiusRawTrack[] }>(
        `https://discoveryprovider.audius.co/v1/tracks/search?query=${encodeURIComponent(
          query
        )}&app_name=yaarokayaar&limit=100&offset=0`,
        controller.signal
      ),
      fetchJsonWithTimeout<{ data?: AudiusRawTrack[] }>(
        `https://discoveryprovider.audius.co/v1/tracks/search?query=${encodeURIComponent(
          query
        )}&app_name=yaarokayaar&limit=100&offset=100`,
        controller.signal
      ),
    ];

    // Broaden search across individual keywords for multi-word queries so matching songs aren't missed
    if (tokens.length >= 2) {
      for (const token of tokens.slice(0, 3)) {
        trackSearchPromises.push(
          fetchJsonWithTimeout<{ data?: AudiusRawTrack[] }>(
            `https://discoveryprovider.audius.co/v1/tracks/search?query=${encodeURIComponent(
              token
            )}&app_name=yaarokayaar&limit=75&offset=0`,
            controller.signal
          )
        );
      }
    }

    // Also resolve matching artist profiles to include their full-length catalog tracks
    const userSearchPromise = fetchJsonWithTimeout<{ data?: Array<{ id?: string }> }>(
      `https://discoveryprovider.audius.co/v1/users/search?query=${encodeURIComponent(
        normalizedQuery || query
      )}&app_name=yaarokayaar&limit=4`,
      controller.signal
    );

    const [trackPages, userSearch] = await Promise.all([
      Promise.all(trackSearchPromises),
      userSearchPromise,
    ]);

    const userIds = (userSearch?.data || [])
      .map((u) => u.id)
      .filter((id): id is string => Boolean(id));

    const userTrackPages =
      userIds.length > 0
        ? await Promise.all(
            userIds.map((uid) =>
              fetchJsonWithTimeout<{ data?: AudiusRawTrack[] }>(
                `https://discoveryprovider.audius.co/v1/users/${encodeURIComponent(
                  uid
                )}/tracks?app_name=yaarokayaar&limit=60`,
                controller.signal
              )
            )
          )
        : [];

    const deduped = new Map<string, { raw: AudiusRawTrack; score: number }>();
    const queryLower = (normalizedQuery || query).toLowerCase();

    const addTrack = (item: AudiusRawTrack, baseBonus: number) => {
      if (!isFullLengthSong(item) || !item.id) return;
      const trackId = String(item.id);
      const titleLower = (item.title || '').toLowerCase();
      const artistLower = (item.user?.name || '').toLowerCase();
      const combinedText = `${titleLower} ${artistLower} ${(item.tags || '').toLowerCase()}`;

      let score = baseBonus;
      if (titleLower.includes(queryLower) || artistLower.includes(queryLower)) {
        score += 100;
      } else if (tokens.length > 0) {
        let matchedTokens = 0;
        for (const tok of tokens) {
          if (combinedText.includes(tok.toLowerCase())) {
            matchedTokens += 1;
          }
        }
        // Require at least 1 meaningful token match for broadened fallback tracks
        if (baseBonus === 0 && matchedTokens === 0) return;
        score += matchedTokens * 25;
      }

      const existing = deduped.get(trackId);
      if (!existing || score > existing.score) {
        deduped.set(trackId, { raw: item, score });
      }
    };

    // Primary search results first
    trackPages.slice(0, 2).forEach((page) => {
      for (const item of page?.data || []) {
        addTrack(item, 40);
      }
    });

    // Artist catalog results
    userTrackPages.forEach((page) => {
      for (const item of page?.data || []) {
        addTrack(item, 25);
      }
    });

    // Broadened keyword results
    trackPages.slice(2).forEach((page) => {
      for (const item of page?.data || []) {
        addTrack(item, 0);
      }
    });

    const sorted = Array.from(deduped.values()).sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (b.raw.play_count || 0) - (a.raw.play_count || 0);
    });

    return sorted.map(({ raw: item }) => {
      const trackId = String(item.id);
      return {
        id: `audius-${trackId}`,
        title: decodeHtmlEntities(item.title || 'Untitled'),
        artist: decodeHtmlEntities(item.user?.name || 'Independent Artist'),
        album: decodeHtmlEntities(item.genre || 'Online Stream'),
        duration: Math.round(item.duration || 0),
        artworkUrl: item.artwork?.['480x480'] || item.artwork?.['150x150'],
        streamUrl: `/api/online/stream?provider=audius&id=${encodeURIComponent(trackId)}`,
        streamKind: 'Full Stream' as const,
        provider: 'audius' as const,
      };
    });
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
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
  playCount?: string | number;
  album?: { name?: string };
  image?: Array<{ quality?: string; link?: string; url?: string }>;
  downloadUrl?: Array<{ quality?: string; link?: string; url?: string }>;
}

function mapSaavnSong(item: SaavnRawSong): OnlineTrackDto | null {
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
  if (!audioLink || !isAllowedSaavnAudioUrl(audioLink)) return null;

  const images = Array.isArray(item.image) ? item.image : [];
  const art =
    images.find((i) => i.quality === '500x500')?.link ||
    images.find((i) => i.quality === '500x500')?.url ||
    images[images.length - 1]?.link ||
    images[images.length - 1]?.url;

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
    streamUrl: `/api/online/stream?provider=saavn&url=${encodeURIComponent(audioLink)}`,
    streamKind: 'Full Stream',
    provider: 'saavn',
  };
}

async function fetchSaavnTracks(query: string): Promise<OnlineTrackDto[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7500);
  try {
    const pages = await Promise.all([
      fetchJsonWithTimeout<{ data?: { results?: SaavnRawSong[] } }>(
        `https://jiosaavn-api-privatecvc2.vercel.app/search/songs?query=${encodeURIComponent(
          query
        )}&page=1&limit=40`,
        controller.signal
      ),
      fetchJsonWithTimeout<{ data?: { results?: SaavnRawSong[] } }>(
        `https://jiosaavn-api-privatecvc2.vercel.app/search/songs?query=${encodeURIComponent(
          query
        )}&page=2&limit=40`,
        controller.signal
      ),
      fetchJsonWithTimeout<{ data?: { results?: SaavnRawSong[] } }>(
        `https://jiosaavn-api-privatecvc2.vercel.app/search/songs?query=${encodeURIComponent(
          query
        )}&page=3&limit=40`,
        controller.signal
      ),
    ]);

    const mapped: OnlineTrackDto[] = [];
    for (const page of pages) {
      for (const raw of page?.data?.results || []) {
        const dto = mapSaavnSong(raw);
        if (dto) mapped.push(dto);
      }
    }
    return mapped;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchNewReleases(): Promise<OnlineTrackDto[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const [latest2026, latestTrending, audiusTrending] = await Promise.all([
      fetchJsonWithTimeout<{ data?: { results?: SaavnRawSong[] } }>(
        `https://jiosaavn-api-privatecvc2.vercel.app/search/songs?query=${encodeURIComponent(
          '2026 new hits'
        )}&page=1&limit=40`,
        controller.signal
      ),
      fetchJsonWithTimeout<{ data?: { trending?: { songs?: SaavnRawSong[] } } }>(
        `https://jiosaavn-api-privatecvc2.vercel.app/modules?language=hindi,english,punjabi`,
        controller.signal
      ),
      fetchJsonWithTimeout<{ data?: AudiusRawTrack[] }>(
        `https://discoveryprovider.audius.co/v1/tracks/trending?app_name=yaarokayaar&limit=35`,
        controller.signal
      ),
    ]);

    const collected: OnlineTrackDto[] = [];
    for (const raw of latestTrending?.data?.trending?.songs || []) {
      const dto = mapSaavnSong(raw);
      if (dto) collected.push(dto);
    }
    for (const raw of latest2026?.data?.results || []) {
      const dto = mapSaavnSong(raw);
      if (dto) collected.push(dto);
    }
    for (const item of audiusTrending?.data || []) {
      if (!isFullLengthSong(item) || !item.id) continue;
      const trackId = String(item.id);
      collected.push({
        id: `audius-${trackId}`,
        title: decodeHtmlEntities(item.title || 'Untitled'),
        artist: decodeHtmlEntities(item.user?.name || 'Independent Artist'),
        album: decodeHtmlEntities(item.genre || 'Trending Release'),
        duration: Math.round(item.duration || 0),
        artworkUrl: item.artwork?.['480x480'] || item.artwork?.['150x150'],
        streamUrl: `/api/online/stream?provider=audius&id=${encodeURIComponent(trackId)}`,
        streamKind: 'Full Stream',
        provider: 'audius',
      });
    }

    return deduplicateTracks(collected);
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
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

type AutoCategory =
  | 'english'
  | 'hindi'
  | 'punjabi'
  | 'haryanvi'
  | 'hindi-bhakti'
  | 'punjabi-bhakti';

const AUTO_CACHE_TTL_MS = 2 * 60 * 60 * 1000;
const autoTrendingCache = new Map<string, { fetchedAt: number; results: OnlineTrackDto[] }>();

async function fetchTrendingByLanguage(
  category: AutoCategory,
  dayKey: string
): Promise<OnlineTrackDto[]> {
  const cacheKey = `${category}::${dayKey}`;
  const cached = autoTrendingCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < AUTO_CACHE_TTL_MS) {
    return cached.results;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 9500);

  const parsedDateMs = Date.parse(`${dayKey}T00:00:00Z`);
  const dayNumber = Number.isFinite(parsedDateMs)
    ? Math.floor(parsedDateMs / 86_400_000)
    : Math.floor(Date.now() / 86_400_000);

  try {
    let finalTracks: OnlineTrackDto[] = [];

    if (category === 'hindi-bhakti' || category === 'punjabi-bhakti') {
      const isHindiBhakti = category === 'hindi-bhakti';
      const playlistQueries = isHindiBhakti
        ? ['hindi bhakti', 'hindi devotional']
        : ['punjabi shabad', 'gurbani shabad'];
      const songQueries = isHindiBhakti
        ? [
            'hindi bhakti 2026',
            'hindi bhakti',
            'hindi bhajan',
            'krishna bhajan',
            'shiv bhajan',
            'hanuman chalisa',
          ]
        : [
            'punjabi shabad 2026',
            'punjabi shabad',
            'punjabi devotional',
            'gurbani shabad',
            'punjabi bhajan',
            'mata rani punjabi bhajan',
          ];

      interface PlaylistSearchRes {
        data?: { results?: Array<{ id?: string; name?: string }> };
      }

      const [playlistSearches, songSearches] = await Promise.all([
        Promise.all(
          playlistQueries.map((pq) =>
            fetchJsonWithTimeout<PlaylistSearchRes>(
              `https://jiosaavn-api-privatecvc2.vercel.app/search/playlists?query=${encodeURIComponent(
                pq
              )}&page=1&limit=4`,
              controller.signal
            )
          )
        ),
        Promise.all(
          songQueries.map((sq) =>
            fetchJsonWithTimeout<{ data?: { results?: SaavnRawSong[] } }>(
              `https://jiosaavn-api-privatecvc2.vercel.app/search/songs?query=${encodeURIComponent(
                sq
              )}&page=1&limit=25`,
              controller.signal
            )
          )
        ),
      ]);

      const playlistIds = Array.from(
        new Set(
          playlistSearches
            .flatMap((ps) => ps?.data?.results || [])
            .map((p) => p.id)
            .filter((id): id is string => Boolean(id))
        )
      ).slice(0, 4);

      const playlistDetails = await Promise.all(
        playlistIds.map((pid) =>
          fetchJsonWithTimeout<{ data?: { songs?: SaavnRawSong[] } }>(
            `https://jiosaavn-api-privatecvc2.vercel.app/playlists?id=${encodeURIComponent(pid)}`,
            controller.signal
          )
        )
      );

      const tier1New2026: OnlineTrackDto[] = [];
      const tier2RecentTrending: OnlineTrackDto[] = [];
      const tier3ClassicTrending: OnlineTrackDto[] = [];
      const seenTrackIds = new Set<string>();

      const allowedLangs = isHindiBhakti
        ? new Set(['hindi', 'sanskrit', 'bhojpuri'])
        : new Set(['punjabi', 'hindi']);

      const pushBhaktiCandidate = (raw: SaavnRawSong, fromCuratedPlaylist: boolean) => {
        const langLower = (raw.language || '').toLowerCase();
        if (langLower && !allowedLangs.has(langLower)) return;
        const dur = Number(raw.duration || 0);
        // Exclude ultra-long multi-song jukeboxes (>20m)
        if (dur > 1200) return;

        const dto = mapSaavnSong(raw);
        if (!dto || seenTrackIds.has(dto.id)) return;
        if (
          category === 'punjabi-bhakti' &&
          langLower === 'hindi' &&
          !/\b(punjabi|shabad|gurbani|waheguru|nanak|gobind|khalsa|mata|sherawali|jot|chintpurni)\b/i.test(
            `${dto.title} ${dto.album} ${dto.artist}`
          )
        ) {
          return;
        }

        seenTrackIds.add(dto.id);
        const searchableText = `${dto.title} ${dto.album} ${dto.artist}`;
        if (
          !/\b(bhakti|bhajan|bhajans|aarti|arti|chalisa|mantra|stotra|shloka|stuti|kirtan|vandana|devotional|shiv|shiva|mahadev|bhole|shankar|krishna|kanha|radha|shyam|govind|ram|siya|siyavar|ramayan|ramayana|hanuman|bajrang|ganesh|ganpati|durga|mata|devi|ambey|vaishno|kali|lakshmi|saraswati|sai|narayan|vishnu|om|gayatri|gurbani|shabad|waheguru|nanak|gobind|khalsa|ardas|paath|japji|sukhmani|simran|prabhu|bhagwan|mahakal|khatu|salasar|shani|navratri|amritwani|suktam)\b/i.test(
            searchableText
          )
        ) {
          return;
        }
        const releaseYear = Number(dto.year || raw.year || 0);

        if (releaseYear >= 2026) {
          tier1New2026.push(dto);
        } else if (releaseYear >= 2023 || fromCuratedPlaylist) {
          tier2RecentTrending.push(dto);
        } else {
          tier3ClassicTrending.push(dto);
        }
      };

      for (const pl of playlistDetails) {
        for (const raw of pl?.data?.songs || []) {
          pushBhaktiCandidate(raw, true);
        }
      }
      for (const sr of songSearches) {
        for (const raw of sr?.data?.results || []) {
          pushBhaktiCandidate(raw, false);
        }
      }

      finalTracks = deduplicateTracks([
        ...rotateTierDaily(tier1New2026, `${dayKey}::${category}::t1`, dayNumber),
        ...rotateTierDaily(tier2RecentTrending, `${dayKey}::${category}::t2`, dayNumber),
        ...rotateTierDaily(tier3ClassicTrending, `${dayKey}::${category}::t3`, dayNumber),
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

      const searchQueries = queriesByLang[category];

      const [modulesRes, ...searchResults] = await Promise.all([
        fetchJsonWithTimeout<ModulesResponse>(
          `https://jiosaavn-api-privatecvc2.vercel.app/modules?language=${category}`,
          controller.signal
        ),
        ...searchQueries.map((q) =>
          fetchJsonWithTimeout<{ data?: { results?: SaavnRawSong[] } }>(
            `https://jiosaavn-api-privatecvc2.vercel.app/search/songs?query=${encodeURIComponent(
              q
            )}&page=1&limit=35`,
            controller.signal
          )
        ),
      ]);

      const songIds = [
        ...(modulesRes?.data?.trending?.songs || []).map((s) => s.id),
        ...(modulesRes?.data?.albums || [])
          .filter((a) => a.type === 'song')
          .map((a) => a.id),
      ].filter((id): id is string => Boolean(id));

      const albumIds = (modulesRes?.data?.albums || [])
        .filter((a) => a.type === 'album' && (!a.year || Number(a.year) >= 2024))
        .sort((a, b) => Number(b.year || 0) - Number(a.year || 0))
        .map((a) => a.id)
        .filter((id): id is string => Boolean(id))
        .slice(0, 5);

      const chartIds = (modulesRes?.data?.charts || [])
        .filter((c) => {
          if (!c.id) return false;
          const title = c.title || '';
          if (/\b(1960s|1970s|1980s|1990s|2000s|2010s|retro|classic|oldies)\b/i.test(title)) {
            return false;
          }
          if (category === 'haryanvi' && /\bhindi\b/i.test(title)) {
            return false;
          }
          return true;
        })
        .map((c) => c.id as string)
        .slice(0, 4);

      const uniqueSongIds = Array.from(new Set(songIds)).slice(0, 25);

      const [songDetailsRes, ...extraDetails] = await Promise.all([
        uniqueSongIds.length > 0
          ? fetchJsonWithTimeout<{ data?: SaavnRawSong[] }>(
              `https://jiosaavn-api-privatecvc2.vercel.app/songs?id=${encodeURIComponent(
                uniqueSongIds.join(',')
              )}`,
              controller.signal
            )
          : Promise.resolve(null),
        ...albumIds.map((aid) =>
          fetchJsonWithTimeout<{ data?: { songs?: SaavnRawSong[] } }>(
            `https://jiosaavn-api-privatecvc2.vercel.app/albums?id=${encodeURIComponent(aid)}`,
            controller.signal
          )
        ),
        ...chartIds.map((cid) =>
          fetchJsonWithTimeout<{ data?: { songs?: SaavnRawSong[] } }>(
            `https://jiosaavn-api-privatecvc2.vercel.app/playlists?id=${encodeURIComponent(cid)}`,
            controller.signal
          )
        ),
      ]);

      const officialModuleSongs: SaavnRawSong[] = [
        ...(Array.isArray(songDetailsRes?.data) ? songDetailsRes.data : []),
      ];
      for (const extra of extraDetails) {
        if (Array.isArray(extra?.data?.songs)) {
          officialModuleSongs.push(...extra.data.songs);
        }
      }

      const tier1New2026Official: OnlineTrackDto[] = [];
      const tier1New2026Search: OnlineTrackDto[] = [];
      const tier2Trending2025: OnlineTrackDto[] = [];
      const tier3OfficialRecent: OnlineTrackDto[] = [];
      const tier4TrendingPool: OnlineTrackDto[] = [];
      const seenTrackIds = new Set<string>();

      const pushCandidate = (raw: SaavnRawSong, isOfficialReleaseFeed: boolean) => {
        if (raw.language && raw.language.toLowerCase() !== category) return;
        const dto = mapSaavnSong(raw);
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
      for (const sr of searchResults) {
        for (const raw of sr?.data?.results || []) {
          pushCandidate(raw, false);
        }
      }

      finalTracks = deduplicateTracks([
        ...rotateTierDaily(tier1New2026Official, `${dayKey}::${category}::t1a`, dayNumber),
        ...rotateTierDaily(tier1New2026Search, `${dayKey}::${category}::t1b`, dayNumber),
        ...rotateTierDaily(tier2Trending2025, `${dayKey}::${category}::t2`, dayNumber),
        ...rotateTierDaily(tier3OfficialRecent, `${dayKey}::${category}::t3`, dayNumber),
        ...rotateTierDaily(tier4TrendingPool, `${dayKey}::${category}::t4`, dayNumber),
      ]);
    }

    if (finalTracks.length > 0) {
      if (autoTrendingCache.size > 24) {
        autoTrendingCache.clear();
      }
      autoTrendingCache.set(cacheKey, { fetchedAt: Date.now(), results: finalTracks });
    }

    return finalTracks;
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

function deduplicateTracks(tracks: OnlineTrackDto[]): OnlineTrackDto[] {
  const seenIds = new Set<string>();
  const seenSignatures = new Set<string>();
  const output: OnlineTrackDto[] = [];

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

interface ArtworkCandidate {
  artworkUrl: string;
  matchedTitle: string;
  matchedArtist: string;
  matchedAlbum?: string;
  provider: 'itunes' | 'saavn' | 'audius';
  score: number;
}

const GENERIC_TITLE_REGEX =
  /^(track|song|audio|music|untitled|unknown|recording|voice|file|clip)[\s_-]*\d*$/i;
const GENERIC_ARTIST_SET = new Set([
  'local library',
  'local storage',
  'unknown artist',
  'unknown',
  'various artists',
  'independent artist',
  'artist',
  'na',
  'n/a',
]);

function cleanArtworkMetadataText(raw: string): string {
  return raw
    .replace(/\bhttps?:\/\/\S+/gi, ' ')
    .replace(/\b(www\.)?(pagalworld|mr-?jatt|djpunjab|songs\.pk|songspk|downloadming|pendujatt|mp3tau|raagsong|vipmarathi|sensongs)\.[a-z]{2,5}\b/gi, ' ')
    .replace(/\(([^)]*(mp3|kbps|video|audio|lyrical|cover|remix|live|version|hd|4k|official|pagalworld|mr-jatt|djpunjab)[^)]*)\)/gi, ' ')
    .replace(/\[([^\]]*(mp3|kbps|video|audio|rmx|remix|official|hd|pagalworld|mr-jatt|djpunjab)[^\]]*)\]/gi, ' ')
    .replace(/\b(128|192|256|320)\s*kbps\b/gi, ' ')
    .replace(/\b(full\s*video|official\s*(music\s*)?(video|audio)|title\s*track|lyrical|mp3)\b/gi, ' ')
    .replace(/^\d{1,3}\s*[._-]+\s*(?=[a-zA-Z\p{L}])/u, '')
    .replace(/[|_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGenericTitle(title: string): boolean {
  const cleaned = title.trim();
  if (!cleaned || cleaned.length < 2) return true;
  if (/^\d+$/.test(cleaned)) return true;
  return GENERIC_TITLE_REGEX.test(cleaned);
}

function isGenericArtist(artist: string): boolean {
  const cleaned = artist.trim().toLowerCase();
  if (!cleaned) return true;
  return GENERIC_ARTIST_SET.has(cleaned);
}

function extractLyricsSnippet(rawLyrics: string): string {
  const cleanedLines = rawLyrics
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g, '')
        .replace(/<\d{1,2}:\d{2}(?:[.:]\d{1,3})?>/g, '')
        .replace(/^\[[a-z]{2,8}:[^\]]*\]$/gi, '')
        .replace(/^\[(intro|verse|chorus|bridge|outro|pre-chorus|hook|instrumental).*?\]$/gi, '')
        .trim()
    )
    .filter((line) => line.length >= 10 && line.split(/\s+/).length >= 3);

  if (cleanedLines.length === 0) return '';
  return cleanedLines.slice(0, 2).join(' ').slice(0, 120).trim();
}

function tokenizeComparable(str: string): string[] {
  return str
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !['the', 'and', 'feat', 'ft', 'with', 'from'].includes(tok));
}

function scoreArtworkCandidate(
  candidateTitle: string,
  candidateArtist: string,
  targetTitle: string,
  targetArtist: string
): number {
  const cTitleLower = candidateTitle.toLowerCase();
  const cArtistLower = candidateArtist.toLowerCase();
  const tTitleLower = targetTitle.toLowerCase();
  const tArtistLower = targetArtist.toLowerCase();

  let score = 0;
  if (tTitleLower && cTitleLower === tTitleLower) score += 60;
  else if (tTitleLower && (cTitleLower.includes(tTitleLower) || tTitleLower.includes(cTitleLower))) {
    score += 38;
  }

  const titleTokens = tokenizeComparable(targetTitle);
  const candTitleTokens = new Set(tokenizeComparable(candidateTitle));
  let titleHits = 0;
  for (const tok of titleTokens) {
    if (candTitleTokens.has(tok) || cTitleLower.includes(tok)) {
      titleHits += 1;
    }
  }
  if (titleTokens.length > 0) {
    if (titleHits === 0) return 0;
    score += Math.round((titleHits / titleTokens.length) * 40);
  }

  if (tArtistLower) {
    const artistTokens = tokenizeComparable(targetArtist);
    let artistHits = 0;
    for (const tok of artistTokens) {
      if (cArtistLower.includes(tok)) artistHits += 1;
    }
    if (artistTokens.length > 0 && artistHits > 0) {
      score += Math.round((artistHits / artistTokens.length) * 35);
    }
  }

  return score;
}

async function resolveTrackFromLyrics(
  snippet: string,
  signal: AbortSignal
): Promise<{ title: string; artist: string; album?: string } | null> {
  if (!snippet) return null;
  try {
    const res = await fetch(
      `https://lrclib.net/api/search?q=${encodeURIComponent(snippet)}`,
      {
        signal,
        headers: { 'User-Agent': 'YaaroKaYaarMusicPlayer/1.0' },
      }
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{
      trackName?: string;
      artistName?: string;
      albumName?: string;
    }>;
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const hit = rows.find((r) => r.trackName && r.artistName) || rows[0];
    if (!hit?.trackName) return null;
    return {
      title: hit.trackName.trim(),
      artist: (hit.artistName || '').trim(),
      album: hit.albumName?.trim(),
    };
  } catch {
    return null;
  }
}

async function lookupArtworkAcrossDatabases(
  queryTitle: string,
  queryArtist: string,
  queryAlbum: string,
  signal: AbortSignal
): Promise<ArtworkCandidate | null> {
  const searchTerm = [queryTitle, queryArtist || queryAlbum].filter(Boolean).join(' ').trim();
  if (!searchTerm) return null;

  interface ItunesSearchResponse {
    results?: Array<{
      trackName?: string;
      artistName?: string;
      collectionName?: string;
      artworkUrl100?: string;
      artworkUrl60?: string;
    }>;
  }

  const [itunesRes, saavnRes, audiusRes] = await Promise.allSettled([
    fetchJsonWithTimeout<ItunesSearchResponse>(
      `https://itunes.apple.com/search?term=${encodeURIComponent(
        searchTerm
      )}&media=music&entity=song&limit=6`,
      signal
    ),
    fetchJsonWithTimeout<{ data?: { results?: SaavnRawSong[] } }>(
      `https://jiosaavn-api-privatecvc2.vercel.app/search/songs?query=${encodeURIComponent(
        searchTerm
      )}&page=1&limit=6`,
      signal
    ),
    fetchJsonWithTimeout<{ data?: AudiusRawTrack[] }>(
      `https://discoveryprovider.audius.co/v1/tracks/search?query=${encodeURIComponent(
        searchTerm
      )}&app_name=yaarokayaar&limit=6`,
      signal
    ),
  ]);

  const candidates: ArtworkCandidate[] = [];

  if (itunesRes.status === 'fulfilled' && itunesRes.value?.results) {
    for (const item of itunesRes.value.results) {
      const rawArt = item.artworkUrl100 || item.artworkUrl60;
      if (!rawArt || !item.trackName) continue;
      const highRes = rawArt.replace(/\/\d+x\d+bb\./i, '/600x600bb.');
      const score = scoreArtworkCandidate(
        item.trackName,
        item.artistName || '',
        queryTitle,
        queryArtist
      );
      if (score >= 25) {
        candidates.push({
          artworkUrl: highRes,
          matchedTitle: item.trackName,
          matchedArtist: item.artistName || queryArtist,
          matchedAlbum: item.collectionName,
          provider: 'itunes',
          score: score + 10,
        });
      }
    }
  }

  if (saavnRes.status === 'fulfilled' && saavnRes.value?.data?.results) {
    for (const item of saavnRes.value.data.results) {
      const images = Array.isArray(item.image) ? item.image : [];
      const art =
        images.find((i) => i.quality === '500x500')?.link ||
        images.find((i) => i.quality === '500x500')?.url ||
        images[images.length - 1]?.link ||
        images[images.length - 1]?.url;
      if (!art || !item.name) continue;
      const cleanName = decodeHtmlEntities(item.name);
      const cleanArtist = decodeHtmlEntities(item.primaryArtists || item.featuredArtists || '');
      const score = scoreArtworkCandidate(cleanName, cleanArtist, queryTitle, queryArtist);
      if (score >= 25) {
        candidates.push({
          artworkUrl: art,
          matchedTitle: cleanName,
          matchedArtist: cleanArtist,
          matchedAlbum: item.album?.name ? decodeHtmlEntities(item.album.name) : undefined,
          provider: 'saavn',
          score: score + 6,
        });
      }
    }
  }

  if (audiusRes.status === 'fulfilled' && audiusRes.value?.data) {
    for (const item of audiusRes.value.data) {
      const art = item.artwork?.['480x480'] || item.artwork?.['150x150'];
      if (!art || !item.title) continue;
      const cleanName = decodeHtmlEntities(item.title);
      const cleanArtist = decodeHtmlEntities(item.user?.name || '');
      const score = scoreArtworkCandidate(cleanName, cleanArtist, queryTitle, queryArtist);
      if (score >= 25) {
        candidates.push({
          artworkUrl: art,
          matchedTitle: cleanName,
          matchedArtist: cleanArtist,
          matchedAlbum: item.genre ? decodeHtmlEntities(item.genre) : undefined,
          provider: 'audius',
          score,
        });
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0];
}

async function lookupArtworkFromLyrics(
  rawLyrics: string,
  signal: AbortSignal
): Promise<ArtworkCandidate | null> {
  const cleanedLines = rawLyrics
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g, '')
        .replace(/<\d{1,2}:\d{2}(?:[.:]\d{1,3})?>/g, '')
        .replace(/^\[[a-z]{2,8}:[^\]]*\]$/gi, '')
        .replace(/^\[(intro|verse|chorus|bridge|outro|pre-chorus|hook|instrumental).*?\]$/gi, '')
        .trim()
    )
    .filter((line) => line.length >= 10 && line.split(/\s+/).length >= 3);

  if (cleanedLines.length === 0) return null;

  // Try up to two distinct snippets (e.g. opening lines, then chorus/middle lines)
  const snippets = [
    cleanedLines.slice(0, 2).join(' ').slice(0, 100).trim(),
    cleanedLines.length > 3 ? cleanedLines.slice(2, 4).join(' ').slice(0, 100).trim() : '',
  ].filter(Boolean);

  interface ItunesSearchResponse {
    results?: Array<{
      trackName?: string;
      artistName?: string;
      collectionName?: string;
      artworkUrl100?: string;
      artworkUrl60?: string;
    }>;
  }

  for (const snippet of snippets) {
    const [itunesRes, saavnRes] = await Promise.allSettled([
      fetchJsonWithTimeout<ItunesSearchResponse>(
        `https://itunes.apple.com/search?term=${encodeURIComponent(
          snippet
        )}&media=music&entity=song&limit=5`,
        signal
      ),
      fetchJsonWithTimeout<{ data?: { results?: SaavnRawSong[] } }>(
        `https://jiosaavn-api-privatecvc2.vercel.app/search/songs?query=${encodeURIComponent(
          snippet
        )}&page=1&limit=5`,
        signal
      ),
    ]);

    if (itunesRes.status === 'fulfilled' && itunesRes.value?.results?.length) {
      const preferred =
        itunesRes.value.results.find(
          (r) =>
            (r.artworkUrl100 || r.artworkUrl60) &&
            r.trackName &&
            !/\b(karaoke|tribute|instrumental|ringtone)\b/i.test(r.trackName)
        ) || itunesRes.value.results[0];

      const rawArt = preferred?.artworkUrl100 || preferred?.artworkUrl60;
      if (rawArt && preferred?.trackName) {
        return {
          artworkUrl: rawArt.replace(/\/\d+x\d+bb\./i, '/600x600bb.'),
          matchedTitle: preferred.trackName,
          matchedArtist: preferred.artistName || 'Unknown Artist',
          matchedAlbum: preferred.collectionName,
          provider: 'itunes',
          score: 80,
        };
      }
    }

    if (saavnRes.status === 'fulfilled' && saavnRes.value?.data?.results?.length) {
      for (const item of saavnRes.value.data.results) {
        const images = Array.isArray(item.image) ? item.image : [];
        const art =
          images.find((i) => i.quality === '500x500')?.link ||
          images.find((i) => i.quality === '500x500')?.url ||
          images[images.length - 1]?.link ||
          images[images.length - 1]?.url;
        if (art && item.name) {
          return {
            artworkUrl: art,
            matchedTitle: decodeHtmlEntities(item.name),
            matchedArtist: decodeHtmlEntities(
              item.primaryArtists || item.featuredArtists || 'Unknown Artist'
            ),
            matchedAlbum: item.album?.name ? decodeHtmlEntities(item.album.name) : undefined,
            provider: 'saavn',
            score: 75,
          };
        }
      }
    }
  }

  // Fallback via LRCLIB search if lyrics text matches an indexed title
  const fallbackSnippet = extractLyricsSnippet(rawLyrics);
  const identified = await resolveTrackFromLyrics(fallbackSnippet, signal);
  if (identified?.title) {
    return lookupArtworkAcrossDatabases(
      identified.title,
      identified.artist,
      identified.album || '',
      signal
    );
  }

  return null;
}

async function startServer() {
  const app = express();

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // Automatically scan server-side ./local-music if present, filtering out voice/call/system audio
  app.get('/api/local-mp3s', (_req, res) => {
    try {
      if (!fs.existsSync(LOCAL_MUSIC_DIR)) {
        res.json({ tracks: [], filteredCount: 0 });
        return;
      }
      const relativeFiles = scanDirectoryRecursive(LOCAL_MUSIC_DIR, LOCAL_MUSIC_DIR);
      const tracks: Array<{
        id: string;
        title: string;
        artist: string;
        album: string;
        fileName: string;
        relativePath: string;
        fileSize: number;
        streamUrl: string;
      }> = [];
      let filteredCount = 0;

      for (const relPath of relativeFiles) {
        const fileName = path.basename(relPath);
        const exclusion = classifyAudioExclusion({
          fileName,
          relativePath: relPath,
        });
        if (exclusion) {
          filteredCount += 1;
          continue;
        }
        const fullPath = path.join(LOCAL_MUSIC_DIR, relPath);
        const stats = fs.statSync(fullPath);
        const parsed = cleanFileTitle(fileName);
        tracks.push({
          id: `server-local-${Buffer.from(relPath).toString('base64url')}`,
          title: parsed.title,
          artist: parsed.artist,
          album: 'Local Storage',
          fileName,
          relativePath: relPath,
          fileSize: stats.size,
          streamUrl: `/api/local-mp3s/file?path=${encodeURIComponent(relPath)}`,
        });
      }

      res.json({ tracks, filteredCount });
    } catch {
      res.json({ tracks: [], filteredCount: 0 });
    }
  });

  app.get('/api/local-mp3s/file', async (req, res) => {
    const rawRelPath = typeof req.query.path === 'string' ? req.query.path : '';
    if (!rawRelPath) {
      res.status(400).json({ error: 'Missing file path' });
      return;
    }
    const resolved = path.resolve(LOCAL_MUSIC_DIR, rawRelPath);
    if (!resolved.startsWith(LOCAL_MUSIC_DIR + path.sep) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'Track not found' });
      return;
    }
    if (req.query.download === '1') {
      const mp3Base = path.basename(resolved, path.extname(resolved));
      const mp3Name = `${mp3Base}.mp3`;
      const asciiName = mp3Name.replace(/[^\x20-\x7E]/g, '_');

      try {
        const fd = await fs.promises.open(resolved, 'r');
        const headBuf = Buffer.alloc(16);
        await fd.read(headBuf, 0, 16, 0);
        await fd.close();

        if (hasValidMp3Header(headBuf)) {
          res.setHeader('Content-Type', 'audio/mpeg');
          res.download(resolved, mp3Name);
          return;
        }

        const controller = new AbortController();
        res.on('close', () => controller.abort());
        const encoded = await encodeToTempMp3File(
          resolved,
          {
            title: typeof req.query.title === 'string' ? req.query.title.trim() : mp3Base,
            artist: typeof req.query.artist === 'string' ? req.query.artist.trim() : '',
            album: typeof req.query.album === 'string' ? req.query.album.trim() : '',
          },
          controller.signal
        );

        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Content-Length', String(encoded.size));
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(mp3Name)}`
        );
        res.setHeader('Cache-Control', 'no-store');
        res.sendFile(encoded.mp3Path, () => {
          void fs.promises.rm(encoded.tmpDir, { recursive: true, force: true }).catch(() => {});
        });
      } catch {
        if (!res.headersSent) {
          res.status(502).json({ error: 'Failed to prepare MP3 download' });
        }
      }
      return;
    }
    res.sendFile(resolved);
  });

  app.post(
    '/api/audio/convert-mp3',
    express.raw({ type: '*/*', limit: '60mb' }),
    async (req, res) => {
      const body = req.body as Buffer | undefined;
      if (!Buffer.isBuffer(body) || body.length < 64) {
        res.status(400).json({ error: 'Invalid audio payload' });
        return;
      }

      const rawName = typeof req.query.filename === 'string' ? req.query.filename : 'track';
      const cleanBase =
        rawName
          .replace(/[/\\:*?"<>|\r\n]+/g, ' ')
          .replace(/\.(mp3|m4a|mp4|aac|wav|ogg|flac)$/i, '')
          .replace(/\s+/g, ' ')
          .trim() || 'track';
      const mp3FileName = `${cleanBase}.mp3`;
      const asciiFileName = mp3FileName.replace(/[^\x20-\x7E]/g, '_');

      const controller = new AbortController();
      res.on('close', () => controller.abort());

      let inputDir = '';
      try {
        inputDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'yky-in-'));
        const inputPath = path.join(inputDir, 'source.audio');
        await fs.promises.writeFile(inputPath, body);

        const encoded = await encodeToTempMp3File(
          inputPath,
          {
            title: typeof req.query.title === 'string' ? req.query.title.trim() : '',
            artist: typeof req.query.artist === 'string' ? req.query.artist.trim() : '',
            album: typeof req.query.album === 'string' ? req.query.album.trim() : '',
          },
          controller.signal
        );

        res.status(200);
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Content-Length', String(encoded.size));
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${asciiFileName}"; filename*=UTF-8''${encodeURIComponent(
            mp3FileName
          )}`
        );
        res.setHeader('Cache-Control', 'no-store');
        res.sendFile(encoded.mp3Path, () => {
          void fs.promises.rm(encoded.tmpDir, { recursive: true, force: true }).catch(() => {});
        });
      } catch {
        if (!res.headersSent) {
          res.status(502).json({ error: 'Failed to convert audio to MP3' });
        }
      } finally {
        if (inputDir) {
          void fs.promises.rm(inputDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
  );

  const newReleasesCache: { fetchedAt: number; results: OnlineTrackDto[] } = {
    fetchedAt: 0,
    results: [],
  };
  const NEW_RELEASES_TTL_MS = 10 * 60 * 1000;
  const searchResponseCache = new Map<string, { fetchedAt: number; results: OnlineTrackDto[] }>();
  const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;

  app.get('/api/online/new-releases', async (_req, res) => {
    if (
      newReleasesCache.results.length > 0 &&
      Date.now() - newReleasesCache.fetchedAt < NEW_RELEASES_TTL_MS
    ) {
      res.json({ results: newReleasesCache.results });
      return;
    }
    const results = await fetchNewReleases();
    if (results.length > 0) {
      newReleasesCache.fetchedAt = Date.now();
      newReleasesCache.results = results;
    }
    res.json({ results: results.length > 0 ? results : newReleasesCache.results });
  });

  app.get('/api/online/trending', async (req, res) => {
    const rawLang =
      typeof req.query.language === 'string' ? req.query.language.trim().toLowerCase() : '';
    const allowedCategories: AutoCategory[] = [
      'english',
      'hindi',
      'punjabi',
      'haryanvi',
      'hindi-bhakti',
      'punjabi-bhakti',
    ];
    const language = allowedCategories.includes(rawLang as AutoCategory)
      ? (rawLang as AutoCategory)
      : null;

    if (!language) {
      res.status(400).json({ error: 'Unsupported language', results: [] });
      return;
    }

    const rawDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    const dayKey = /^\d{4}-\d{2}-\d{2}$/.test(rawDate)
      ? rawDate
      : new Date().toISOString().slice(0, 10);

    res.setHeader('Cache-Control', 'no-store');
    const results = await fetchTrendingByLanguage(language, dayKey);
    res.json({ language, date: dayKey, results });
  });

  app.get('/api/online/search', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!q) {
      res.json({ results: [] });
      return;
    }

    const cacheKey = q.toLowerCase();
    const cached = searchResponseCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < SEARCH_CACHE_TTL_MS) {
      res.json({ results: cached.results });
      return;
    }

    const [saavnRes, audiusRes] = await Promise.allSettled([
      fetchSaavnTracks(q),
      fetchAudiusTracks(q),
    ]);

    const saavnTracks = saavnRes.status === 'fulfilled' ? saavnRes.value : [];
    const audiusTracks = audiusRes.status === 'fulfilled' ? audiusRes.value : [];

    // Interleave official label tracks (new releases & full songs) with independent Audius catalog
    const combined: OnlineTrackDto[] = [];
    const maxLen = Math.max(saavnTracks.length, audiusTracks.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (i < saavnTracks.length) combined.push(saavnTracks[i]);
      if (i < audiusTracks.length) combined.push(audiusTracks[i]);
    }

    const deduped = deduplicateTracks(combined);
    if (deduped.length > 0) {
      if (searchResponseCache.size > 60) {
        const oldestKey = searchResponseCache.keys().next().value;
        if (oldestKey) searchResponseCache.delete(oldestKey);
      }
      searchResponseCache.set(cacheKey, { fetchedAt: Date.now(), results: deduped });
    } else if (cached) {
      res.json({ results: cached.results });
      return;
    }

    res.json({ results: deduped });
  });

  app.get('/api/lyrics', async (req, res) => {
    const rawTitle = typeof req.query.title === 'string' ? req.query.title.trim() : '';
    const rawArtist = typeof req.query.artist === 'string' ? req.query.artist.trim() : '';
    const trackId = typeof req.query.trackId === 'string' ? req.query.trackId.trim() : '';
    const durationSec = Number(req.query.duration || 0);

    if (!rawTitle) {
      res.json({ syncedLyrics: null, plainLyrics: null });
      return;
    }

    const stripNoise = (str: string) =>
      decodeHtmlEntities(str)
        .replace(
          /\((?:\s*(?:from|feat\.?|ft\.?|featuring|with)\s+[^)]*|\s*[^)]*(?:mp3|kbps|video|audio|lyrical|cover|remix|live|version|extended|radio\s*edit|hd|4k|sped\s*up|slowed|reverb|nightcore|lofi|lo-fi|bass\s*boost|8d|dj\s*mix|mashup|edit|devotional)[^)]*)\)/gi,
          ''
        )
        .replace(
          /\[(?:\s*(?:from|feat\.?|ft\.?|featuring)\s+[^\]]*|\s*[^\]]*(?:mp3|kbps|video|audio|rmx|remix|official|hd|sped\s*up|slowed|reverb|nightcore|lofi|bass\s*boost|8d|dj)[^\]]*)\]/gi,
          ''
        )
        .replace(/\b(128|192|256|320)\s*kbps\b/gi, '')
        .replace(
          /\s*-\s*(?:from\s+["“].*?["”]|extended\s+version|zee\s+music\s+devotional|t-series\s+bhakti.*|official\s+(?:video|audio).*)$/gi,
          ''
        )
        .replace(
          /\b(full\s*video|official\s*(?:music\s*)?(?:video|audio)|title\s*track|lyrical|sped\s*up|slowed\s*\+?\s*reverb|nightcore|bass\s*boosted)\b/gi,
          ''
        )
        .replace(/[|_]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const formatPlainLines = (raw: string): string | null => {
      const normalized = decodeHtmlEntities(raw)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/?[^>]+>/g, '')
        .replace(/\r\n/g, '\n')
        .trim();
      if (!normalized) return null;
      if (normalized.split('\n').length < 3) {
        return normalized.replace(/\s{2,}/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      }
      return normalized.replace(/\n{3,}/g, '\n\n').trim();
    };

    let cleanTitle = stripNoise(rawTitle);
    let cleanArtist =
      rawArtist && !['local library', 'local storage', 'unknown artist', 'unknown', 'independent artist'].includes(rawArtist.toLowerCase())
        ? stripNoise(rawArtist)
        : '';

    if (!cleanArtist && cleanTitle.includes(' - ')) {
      const [maybeArtist, ...rest] = cleanTitle.split(' - ');
      if (maybeArtist && rest.length > 0 && maybeArtist.trim().length <= 45) {
        cleanArtist = maybeArtist.trim();
        cleanTitle = rest.join(' - ').trim();
      }
    }

    const primaryArtist = cleanArtist
      ? cleanArtist.split(/,|&|\bfeat\.?\b|\bft\.?\b/i)[0].trim()
      : '';

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7000);

    try {
      interface LrcRecord {
        trackName?: string;
        artistName?: string;
        duration?: number;
        instrumental?: boolean;
        syncedLyrics?: string | null;
        plainLyrics?: string | null;
      }

      if (cleanTitle && primaryArtist) {
        const getParams = new URLSearchParams({
          track_name: cleanTitle,
          artist_name: primaryArtist,
        });
        if (durationSec > 0) {
          getParams.set('duration', String(Math.round(durationSec)));
        }
        const exactRes = await fetch(`https://lrclib.net/api/get?${getParams.toString()}`, {
          signal: controller.signal,
          headers: { 'User-Agent': 'YaaroKaYaarMusicPlayer/1.0' },
        });
        if (exactRes.ok) {
          const hit = (await exactRes.json()) as LrcRecord;
          if (!hit.instrumental && (hit.syncedLyrics || hit.plainLyrics)) {
            res.json({
              syncedLyrics: hit.syncedLyrics || null,
              plainLyrics: hit.plainLyrics || null,
              duration: typeof hit.duration === 'number' && hit.duration > 0 ? hit.duration : null,
              trackName: hit.trackName || cleanTitle,
              artistName: hit.artistName || primaryArtist,
            });
            return;
          }
        }
      }

      const queryUrls = [
        ...(primaryArtist
          ? [
              `https://lrclib.net/api/search?track_name=${encodeURIComponent(
                cleanTitle
              )}&artist_name=${encodeURIComponent(primaryArtist)}`,
              `https://lrclib.net/api/search?q=${encodeURIComponent(`${cleanTitle} ${primaryArtist}`)}`,
            ]
          : []),
        `https://lrclib.net/api/search?q=${encodeURIComponent(cleanTitle)}`,
      ];

      for (const queryUrl of queryUrls) {
        const searchRes = await fetch(queryUrl, {
          signal: controller.signal,
          headers: { 'User-Agent': 'YaaroKaYaarMusicPlayer/1.0' },
        });
        if (!searchRes.ok) continue;
        const rows = (await searchRes.json()) as LrcRecord[];
        if (!Array.isArray(rows) || rows.length === 0) continue;

        const withLyrics = rows.filter((r) => !r.instrumental && (r.syncedLyrics || r.plainLyrics));
        if (withLyrics.length === 0) continue;

        withLyrics.sort((a, b) => {
          const syncDiff = (b.syncedLyrics ? 1 : 0) - (a.syncedLyrics ? 1 : 0);
          if (syncDiff !== 0) return syncDiff;
          if (durationSec > 0 && a.duration && b.duration) {
            return Math.abs(a.duration - durationSec) - Math.abs(b.duration - durationSec);
          }
          return 0;
        });

        const best = withLyrics[0];
        res.json({
          syncedLyrics: best.syncedLyrics || null,
          plainLyrics: best.plainLyrics || null,
          duration: typeof best.duration === 'number' && best.duration > 0 ? best.duration : null,
          trackName: best.trackName || cleanTitle,
          artistName: best.artistName || primaryArtist,
        });
        return;
      }

      const saavnId = trackId.startsWith('saavn-') ? trackId.slice('saavn-'.length).trim() : '';
      if (saavnId) {
        const saavnRes = await fetch(
          `https://jiosaavn-api-privatecvc2.vercel.app/lyrics?id=${encodeURIComponent(saavnId)}`,
          { signal: controller.signal }
        );
        if (saavnRes.ok) {
          const saavnData = (await saavnRes.json()) as { data?: { lyrics?: string } };
          if (typeof saavnData?.data?.lyrics === 'string') {
            const plain = formatPlainLines(saavnData.data.lyrics);
            if (plain) {
              res.json({
                syncedLyrics: null,
                plainLyrics: plain,
                duration: durationSec > 0 ? Math.round(durationSec) : null,
              });
              return;
            }
          }
        }
      }

      if (primaryArtist) {
        const ovhRes = await fetch(
          `https://api.lyrics.ovh/v1/${encodeURIComponent(primaryArtist)}/${encodeURIComponent(
            cleanTitle
          )}`,
          { signal: controller.signal }
        );
        if (ovhRes.ok) {
          const ovhData = (await ovhRes.json()) as { lyrics?: string };
          if (typeof ovhData?.lyrics === 'string') {
            const plain = formatPlainLines(ovhData.lyrics);
            if (plain) {
              res.json({
                syncedLyrics: null,
                plainLyrics: plain,
                duration: durationSec > 0 ? Math.round(durationSec) : null,
              });
              return;
            }
          }
        }
      }

      res.json({ syncedLyrics: null, plainLyrics: null, duration: null });
    } catch {
      res.json({ syncedLyrics: null, plainLyrics: null, duration: null });
    } finally {
      clearTimeout(timeout);
    }
  });

  app.get('/api/artwork', async (req, res) => {
    const rawTitle = typeof req.query.title === 'string' ? req.query.title.trim() : '';
    const rawArtist = typeof req.query.artist === 'string' ? req.query.artist.trim() : '';
    const rawAlbum = typeof req.query.album === 'string' ? req.query.album.trim() : '';
    const rawLyrics = typeof req.query.lyrics === 'string' ? req.query.lyrics.trim() : '';

    let cleanTitle = cleanArtworkMetadataText(rawTitle);
    let cleanArtist = isGenericArtist(rawArtist) ? '' : cleanArtworkMetadataText(rawArtist);
    const cleanAlbum = isGenericArtist(rawAlbum) ? '' : cleanArtworkMetadataText(rawAlbum);

    if (!cleanArtist && cleanTitle.includes(' - ')) {
      const [maybeArtist, ...rest] = cleanTitle.split(' - ');
      if (maybeArtist && rest.length > 0) {
        cleanArtist = maybeArtist.trim();
        cleanTitle = rest.join(' - ').trim();
      }
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7500);

    try {
      let bestMatch: ArtworkCandidate | null = null;

      // 1. Query external music databases directly if we have meaningful title/artist metadata
      if (!isGenericTitle(cleanTitle)) {
        bestMatch = await lookupArtworkAcrossDatabases(
          cleanTitle,
          cleanArtist,
          cleanAlbum,
          controller.signal
        );
      }

      // 2. If metadata was generic or lookup failed, use lyrics snippet to identify the song & artwork
      if (!bestMatch && rawLyrics) {
        bestMatch = await lookupArtworkFromLyrics(rawLyrics, controller.signal);
      }

      if (bestMatch) {
        res.json({
          artworkUrl: bestMatch.artworkUrl,
          matchedTitle: bestMatch.matchedTitle,
          matchedArtist: bestMatch.matchedArtist,
          matchedAlbum: bestMatch.matchedAlbum || null,
          provider: bestMatch.provider,
        });
        return;
      }

      res.json({ artworkUrl: null });
    } catch {
      res.json({ artworkUrl: null });
    } finally {
      clearTimeout(timeout);
    }
  });

  app.get('/api/online/stream', async (req, res) => {
    const provider = typeof req.query.provider === 'string' ? req.query.provider : '';
    let targetUrl = '';

    if (provider === 'audius') {
      const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
      if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
        res.status(400).json({ error: 'Invalid track id' });
        return;
      }
      targetUrl = `https://discoveryprovider.audius.co/v1/tracks/${encodeURIComponent(
        id
      )}/stream?app_name=yaarokayaar`;
    } else if (provider === 'saavn') {
      const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
      if (!isAllowedSaavnAudioUrl(rawUrl)) {
        res.status(400).json({ error: 'Invalid stream URL' });
        return;
      }
      targetUrl = rawUrl;
    } else {
      res.status(400).json({ error: 'Unsupported provider' });
      return;
    }

    const isDownload = req.query.download === '1';
    const rawName = typeof req.query.filename === 'string' ? req.query.filename : 'track';
    const cleanBase =
      rawName
        .replace(/[/\\:*?"<>|\r\n]+/g, ' ')
        .replace(/\.(mp3|m4a|mp4|aac|wav|ogg|flac)$/i, '')
        .replace(/\s+/g, ' ')
        .trim() || 'track';
    const mp3FileName = `${cleanBase}.mp3`;
    const asciiFileName = mp3FileName.replace(/[^\x20-\x7E]/g, '_');

    const sendFinalizedMp3Download = async () => {
      const meta = {
        title: typeof req.query.title === 'string' ? req.query.title.trim() : '',
        artist: typeof req.query.artist === 'string' ? req.query.artist.trim() : '',
        album: typeof req.query.album === 'string' ? req.query.album.trim() : '',
      };

      const controller = new AbortController();
      res.on('close', () => controller.abort());

      try {
        const encoded = await encodeToTempMp3File(targetUrl, meta, controller.signal);
        res.status(200);
        res.setHeader('Content-Type', 'audio/mpeg');
        res.setHeader('Content-Length', String(encoded.size));
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${asciiFileName}"; filename*=UTF-8''${encodeURIComponent(
            mp3FileName
          )}`
        );
        res.setHeader('Cache-Control', 'no-store');
        res.sendFile(encoded.mp3Path, () => {
          void fs.promises.rm(encoded.tmpDir, { recursive: true, force: true }).catch(() => {});
        });
      } catch {
        if (!res.headersSent) {
          res.status(502).json({ error: 'Failed to encode valid MP3 file' });
        }
      }
    };

    // Properly convert and encode downloaded streams into a finalized valid MP3 file before sending
    if (isDownload) {
      await sendFinalizedMp3Download();
      return;
    }

    const controller = new AbortController();
    req.on('close', () => controller.abort());

    try {
      const upstreamHeaders: Record<string, string> = {};
      if (typeof req.headers.range === 'string') {
        upstreamHeaders.Range = req.headers.range;
      }

      const upstream = await fetch(targetUrl, {
        headers: upstreamHeaders,
        redirect: 'follow',
        signal: controller.signal,
      });

      if (!upstream.ok && upstream.status !== 206) {
        res.status(upstream.status).json({ error: 'Stream unavailable' });
        return;
      }

      const contentType = upstream.headers.get('content-type') || 'audio/mpeg';

      res.status(upstream.status);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');

      const contentLength = upstream.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);

      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);

      res.setHeader('Cache-Control', 'public, max-age=3600');

      if (!upstream.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
      nodeStream.on('error', () => {
        if (!res.headersSent) res.status(502).end();
        else res.end();
      });
      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) {
        res.status(502).json({ error: 'Failed to stream audio' });
      }
    }
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Yaaro Ka Yaar Music Player listening on http://localhost:${PORT}`);
  });
}

startServer();
