import type { Track } from '../types/music';
import {
  deleteStoredFavoriteInIdb,
  loadStoredFavoritesFromIdb,
  putStoredFavoriteInIdb,
  type StoredFavoriteRecord,
} from './localLibraryDb';

export const FAVORITES_STORAGE_KEY = 'yaaro_ka_yaar_favorites_v1';

export interface PersistedFavoritesPayload {
  favoriteIds: string[];
  savedOnlineTracks: Track[];
  updatedAt: number;
}

function sanitizeOnlineTrackSnapshot(track: Track): Track {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    duration: Number.isFinite(track.duration) ? track.duration : 0,
    source: 'online',
    streamUrl: track.streamUrl,
    artworkUrl: track.artworkUrl,
    streamKind: track.streamKind || 'Full Stream',
    year: track.year,
    lyrics: track.lyrics ? track.lyrics.slice(0, 8000) : undefined,
    addedAt: track.addedAt || Date.now(),
  };
}

function isValidOnlineTrack(item: unknown): item is Track {
  if (!item || typeof item !== 'object') return false;
  const candidate = item as Partial<Track>;
  return (
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    typeof candidate.title === 'string' &&
    typeof candidate.streamUrl === 'string' &&
    candidate.streamUrl.length > 0 &&
    !candidate.streamUrl.startsWith('blob:') &&
    candidate.source === 'online'
  );
}

export function readFavoritesSync(): PersistedFavoritesPayload {
  try {
    const raw = localStorage.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) {
      return { favoriteIds: [], savedOnlineTracks: [], updatedAt: 0 };
    }
    const parsed = JSON.parse(raw) as Partial<PersistedFavoritesPayload>;
    const idSet = new Set<string>();
    if (Array.isArray(parsed.favoriteIds)) {
      for (const id of parsed.favoriteIds) {
        if (typeof id === 'string' && id.trim()) {
          idSet.add(id);
        }
      }
    }

    const trackMap = new Map<string, Track>();
    if (Array.isArray(parsed.savedOnlineTracks)) {
      for (const item of parsed.savedOnlineTracks) {
        if (isValidOnlineTrack(item) && idSet.has(item.id) && !trackMap.has(item.id)) {
          trackMap.set(item.id, sanitizeOnlineTrackSnapshot(item));
        }
      }
    }

    return {
      favoriteIds: Array.from(idSet),
      savedOnlineTracks: Array.from(trackMap.values()),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return { favoriteIds: [], savedOnlineTracks: [], updatedAt: 0 };
  }
}

export function writeFavoritesSync(favoriteIds: Set<string>, tracks: Track[]): PersistedFavoritesPayload {
  const previous = readFavoritesSync();
  const trackMap = new Map<string, Track>();

  // Preserve any already-saved online favorites still in favoriteIds
  for (const prevTrack of previous.savedOnlineTracks) {
    if (favoriteIds.has(prevTrack.id)) {
      trackMap.set(prevTrack.id, prevTrack);
    }
  }

  // Merge latest in-memory online track snapshots
  for (const track of tracks) {
    if (favoriteIds.has(track.id) && track.source === 'online' && !track.streamUrl.startsWith('blob:')) {
      trackMap.set(track.id, sanitizeOnlineTrackSnapshot(track));
    }
  }

  const payload: PersistedFavoritesPayload = {
    favoriteIds: Array.from(favoriteIds),
    savedOnlineTracks: Array.from(trackMap.values()),
    updatedAt: Date.now(),
  };

  try {
    localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Fallback without lyrics if localStorage quota is constrained
    try {
      const compact: PersistedFavoritesPayload = {
        ...payload,
        savedOnlineTracks: payload.savedOnlineTracks.map((t) => ({ ...t, lyrics: undefined })),
      };
      localStorage.setItem(FAVORITES_STORAGE_KEY, JSON.stringify(compact));
    } catch {
      // Ignore storage quota errors; IndexedDB still persists the full list
    }
  }

  return payload;
}

export function syncFavoriteToggleToIdb(track: Track, isNowFavorite: boolean): void {
  if (isNowFavorite) {
    const record: StoredFavoriteRecord = {
      id: track.id,
      source: track.source,
      favoritedAt: Date.now(),
      track: track.source === 'online' ? sanitizeOnlineTrackSnapshot(track) : undefined,
    };
    void putStoredFavoriteInIdb(record);
  } else {
    void deleteStoredFavoriteInIdb(track.id);
  }
}

export async function reconcileFavoritesWithIdb(
  currentIds: Set<string>,
  currentTracks: Track[]
): Promise<{
  mergedIds: Set<string>;
  restoredOnlineTracks: Track[];
}> {
  const idbRecords = await loadStoredFavoritesFromIdb();
  const mergedIds = new Set<string>(currentIds);
  const restoredOnlineMap = new Map<string, Track>();

  for (const rec of idbRecords) {
    if (!rec.id) continue;
    mergedIds.add(rec.id);
    if (rec.source === 'online' && rec.track && isValidOnlineTrack(rec.track)) {
      restoredOnlineMap.set(rec.id, sanitizeOnlineTrackSnapshot(rec.track));
    }
  }

  // Backfill any sync-only localStorage favorites into IndexedDB
  const idbIdSet = new Set(idbRecords.map((r) => r.id));
  const trackById = new Map(currentTracks.map((t) => [t.id, t]));
  for (const id of currentIds) {
    if (!idbIdSet.has(id)) {
      const t = trackById.get(id);
      if (t) {
        syncFavoriteToggleToIdb(t, true);
      }
    }
  }

  const restoredOnlineTracks = Array.from(restoredOnlineMap.values());
  if (mergedIds.size !== currentIds.size || restoredOnlineTracks.length > 0) {
    writeFavoritesSync(mergedIds, [...currentTracks, ...restoredOnlineTracks]);
  }

  return { mergedIds, restoredOnlineTracks };
}
