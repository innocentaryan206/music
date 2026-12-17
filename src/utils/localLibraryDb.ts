import type { FilterSummary, Track } from '../types/music';
import { classifyAudioExclusion, cleanFileTitle } from './audioFilter';
import { parseMp3Metadata, probeAudioDuration } from './id3Parser';

const DB_NAME = 'yaaro_ka_yaar_local_audio_db';
const DB_VERSION = 2;
const TRACKS_STORE = 'tracks';
const HANDLES_STORE = 'directory_handles';
const FAVORITES_STORE = 'favorites';

interface StoredTrackRecord {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  artworkUrl?: string;
  lyrics?: string;
  fileName: string;
  relativePath: string;
  fileSize: number;
  addedAt: number;
  blob: Blob;
}

export interface InputFileWithPath {
  file: File;
  relativePath?: string;
}

interface DirectoryHandlePermissionDescriptor {
  mode: 'read' | 'readwrite';
}

export interface DirectoryHandleWithPermissions extends FileSystemDirectoryHandle {
  queryPermission?: (desc: DirectoryHandlePermissionDescriptor) => Promise<PermissionState>;
  requestPermission?: (desc: DirectoryHandlePermissionDescriptor) => Promise<PermissionState>;
}

function openAudioDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(TRACKS_STORE)) {
        db.createObjectStore(TRACKS_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(HANDLES_STORE)) {
        db.createObjectStore(HANDLES_STORE, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(FAVORITES_STORE)) {
        db.createObjectStore(FAVORITES_STORE, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function buildTrackKey(fileName: string, fileSize: number, relativePath?: string): string {
  const normalized = (relativePath || fileName).toLowerCase().trim();
  return `local-${normalized}-${fileSize}`;
}

function recordToTrack(record: StoredTrackRecord): Track {
  return {
    id: record.id,
    title: record.title,
    artist: record.artist,
    album: record.album,
    duration: record.duration,
    source: 'local',
    streamUrl: URL.createObjectURL(record.blob),
    artworkUrl: record.artworkUrl,
    lyrics: record.lyrics,
    fileName: record.fileName,
    relativePath: record.relativePath,
    fileSize: record.fileSize,
    streamKind: 'Local MP3',
    addedAt: record.addedAt,
  };
}

export async function loadStoredLocalTracks(): Promise<{ tracks: Track[]; filteredCount: number }> {
  try {
    const db = await openAudioDb();
    const records = await new Promise<StoredTrackRecord[]>((resolve, reject) => {
      const tx = db.transaction(TRACKS_STORE, 'readonly');
      const store = tx.objectStore(TRACKS_STORE);
      const req = store.getAll();
      req.onsuccess = () => resolve((req.result as StoredTrackRecord[]) || []);
      req.onerror = () => reject(req.error);
    });

    const tracks: Track[] = [];
    let filteredCount = 0;

    for (const rec of records) {
      const exclusion = classifyAudioExclusion({
        fileName: rec.fileName,
        relativePath: rec.relativePath,
        title: rec.title,
        album: rec.album,
        duration: rec.duration,
      });
      if (exclusion) {
        filteredCount += 1;
        continue;
      }
      tracks.push(recordToTrack(rec));
    }

    tracks.sort((a, b) => a.title.localeCompare(b.title));
    return { tracks, filteredCount };
  } catch {
    return { tracks: [], filteredCount: 0 };
  }
}

export async function saveDirectoryHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  try {
    const db = await openAudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(HANDLES_STORE, 'readwrite');
      const store = tx.objectStore(HANDLES_STORE);
      store.put({ key: 'primary-music-dir', handle });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore storage errors if handle serialization isn't supported
  }
}

export async function getSavedDirectoryHandle(): Promise<DirectoryHandleWithPermissions | null> {
  try {
    const db = await openAudioDb();
    const entry = await new Promise<{ key: string; handle: DirectoryHandleWithPermissions } | undefined>(
      (resolve, reject) => {
        const tx = db.transaction(HANDLES_STORE, 'readonly');
        const store = tx.objectStore(HANDLES_STORE);
        const req = store.get('primary-music-dir');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      }
    );
    return entry?.handle || null;
  } catch {
    return null;
  }
}

export async function collectFilesFromDirectoryHandle(
  dirHandle: DirectoryHandleWithPermissions,
  prefix = ''
): Promise<InputFileWithPath[]> {
  const collected: InputFileWithPath[] = [];
  for await (const handle of dirHandle.values()) {
    const relPath = prefix ? `${prefix}/${handle.name}` : handle.name;
    if (handle.kind === 'file') {
      const file = await (handle as FileSystemFileHandle).getFile();
      collected.push({ file, relativePath: relPath });
    } else if (handle.kind === 'directory') {
      const subDir = handle as DirectoryHandleWithPermissions;
      const nested = await collectFilesFromDirectoryHandle(subDir, relPath);
      collected.push(...nested);
    }
  }
  return collected;
}

export async function collectFilesFromDataTransfer(
  items: DataTransferItemList
): Promise<InputFileWithPath[]> {
  const collected: InputFileWithPath[] = [];

  async function walkEntry(entry: FileSystemEntry, pathPrefix = ''): Promise<void> {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => {
        (entry as FileSystemFileEntry).file(resolve, reject);
      });
      collected.push({
        file,
        relativePath: pathPrefix ? `${pathPrefix}/${file.name}` : file.name,
      });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      const readBatch = (): Promise<FileSystemEntry[]> =>
        new Promise((resolve, reject) => reader.readEntries(resolve, reject));

      let batch = await readBatch();
      while (batch.length > 0) {
        const nextPrefix = pathPrefix ? `${pathPrefix}/${entry.name}` : entry.name;
        for (const child of batch) {
          await walkEntry(child, nextPrefix);
        }
        batch = await readBatch();
      }
    }
  }

  const entries: FileSystemEntry[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const webkitEntry = item.webkitGetAsEntry?.();
    if (webkitEntry) {
      entries.push(webkitEntry);
    } else {
      const file = item.getAsFile();
      if (file) {
        collected.push({ file, relativePath: file.name });
      }
    }
  }

  for (const entry of entries) {
    await walkEntry(entry);
  }

  return collected;
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0);
  });
}

export async function ingestFilesIntoLocalStorage(
  inputs: InputFileWithPath[],
  onBatchAdded?: (batch: Track[]) => void
): Promise<{ addedTracks: Track[]; summary: FilterSummary }> {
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

  let db: IDBDatabase | null = null;
  try {
    db = await openAudioDb();
  } catch {
    db = null;
  }

  const addedTracks: Track[] = [];
  const CHUNK_SIZE = 6;

  for (let offset = 0; offset < inputs.length; offset += CHUNK_SIZE) {
    const chunk = inputs.slice(offset, offset + CHUNK_SIZE);

    const processedChunk = await Promise.all(
      chunk.map(async (item): Promise<{ record: StoredTrackRecord; track: Track } | null> => {
        let tempObjectUrl = '';
        try {
          const relPath =
            item.relativePath ||
            (item.file as File & { webkitRelativePath?: string }).webkitRelativePath ||
            item.file.name;

          const initialExclusion = classifyAudioExclusion({
            fileName: item.file.name,
            relativePath: relPath,
            mimeType: item.file.type,
          });

          if (initialExclusion) {
            summary.filteredCount += 1;
            if (initialExclusion === 'non_mp3') summary.reasons.nonMp3 += 1;
            else if (initialExclusion === 'voice_recording') summary.reasons.voiceRecording += 1;
            else if (initialExclusion === 'call_recording') summary.reasons.callRecording += 1;
            else if (initialExclusion === 'system_audio') summary.reasons.systemAudio += 1;
            return null;
          }

          const tags = await parseMp3Metadata(item.file);
          const fallbackMeta = cleanFileTitle(item.file.name);
          const title = tags.title || fallbackMeta.title;
          const artist = tags.artist || fallbackMeta.artist;
          const album = tags.album || 'Local Library';

          tempObjectUrl = URL.createObjectURL(item.file);
          const duration = await probeAudioDuration(tempObjectUrl);

          const metaExclusion = classifyAudioExclusion({
            fileName: item.file.name,
            relativePath: relPath,
            mimeType: item.file.type,
            title,
            album,
            duration,
          });

          if (metaExclusion) {
            URL.revokeObjectURL(tempObjectUrl);
            summary.filteredCount += 1;
            if (metaExclusion === 'voice_recording') summary.reasons.voiceRecording += 1;
            else if (metaExclusion === 'call_recording') summary.reasons.callRecording += 1;
            else if (metaExclusion === 'system_audio') summary.reasons.systemAudio += 1;
            else if (metaExclusion === 'too_short') summary.reasons.tooShort += 1;
            return null;
          }

          const id = buildTrackKey(item.file.name, item.file.size, relPath);
          const addedAt = Date.now();
          const record: StoredTrackRecord = {
            id,
            title,
            artist,
            album,
            duration,
            artworkUrl: tags.artworkDataUrl,
            lyrics: tags.lyrics,
            fileName: item.file.name,
            relativePath: relPath,
            fileSize: item.file.size,
            addedAt,
            blob: item.file,
          };

          const track: Track = {
            id: record.id,
            title: record.title,
            artist: record.artist,
            album: record.album,
            duration: record.duration,
            source: 'local',
            streamUrl: tempObjectUrl,
            artworkUrl: record.artworkUrl,
            lyrics: record.lyrics,
            fileName: record.fileName,
            relativePath: record.relativePath,
            fileSize: record.fileSize,
            streamKind: 'Local MP3',
            addedAt,
          };

          return { record, track };
        } catch {
          if (tempObjectUrl) {
            URL.revokeObjectURL(tempObjectUrl);
          }
          return null;
        }
      })
    );

    const validItems = processedChunk.filter(
      (entry): entry is { record: StoredTrackRecord; track: Track } => entry !== null
    );

    if (validItems.length > 0 && db) {
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db!.transaction(TRACKS_STORE, 'readwrite');
          const store = tx.objectStore(TRACKS_STORE);
          for (const entry of validItems) {
            store.put(entry.record);
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } catch {
        // Still allow in-memory playback even if IndexedDB quota is exceeded
      }
    }

    if (validItems.length > 0) {
      const batchTracks = validItems.map((entry) => entry.track);
      summary.loadedCount += batchTracks.length;
      addedTracks.push(...batchTracks);
      onBatchAdded?.(batchTracks);
    }

    if (offset + CHUNK_SIZE < inputs.length) {
      await yieldToMainThread();
    }
  }

  return { addedTracks, summary };
}

export async function updateStoredTrackArtwork(
  id: string,
  updates: {
    artworkUrl: string;
    title?: string;
    artist?: string;
    album?: string;
  }
): Promise<void> {
  try {
    const db = await openAudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(TRACKS_STORE, 'readwrite');
      const store = tx.objectStore(TRACKS_STORE);
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const record = getReq.result as StoredTrackRecord | undefined;
        if (!record) return;
        const updated: StoredTrackRecord = {
          ...record,
          artworkUrl: updates.artworkUrl,
          title: updates.title || record.title,
          artist: updates.artist || record.artist,
          album: updates.album || record.album,
        };
        store.put(updated);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore storage update errors
  }
}

export async function removeStoredLocalTrack(id: string): Promise<void> {
  try {
    const db = await openAudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(TRACKS_STORE, 'readwrite');
      tx.objectStore(TRACKS_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore deletion failure
  }
}

export async function autoSyncSavedDirectory(): Promise<{
  addedTracks: Track[];
  summary: FilterSummary;
} | null> {
  const handle = await getSavedDirectoryHandle();
  if (!handle || !handle.queryPermission) return null;

  try {
    const state = await handle.queryPermission({ mode: 'read' });
    if (state !== 'granted') return null;

    const files = await collectFilesFromDirectoryHandle(handle);
    return await ingestFilesIntoLocalStorage(files);
  } catch {
    return null;
  }
}

export interface StoredFavoriteRecord {
  id: string;
  source: 'local' | 'online';
  favoritedAt: number;
  track?: Track;
}

export async function loadStoredFavoritesFromIdb(): Promise<StoredFavoriteRecord[]> {
  try {
    const db = await openAudioDb();
    return await new Promise<StoredFavoriteRecord[]>((resolve, reject) => {
      const tx = db.transaction(FAVORITES_STORE, 'readonly');
      const req = tx.objectStore(FAVORITES_STORE).getAll();
      req.onsuccess = () => resolve((req.result as StoredFavoriteRecord[]) || []);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function putStoredFavoriteInIdb(record: StoredFavoriteRecord): Promise<void> {
  try {
    const db = await openAudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(FAVORITES_STORE, 'readwrite');
      tx.objectStore(FAVORITES_STORE).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore IndexedDB quota/availability issues; localStorage remains synced
  }
}

export async function deleteStoredFavoriteInIdb(id: string): Promise<void> {
  try {
    const db = await openAudioDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(FAVORITES_STORE, 'readwrite');
      tx.objectStore(FAVORITES_STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore IndexedDB errors
  }
}

