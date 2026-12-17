import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AboutModal } from './components/AboutModal';
import { HeaderVisualizer } from './components/HeaderVisualizer';
import { OnlineSearchPopup } from './components/OnlineSearchPopup';
import { PlayerDeck } from './components/PlayerDeck';
import { TrackQueue } from './components/TrackQueue';
import type { AudioEnhancementSettings, ResolvedOutputDevice } from './types/audio';
import type {
  AutoLanguage,
  FilterSummary,
  OnlineSearchResult,
  QueueFilter,
  RepeatMode,
  Track,
} from './types/music';
import {
  AudioEnhancementPipeline,
  detectOutputDevice,
  loadAudioSettings,
} from './utils/audioEngine';
import {
  FAVORITES_STORAGE_KEY,
  readFavoritesSync,
  reconcileFavoritesWithIdb,
  syncFavoriteToggleToIdb,
  writeFavoritesSync,
} from './utils/favoritesStore';
import {
  autoSyncSavedDirectory,
  collectFilesFromDataTransfer,
  collectFilesFromDirectoryHandle,
  ingestFilesIntoLocalStorage,
  loadStoredLocalTracks,
  removeStoredLocalTrack,
  saveDirectoryHandle,
  updateStoredTrackArtwork,
  type DirectoryHandleWithPermissions,
} from './utils/localLibraryDb';
import {
  parseAndroidMp3Payload,
  registerAndroidMp3SelectionHandler,
  tryResolveAndroidUriViaBridge,
} from './utils/androidBridge';
import {
  fetchAutoLanguagePlaylist,
  fetchServerLocalLibrary,
  fetchTrackArtwork,
  markBackendUnavailable,
  resolvePlayableStreamUrl,
} from './utils/networkClient';

const AUTO_STATE_STORAGE_KEY = 'yky_auto_state_v1';
const VALID_AUTO_LANGUAGES: ReadonlySet<AutoLanguage> = new Set([
  'english',
  'hindi',
  'punjabi',
  'haryanvi',
  'hindi-bhakti',
  'punjabi-bhakti',
]);

interface PersistedAutoState {
  language: AutoLanguage;
  dayKey: string;
  fetchedAt: number;
  active: boolean;
}

function readPersistedAutoState(): PersistedAutoState | null {
  try {
    const raw = localStorage.getItem(AUTO_STATE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedAutoState>;
    if (
      !parsed ||
      !parsed.active ||
      !parsed.language ||
      !VALID_AUTO_LANGUAGES.has(parsed.language) ||
      typeof parsed.dayKey !== 'string' ||
      typeof parsed.fetchedAt !== 'number'
    ) {
      return null;
    }
    return {
      language: parsed.language,
      dayKey: parsed.dayKey,
      fetchedAt: parsed.fetchedAt,
      active: true,
    };
  } catch {
    return null;
  }
}

function writePersistedAutoState(state: PersistedAutoState | null): void {
  try {
    if (!state) {
      localStorage.removeItem(AUTO_STATE_STORAGE_KEY);
    } else {
      localStorage.setItem(AUTO_STATE_STORAGE_KEY, JSON.stringify(state));
    }
  } catch {
    // Ignore storage write errors
  }
}

function isNativeLocalSchemeUrl(url: string): boolean {
  const lower = url.trim().toLowerCase();
  return lower.startsWith('content://') || lower.startsWith('file://');
}

function shouldUseDirectNativeAudio(track: Track, playableUrl: string): boolean {
  if (track.source !== 'local') return false;
  if (playableUrl.startsWith('blob:') || playableUrl.startsWith('data:')) return false;
  return isNativeLocalSchemeUrl(playableUrl);
}

export default function App() {
  const initialAutoState = useMemo(() => readPersistedAutoState(), []);
  const [tracks, setTracks] = useState<Track[]>(() => readFavoritesSync().savedOnlineTracks);
  const [onlineQueue, setOnlineQueue] = useState<Track[] | null>(null);
  const [favoriteIds, setFavoriteIds] = useState<Set<string>>(
    () => new Set(readFavoritesSync().favoriteIds)
  );
  const [currentTrackId, setCurrentTrackId] = useState<string | null>(
    () => readFavoritesSync().savedOnlineTracks[0]?.id || null
  );
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [volume, setVolume] = useState(0.85);
  const [isMuted, setIsMuted] = useState(false);
  const [isShuffle, setIsShuffle] = useState(false);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('all');
  const [queueFilter, setQueueFilter] = useState<QueueFilter>('all');
  const [queueSearch, setQueueSearch] = useState('');
  const [isOnlineOpen, setIsOnlineOpen] = useState(false);
  const [isAboutOpen, setIsAboutOpen] = useState(false);
  const [isAutoMenuOpen, setIsAutoMenuOpen] = useState(false);
  const [autoLanguage, setAutoLanguage] = useState<AutoLanguage | null>(
    () => initialAutoState?.language || null
  );
  const [isLoadingAuto, setIsLoadingAuto] = useState(false);
  const [autoError, setAutoError] = useState<string | null>(null);
  const [isScanningLocal, setIsScanningLocal] = useState(false);
  const [lastScanSummary, setLastScanSummary] = useState<FilterSummary | null>(null);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const [audioSettings] = useState<AudioEnhancementSettings>(() => loadAudioSettings());
  const [resolvedDevice, setResolvedDevice] = useState<ResolvedOutputDevice>('speakers');

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const directAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeAudioTargetRef = useRef<'dsp' | 'direct'>('dsp');
  const pipelineRef = useRef<AudioEnhancementPipeline | null>(null);
  const dragCounterRef = useRef(0);
  const attemptedArtworkIdsRef = useRef<Set<string>>(new Set());
  const artworkQueueRef = useRef<Track[]>([]);
  const activeArtworkWorkersRef = useRef(0);
  const isMountedRef = useRef(true);
  const autoDayKeyRef = useRef<string | null>(initialAutoState?.dayKey || null);
  const autoFetchedAtRef = useRef<number | null>(initialAutoState?.fetchedAt || null);
  const favoriteIdsRef = useRef<Set<string>>(favoriteIds);
  favoriteIdsRef.current = favoriteIds;
  const tracksRef = useRef<Track[]>(tracks);
  tracksRef.current = tracks;
  const onlineQueueRef = useRef<Track[] | null>(onlineQueue);
  onlineQueueRef.current = onlineQueue;
  const autoTrackIdsRef = useRef<Set<string>>(new Set());
  const playbackRequestIdRef = useRef(0);
  const autoRequestSeqRef = useRef(0);
  const autoAbortControllerRef = useRef<AbortController | null>(null);
  const streamRetryCountRef = useRef(0);
  const streamRetryTimerRef = useRef<number | null>(null);
  const lastKnownPosRef = useRef(0);
  const directFallbackTriedTrackIdsRef = useRef<Set<string>>(new Set());
  const bridgeReadTriedTrackIdsRef = useRef<Set<string>>(new Set());

  const currentTrack = useMemo(
    () => tracks.find((t) => t.id === currentTrackId) || null,
    [tracks, currentTrackId]
  );

  const currentTrackRef = useRef<Track | null>(currentTrack);
  currentTrackRef.current = currentTrack;
  const repeatModeRef = useRef<RepeatMode>(repeatMode);
  repeatModeRef.current = repeatMode;

  const queuedIds = useMemo(() => new Set(tracks.map((t) => t.id)), [tracks]);

  const getActiveAudioEl = useCallback(
    () =>
      activeAudioTargetRef.current === 'direct' ? directAudioRef.current : audioRef.current,
    []
  );

  const getPlaybackTime = useCallback(() => getActiveAudioEl()?.currentTime || 0, [getActiveAudioEl]);
  const getPlaybackRate = useCallback(() => getActiveAudioEl()?.playbackRate || 1, [getActiveAudioEl]);

  // Auto-detect connected Bluetooth vs Device Speakers
  useEffect(() => {
    let active = true;
    const refreshDevice = async () => {
      const info = await detectOutputDevice();
      if (!active) return;
      setResolvedDevice(info.resolved);
    };

    void refreshDevice();
    navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevice);
    return () => {
      active = false;
      navigator.mediaDevices?.removeEventListener?.('devicechange', refreshDevice);
    };
  }, []);

  // Apply DSP parameters automatically on device change
  useEffect(() => {
    pipelineRef.current?.applySettings(audioSettings, resolvedDevice);
  }, [audioSettings, resolvedDevice]);

  const lockLandscapeOrientation = useCallback(() => {
    try {
      const orientation = window.screen?.orientation as
        | (ScreenOrientation & { lock?: (mode: string) => Promise<void> })
        | undefined;
      if (orientation?.lock) {
        void orientation.lock('landscape').catch(() => {
          // Browsers outside installed PWA / fullscreen may reject orientation.lock
        });
      }
    } catch {
      // Orientation lock API not supported
    }
  }, []);

  useEffect(() => {
    const isStandalone =
      window.matchMedia?.('(display-mode: standalone)').matches ||
      (window.navigator as Navigator & { standalone?: boolean }).standalone === true;
    if (isStandalone) {
      lockLandscapeOrientation();
    }
  }, [lockLandscapeOrientation]);

  const ensureAudioGraph = useCallback(() => {
    lockLandscapeOrientation();
    const audioEl = audioRef.current;
    if (!audioEl) return;

    if (!pipelineRef.current) {
      try {
        const pipeline = new AudioEnhancementPipeline(audioEl);
        pipeline.applySettings(audioSettings, resolvedDevice);
        pipelineRef.current = pipeline;
        setAnalyser(pipeline.analyser);
      } catch {
        return;
      }
    }

    pipelineRef.current.resumeIfNeeded();
  }, [audioSettings, resolvedDevice, lockLandscapeOrientation]);

  const mergeTracks = useCallback((incoming: Track[]) => {
    if (incoming.length === 0) return;
    setTracks((prev) => {
      const map = new Map<string, Track>();
      for (const t of prev) map.set(t.id, t);
      for (const t of incoming) {
        if (!map.has(t.id)) {
          map.set(t.id, t);
        }
      }
      return Array.from(map.values());
    });
  }, []);

  // Automatically load MP3 files from local storage (IndexedDB, saved folder, and optional backend local-music)
  useEffect(() => {
    let active = true;

    async function bootLocalLibrary() {
      const [idbResult, serverTracks] = await Promise.all([
        loadStoredLocalTracks(),
        fetchServerLocalLibrary(),
      ]);

      if (!active) return;

      const initialTracks = [...idbResult.tracks, ...serverTracks];
      if (initialTracks.length > 0) {
        mergeTracks(initialTracks);
        setCurrentTrackId((prev) => prev || initialTracks[0].id);
      }

      // Reconcile favorites from IndexedDB backup so both Local MP3s and online streams persist reliably
      const reconciled = await reconcileFavoritesWithIdb(favoriteIdsRef.current, [
        ...tracksRef.current,
        ...initialTracks,
      ]);
      if (active) {
        if (reconciled.restoredOnlineTracks.length > 0) {
          mergeTracks(reconciled.restoredOnlineTracks);
          setCurrentTrackId((prev) => prev || reconciled.restoredOnlineTracks[0].id);
        }
        if (reconciled.mergedIds.size !== favoriteIdsRef.current.size) {
          favoriteIdsRef.current = reconciled.mergedIds;
          setFavoriteIds(reconciled.mergedIds);
        }
      }

      // Silently rescan any previously authorized directory handle
      const synced = await autoSyncSavedDirectory();
      if (active && synced && synced.addedTracks.length > 0) {
        mergeTracks(synced.addedTracks);
        setCurrentTrackId((prev) => prev || synced.addedTracks[0].id);
      }
    }

    void bootLocalLibrary();
    return () => {
      active = false;
    };
  }, [mergeTracks]);

  // Keep favorite tracks synchronized across tabs/windows
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== FAVORITES_STORAGE_KEY) return;
      const synced = readFavoritesSync();
      const nextIds = new Set(synced.favoriteIds);
      favoriteIdsRef.current = nextIds;
      setFavoriteIds(nextIds);
      if (synced.savedOnlineTracks.length > 0) {
        mergeTracks(synced.savedOnlineTracks);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [mergeTracks]);

  const handleToggleFavorite = useCallback((track: Track) => {
    const currentSet = favoriteIdsRef.current;
    const nextSet = new Set(currentSet);
    const isNowFavorite = !nextSet.has(track.id);
    if (isNowFavorite) {
      nextSet.add(track.id);
    } else {
      nextSet.delete(track.id);
    }

    const currentList = tracksRef.current;
    const hasTrack = currentList.some((t) => t.id === track.id);
    const nextList = hasTrack ? currentList : [track, ...currentList];
    if (!hasTrack) {
      setTracks(nextList);
    }

    favoriteIdsRef.current = nextSet;
    setFavoriteIds(nextSet);

    writeFavoritesSync(nextSet, nextList);
    syncFavoriteToggleToIdb(track, isNowFavorite);
  }, []);

  // Automated cover artwork retrieval for local tracks missing embedded art
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const pumpArtworkQueue = useCallback(() => {
    const MAX_CONCURRENCY = 3;

    const runNext = async () => {
      while (isMountedRef.current && artworkQueueRef.current.length > 0) {
        const track = artworkQueueRef.current.shift();
        if (!track) continue;

        try {
          const data = await fetchTrackArtwork(track);
          if (!isMountedRef.current || !data.artworkUrl) continue;

          const artworkUrl = data.artworkUrl;
          const isPlaceholderTitle =
            /^(track|song|audio|music|untitled|unknown|recording|voice|file|clip)[\s_-]*\d*$/i.test(
              track.title.trim()
            );
          const isPlaceholderArtist = [
            'local library',
            'local storage',
            'unknown artist',
            'unknown',
            'independent artist',
          ].includes(track.artist.trim().toLowerCase());
          const isPlaceholderAlbum = ['local library', 'local storage', 'single'].includes(
            track.album.trim().toLowerCase()
          );

          const enrichedTitle =
            isPlaceholderTitle && data.matchedTitle ? data.matchedTitle : undefined;
          const enrichedArtist =
            isPlaceholderArtist && data.matchedArtist ? data.matchedArtist : undefined;
          const enrichedAlbum =
            isPlaceholderAlbum && data.matchedAlbum ? data.matchedAlbum : undefined;

          setTracks((prev) =>
            prev.map((item) =>
              item.id === track.id
                ? {
                    ...item,
                    artworkUrl,
                    title: enrichedTitle || item.title,
                    artist: enrichedArtist || item.artist,
                    album: enrichedAlbum || item.album,
                  }
                : item
            )
          );

          if (!track.id.startsWith('server-local-')) {
            void updateStoredTrackArtwork(track.id, {
              artworkUrl,
              title: enrichedTitle,
              artist: enrichedArtist,
              album: enrichedAlbum,
            });
          }
        } catch {
          // Gracefully skip tracks whose artwork cannot be resolved
        }
      }
    };

    while (
      activeArtworkWorkersRef.current < MAX_CONCURRENCY &&
      artworkQueueRef.current.length > 0
    ) {
      activeArtworkWorkersRef.current += 1;
      void runNext().finally(() => {
        activeArtworkWorkersRef.current = Math.max(0, activeArtworkWorkersRef.current - 1);
        if (isMountedRef.current && artworkQueueRef.current.length > 0) {
          pumpArtworkQueue();
        }
      });
    }
  }, []);

  useEffect(() => {
    const pendingLocal = tracks.filter(
      (t) => t.source === 'local' && !t.artworkUrl && !attemptedArtworkIdsRef.current.has(t.id)
    );
    if (pendingLocal.length === 0) return;

    // Prioritize the currently active track first, then queue order
    pendingLocal.sort((a, b) => {
      if (a.id === currentTrackId) return -1;
      if (b.id === currentTrackId) return 1;
      return 0;
    });

    for (const track of pendingLocal) {
      attemptedArtworkIdsRef.current.add(track.id);
      if (track.id === currentTrackId) {
        artworkQueueRef.current.unshift(track);
      } else {
        artworkQueueRef.current.push(track);
      }
    }

    pumpArtworkQueue();
  }, [tracks, currentTrackId, pumpArtworkQueue]);

  const playTrack = useCallback(
    (track: Track) => {
      const dspEl = audioRef.current;
      const directEl = directAudioRef.current;
      if (!dspEl && !directEl) return;

      if (streamRetryTimerRef.current !== null) {
        window.clearTimeout(streamRetryTimerRef.current);
        streamRetryTimerRef.current = null;
      }
      streamRetryCountRef.current = 0;
      lastKnownPosRef.current = 0;
      directFallbackTriedTrackIdsRef.current.delete(track.id);

      const reqId = ++playbackRequestIdRef.current;
      const playableUrl = resolvePlayableStreamUrl(track.streamUrl);
      const useDirect = Boolean(directEl) && shouldUseDirectNativeAudio(track, playableUrl);
      const target: 'dsp' | 'direct' = useDirect ? 'direct' : 'dsp';
      const targetEl = target === 'direct' ? directEl : dspEl;
      const otherEl = target === 'direct' ? dspEl : directEl;
      if (!targetEl) return;

      activeAudioTargetRef.current = target;
      if (otherEl && !otherEl.paused) {
        otherEl.pause();
      }

      if (target === 'dsp') {
        ensureAudioGraph();
      } else {
        lockLandscapeOrientation();
      }

      setCurrentTrackId(track.id);
      setCurrentTime(0);
      setDuration(track.duration || 0);
      setIsBuffering(track.source === 'online');

      let resolvedHref = playableUrl;
      try {
        resolvedHref = new URL(playableUrl, window.location.href).href;
      } catch {
        resolvedHref = playableUrl;
      }

      if (targetEl.src !== resolvedHref) {
        targetEl.src = playableUrl;
        targetEl.load();
      } else {
        targetEl.currentTime = 0;
      }

      void targetEl
        .play()
        .then(() => {
          if (reqId !== playbackRequestIdRef.current) return;
          setIsPlaying(true);
          setIsBuffering(false);
        })
        .catch(() => {
          if (reqId !== playbackRequestIdRef.current) return;
          setIsPlaying(false);
          setIsBuffering(false);
        });
    },
    [ensureAudioGraph, lockLandscapeOrientation]
  );

  const handleTogglePlay = useCallback(() => {
    if (!currentTrack && tracks.length > 0) {
      playTrack(tracks[0]);
      return;
    }
    if (!currentTrack) return;

    const playableUrl = resolvePlayableStreamUrl(currentTrack.streamUrl);
    const useDirect =
      Boolean(directAudioRef.current) &&
      (shouldUseDirectNativeAudio(currentTrack, playableUrl) ||
        directFallbackTriedTrackIdsRef.current.has(currentTrack.id));
    const target: 'dsp' | 'direct' = useDirect ? 'direct' : 'dsp';
    const targetEl = target === 'direct' ? directAudioRef.current : audioRef.current;
    const otherEl = target === 'direct' ? audioRef.current : directAudioRef.current;
    if (!targetEl) return;

    activeAudioTargetRef.current = target;
    if (otherEl && !otherEl.paused) {
      otherEl.pause();
    }

    const reqId = ++playbackRequestIdRef.current;
    if (target === 'dsp') {
      ensureAudioGraph();
    } else {
      lockLandscapeOrientation();
    }

    if (targetEl.paused) {
      if (!targetEl.src) {
        targetEl.src = playableUrl;
        targetEl.load();
      }
      void targetEl
        .play()
        .then(() => {
          if (reqId !== playbackRequestIdRef.current) return;
          setIsPlaying(true);
        })
        .catch(() => {
          if (reqId !== playbackRequestIdRef.current) return;
          setIsPlaying(false);
        });
    } else {
      targetEl.pause();
      setIsPlaying(false);
    }
  }, [currentTrack, tracks, playTrack, ensureAudioGraph, lockLandscapeOrientation]);

  const handleNext = useCallback(() => {
    const activeOnlineQueue = onlineQueueRef.current;
    const isUsingOnlineQueue = Boolean(
      activeOnlineQueue &&
        activeOnlineQueue.length > 0 &&
        currentTrackId &&
        activeOnlineQueue.some((t) => t.id === currentTrackId)
    );
    const playbackList = isUsingOnlineQueue && activeOnlineQueue ? activeOnlineQueue : tracks;
    if (playbackList.length === 0) return;

    const currentIndex = playbackList.findIndex((t) => t.id === currentTrackId);

    if (isShuffle && playbackList.length > 1) {
      let nextIdx = Math.floor(Math.random() * playbackList.length);
      if (nextIdx === currentIndex) {
        nextIdx = (currentIndex + 1) % playbackList.length;
      }
      playTrack(playbackList[nextIdx]);
      return;
    }

    const nextIdx = currentIndex >= 0 ? (currentIndex + 1) % playbackList.length : 0;
    if (currentIndex === playbackList.length - 1 && repeatMode === 'off') {
      setIsPlaying(false);
      return;
    }
    playTrack(playbackList[nextIdx]);
  }, [tracks, onlineQueue, currentTrackId, isShuffle, repeatMode, playTrack]);

  const handleNextRef = useRef(handleNext);
  handleNextRef.current = handleNext;

  const handlePrev = useCallback(() => {
    const activeOnlineQueue = onlineQueueRef.current;
    const isUsingOnlineQueue = Boolean(
      activeOnlineQueue &&
        activeOnlineQueue.length > 0 &&
        currentTrackId &&
        activeOnlineQueue.some((t) => t.id === currentTrackId)
    );
    const playbackList = isUsingOnlineQueue && activeOnlineQueue ? activeOnlineQueue : tracks;
    if (playbackList.length === 0) return;

    const activeEl = getActiveAudioEl();
    if (activeEl && activeEl.currentTime > 4) {
      activeEl.currentTime = 0;
      setCurrentTime(0);
      return;
    }
    const currentIndex = playbackList.findIndex((t) => t.id === currentTrackId);
    const prevIdx = currentIndex > 0 ? currentIndex - 1 : playbackList.length - 1;
    playTrack(playbackList[prevIdx]);
  }, [tracks, onlineQueue, currentTrackId, playTrack, getActiveAudioEl]);

  // Sync audio element volume & mute across both DSP and direct native elements
  useEffect(() => {
    for (const el of [audioRef.current, directAudioRef.current]) {
      if (!el) continue;
      el.volume = volume;
      el.muted = isMuted;
    }
  }, [volume, isMuted]);

  // Preload initial track src cleanly without autoplaying
  useEffect(() => {
    if (!currentTrack) return;
    const playableUrl = resolvePlayableStreamUrl(currentTrack.streamUrl);
    const useDirect =
      Boolean(directAudioRef.current) && shouldUseDirectNativeAudio(currentTrack, playableUrl);
    const targetEl = useDirect ? directAudioRef.current : audioRef.current;
    if (!targetEl) return;
    activeAudioTargetRef.current = useDirect ? 'direct' : 'dsp';
    if (!targetEl.src) {
      targetEl.src = playableUrl;
    }
  }, [currentTrack]);

  // Wire stable <audio> media events with automatic CORS-free native fallback & stream retry
  useEffect(() => {
    const dspEl = audioRef.current;
    const directEl = directAudioRef.current;
    const cleanups: Array<() => void> = [];

    const bindElement = (audioEl: HTMLAudioElement, target: 'dsp' | 'direct') => {
      const isCurrentTarget = () => activeAudioTargetRef.current === target;

      const onTimeUpdate = () => {
        if (!isCurrentTarget()) return;
        const t = audioEl.currentTime || 0;
        lastKnownPosRef.current = t;
        setCurrentTime(t);
      };

      const onLoadedMetadata = () => {
        if (!isCurrentTarget()) return;
        if (Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
          setDuration(audioEl.duration);
          const activeTrack = currentTrackRef.current;
          if (activeTrack && activeTrack.duration === 0) {
            const rounded = Math.round(audioEl.duration);
            setTracks((prev) =>
              prev.map((t) =>
                t.id === activeTrack.id && t.duration === 0 ? { ...t, duration: rounded } : t
              )
            );
          }
        }
      };

      const onWaiting = () => {
        if (!isCurrentTarget()) return;
        setIsBuffering(true);
      };

      const onPlaying = () => {
        if (!isCurrentTarget()) return;
        if (target === 'dsp') {
          ensureAudioGraph();
        }
        streamRetryCountRef.current = 0;
        setIsBuffering(false);
        setIsPlaying(true);
      };

      const onPause = () => {
        if (!isCurrentTarget()) return;
        setIsPlaying(false);
      };

      const onEnded = () => {
        if (!isCurrentTarget()) return;
        if (repeatModeRef.current === 'one') {
          audioEl.currentTime = 0;
          void audioEl.play().catch(() => setIsPlaying(false));
        } else {
          handleNextRef.current();
        }
      };

      const onError = () => {
        if (!isCurrentTarget()) return;
        const activeTrack = currentTrackRef.current;
        const reqId = playbackRequestIdRef.current;

        // Fallback 1: If a local Android URI on DSP <audio crossOrigin="anonymous"> failed due to CORS,
        // seamlessly switch to the non-CORS native <audio> element.
        if (
          target === 'dsp' &&
          activeTrack?.source === 'local' &&
          directEl &&
          !activeTrack.streamUrl.startsWith('blob:') &&
          !activeTrack.streamUrl.startsWith('data:') &&
          !directFallbackTriedTrackIdsRef.current.has(activeTrack.id)
        ) {
          directFallbackTriedTrackIdsRef.current.add(activeTrack.id);
          activeAudioTargetRef.current = 'direct';
          audioEl.pause();
          const directUrl = resolvePlayableStreamUrl(activeTrack.streamUrl);
          directEl.src = directUrl;
          directEl.load();
          void directEl
            .play()
            .then(() => {
              if (reqId === playbackRequestIdRef.current) {
                setIsPlaying(true);
                setIsBuffering(false);
              }
            })
            .catch(() => {
              if (reqId === playbackRequestIdRef.current) {
                setIsPlaying(false);
                setIsBuffering(false);
              }
            });
          return;
        }

        // Fallback 2: If a native content:// or file:// URI failed directly (e.g. allowContentAccess disabled),
        // ask Android JS bridge to read bytes into a same-origin blob: File if supported.
        if (
          activeTrack?.source === 'local' &&
          isNativeLocalSchemeUrl(activeTrack.streamUrl) &&
          !bridgeReadTriedTrackIdsRef.current.has(activeTrack.id)
        ) {
          bridgeReadTriedTrackIdsRef.current.add(activeTrack.id);
          const fallbackName = activeTrack.fileName || `${activeTrack.title || 'track'}.mp3`;
          void tryResolveAndroidUriViaBridge(activeTrack.streamUrl, fallbackName).then((file) => {
            if (!file) return;
            const blobUrl = URL.createObjectURL(file);
            setTracks((prev) =>
              prev.map((item) =>
                item.id === activeTrack.id ? { ...item, streamUrl: blobUrl } : item
              )
            );
            if (reqId === playbackRequestIdRef.current && dspEl) {
              activeAudioTargetRef.current = 'dsp';
              directEl?.pause();
              ensureAudioGraph();
              dspEl.src = blobUrl;
              dspEl.load();
              void dspEl
                .play()
                .then(() => {
                  if (reqId === playbackRequestIdRef.current) {
                    setIsPlaying(true);
                    setIsBuffering(false);
                  }
                })
                .catch(() => {
                  if (reqId === playbackRequestIdRef.current) {
                    setIsPlaying(false);
                    setIsBuffering(false);
                  }
                });
            }
          });
          return;
        }

        if (
          activeTrack?.source === 'online' &&
          streamRetryCountRef.current < 2 &&
          (typeof navigator === 'undefined' || navigator.onLine !== false)
        ) {
          const attempt = streamRetryCountRef.current;
          streamRetryCountRef.current += 1;
          const resumeAt = lastKnownPosRef.current;
          const wasBackendStream =
            activeTrack.streamUrl.startsWith('/api/online/stream') ||
            activeTrack.streamUrl.startsWith('./api/online/stream');
          if (wasBackendStream) {
            markBackendUnavailable();
          }
          const retryUrl = resolvePlayableStreamUrl(
            activeTrack.streamUrl,
            wasBackendStream,
            attempt + 1
          );

          if (streamRetryTimerRef.current !== null) {
            window.clearTimeout(streamRetryTimerRef.current);
          }
          streamRetryTimerRef.current = window.setTimeout(() => {
            streamRetryTimerRef.current = null;
            if (
              reqId !== playbackRequestIdRef.current ||
              currentTrackRef.current?.id !== activeTrack.id
            ) {
              return;
            }
            audioEl.src = retryUrl;
            audioEl.load();
            if (resumeAt > 2) {
              audioEl.currentTime = resumeAt;
            }
            void audioEl
              .play()
              .then(() => {
                if (reqId === playbackRequestIdRef.current) {
                  setIsPlaying(true);
                  setIsBuffering(false);
                }
              })
              .catch(() => {
                if (reqId === playbackRequestIdRef.current) {
                  setIsPlaying(false);
                  setIsBuffering(false);
                }
              });
          }, 700 * (attempt + 1));
          return;
        }

        setIsBuffering(false);
        setIsPlaying(false);
      };

      const onRateChange = () => {
        if (!isCurrentTarget()) return;
        const rate = audioEl.playbackRate;
        if (Number.isFinite(rate) && rate > 0) {
          setPlaybackRate(rate);
        }
      };

      const onSeeked = () => {
        if (!isCurrentTarget()) return;
        const t = audioEl.currentTime || 0;
        lastKnownPosRef.current = t;
        setCurrentTime(t);
      };

      audioEl.addEventListener('timeupdate', onTimeUpdate);
      audioEl.addEventListener('loadedmetadata', onLoadedMetadata);
      audioEl.addEventListener('waiting', onWaiting);
      audioEl.addEventListener('playing', onPlaying);
      audioEl.addEventListener('pause', onPause);
      audioEl.addEventListener('ended', onEnded);
      audioEl.addEventListener('error', onError);
      audioEl.addEventListener('ratechange', onRateChange);
      audioEl.addEventListener('seeked', onSeeked);

      cleanups.push(() => {
        audioEl.removeEventListener('timeupdate', onTimeUpdate);
        audioEl.removeEventListener('loadedmetadata', onLoadedMetadata);
        audioEl.removeEventListener('waiting', onWaiting);
        audioEl.removeEventListener('playing', onPlaying);
        audioEl.removeEventListener('pause', onPause);
        audioEl.removeEventListener('ended', onEnded);
        audioEl.removeEventListener('error', onError);
        audioEl.removeEventListener('ratechange', onRateChange);
        audioEl.removeEventListener('seeked', onSeeked);
      });
    };

    if (dspEl) bindElement(dspEl, 'dsp');
    if (directEl) bindElement(directEl, 'direct');

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
      if (streamRetryTimerRef.current !== null) {
        window.clearTimeout(streamRetryTimerRef.current);
        streamRetryTimerRef.current = null;
      }
    };
  }, [ensureAudioGraph]);

  // Revoke local blob URLs cleanly on full unmount
  useEffect(() => {
    return () => {
      autoAbortControllerRef.current?.abort();
      for (const t of tracksRef.current) {
        if (t.streamUrl.startsWith('blob:')) {
          URL.revokeObjectURL(t.streamUrl);
        }
      }
      if (pipelineRef.current?.context && pipelineRef.current.context.state !== 'closed') {
        void pipelineRef.current.context.close().catch(() => {});
      }
    };
  }, []);

  // Global keyboard shortcuts (Space, Left/Right, Escape)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInput =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.isContentEditable;

      if (e.key === 'Escape' && isAboutOpen) {
        setIsAboutOpen(false);
        return;
      }

      if (e.key === 'Escape' && isOnlineOpen) {
        setIsOnlineOpen(false);
        return;
      }

      if (isInput || isAboutOpen) return;

      if (e.code === 'Space') {
        e.preventDefault();
        handleTogglePlay();
      } else if (e.key === 'ArrowRight') {
        const activeEl = getActiveAudioEl();
        if (activeEl) {
          activeEl.currentTime = Math.min(activeEl.duration || 0, activeEl.currentTime + 5);
        }
      } else if (e.key === 'ArrowLeft') {
        const activeEl = getActiveAudioEl();
        if (activeEl) {
          activeEl.currentTime = Math.max(0, activeEl.currentTime - 5);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleTogglePlay, isAboutOpen, isOnlineOpen, getActiveAudioEl]);

  const handleSyncLocalFolder = async (): Promise<boolean> => {
    const pickerFn = (
      window as unknown as {
        showDirectoryPicker?: (opts?: { mode?: 'read' }) => Promise<DirectoryHandleWithPermissions>;
      }
    ).showDirectoryPicker;
    if (!pickerFn) return false;

    try {
      const dirHandle = await pickerFn({ mode: 'read' });
      setIsScanningLocal(true);
      await saveDirectoryHandle(dirHandle);
      const files = await collectFilesFromDirectoryHandle(dirHandle);
      const { addedTracks, summary } = await ingestFilesIntoLocalStorage(files, (batch) => {
        mergeTracks(batch);
        setCurrentTrackId((prev) => prev || batch[0]?.id || null);
      });
      setLastScanSummary(summary);
      if (!currentTrackId && addedTracks.length > 0) {
        setCurrentTrackId(addedTracks[0].id);
      }
      return true;
    } catch (err) {
      // If user intentionally cancelled the native picker, do not re-open a fallback dialog;
      // otherwise signal false so WebView / static environments fall back cleanly to <input>.
      if (err instanceof DOMException && err.name === 'AbortError') {
        return true;
      }
      return false;
    } finally {
      setIsScanningLocal(false);
    }
  };

  const handleImportFiles = async (fileList: FileList) => {
    const inputs = Array.from(fileList).map((file) => ({
      file,
      relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    }));
    setIsScanningLocal(true);
    try {
      const { addedTracks, summary } = await ingestFilesIntoLocalStorage(inputs, (batch) => {
        mergeTracks(batch);
        setCurrentTrackId((prev) => prev || batch[0]?.id || null);
      });
      setLastScanSummary(summary);
      if (addedTracks.length > 0 && !isPlaying) {
        onlineQueueRef.current = null;
        setOnlineQueue(null);
        playTrack(addedTracks[0]);
      } else if (!currentTrackId && addedTracks.length > 0) {
        setCurrentTrackId(addedTracks[0].id);
      }
    } catch {
      // Prevent file import errors from breaking UI state
    } finally {
      setIsScanningLocal(false);
    }
  };

  // Register Android WebView JS bridge callback so native picker selections add & play immediately
  useEffect(() => {
    return registerAndroidMp3SelectionHandler((payload) => {
      void (async () => {
        setIsScanningLocal(true);
        try {
          const parsed = parseAndroidMp3Payload(payload);
          const newlyAdded: Track[] = [];
          const combinedSummary: FilterSummary = {
            loadedCount: parsed.summary.loadedCount,
            filteredCount: parsed.summary.filteredCount,
            reasons: { ...parsed.summary.reasons },
          };

          if (parsed.uriTracks.length > 0) {
            mergeTracks(parsed.uriTracks);
            newlyAdded.push(...parsed.uriTracks);
          }

          if (parsed.filesForIngestion.length > 0) {
            const { addedTracks, summary } = await ingestFilesIntoLocalStorage(
              parsed.filesForIngestion,
              (batch) => {
                mergeTracks(batch);
              }
            );
            newlyAdded.push(...addedTracks);
            combinedSummary.loadedCount += summary.loadedCount;
            combinedSummary.filteredCount += summary.filteredCount;
            combinedSummary.reasons.nonMp3 += summary.reasons.nonMp3;
            combinedSummary.reasons.voiceRecording += summary.reasons.voiceRecording;
            combinedSummary.reasons.callRecording += summary.reasons.callRecording;
            combinedSummary.reasons.systemAudio += summary.reasons.systemAudio;
            combinedSummary.reasons.tooShort += summary.reasons.tooShort;
          }

          if (combinedSummary.loadedCount > 0 || combinedSummary.filteredCount > 0) {
            setLastScanSummary(combinedSummary);
          }

          if (newlyAdded.length > 0) {
            onlineQueueRef.current = null;
            setOnlineQueue(null);
            setQueueFilter((prev) =>
              prev === 'online' || prev === 'favorite' ? 'local' : prev
            );
            playTrack(newlyAdded[0]);
          }
        } catch {
          // Gracefully ignore malformed native payloads
        } finally {
          setIsScanningLocal(false);
        }
      })();
    });
  }, [mergeTracks, playTrack]);

  const handleRemoveTrack = (track: Track) => {
    if (favoriteIdsRef.current.has(track.id)) {
      const nextSet = new Set(favoriteIdsRef.current);
      nextSet.delete(track.id);
      favoriteIdsRef.current = nextSet;
      setFavoriteIds(nextSet);
      writeFavoritesSync(
        nextSet,
        tracksRef.current.filter((t) => t.id !== track.id)
      );
      syncFavoriteToggleToIdb(track, false);
    }

    const remainingOnlineQueue = onlineQueueRef.current
      ? onlineQueueRef.current.filter((t) => t.id !== track.id)
      : null;
    if (onlineQueueRef.current) {
      const nextQueue =
        remainingOnlineQueue && remainingOnlineQueue.length > 0 ? remainingOnlineQueue : null;
      onlineQueueRef.current = nextQueue;
      setOnlineQueue(nextQueue);
    }

    if (track.source === 'local') {
      void removeStoredLocalTrack(track.id);
      if (track.streamUrl.startsWith('blob:')) {
        URL.revokeObjectURL(track.streamUrl);
      }
    }
    setTracks((prev) => {
      const remaining = prev.filter((t) => t.id !== track.id);
      if (track.id === currentTrackId) {
        if (remainingOnlineQueue && remainingOnlineQueue.length > 0) {
          playTrack(remainingOnlineQueue[0]);
        } else if (remaining.length > 0) {
          playTrack(remaining[0]);
        } else {
          audioRef.current?.pause();
          directAudioRef.current?.pause();
          setIsPlaying(false);
          setCurrentTrackId(null);
          setCurrentTime(0);
          setDuration(0);
        }
      }
      return remaining;
    });
  };

  const toOnlineTrack = useCallback(
    (item: OnlineSearchResult): Track => ({
      id: item.id,
      title: item.title,
      artist: item.artist,
      album: item.album,
      duration: item.duration,
      source: 'online',
      streamUrl: item.streamUrl,
      artworkUrl: item.artworkUrl,
      streamKind: item.streamKind,
      year: item.year,
      addedAt: Date.now(),
    }),
    []
  );

  const handleStreamOnlineNow = (
    item: OnlineSearchResult,
    searchResults: OnlineSearchResult[] = []
  ) => {
    const mappedResults = searchResults.map(toOnlineTrack);
    const clickedIdx = mappedResults.findIndex((t) => t.id === item.id);
    const clickedTrack = clickedIdx >= 0 ? mappedResults[clickedIdx] : toOnlineTrack(item);
    const remainingAfter = clickedIdx >= 0 ? mappedResults.slice(clickedIdx + 1) : [];

    // Deduplicate while preserving exact order: clicked track followed by remaining search results
    const seenIds = new Set<string>();
    const nextOnlineQueue: Track[] = [];
    for (const candidate of [clickedTrack, ...remainingAfter]) {
      if (!seenIds.has(candidate.id)) {
        seenIds.add(candidate.id);
        nextOnlineQueue.push(candidate);
      }
    }

    autoTrackIdsRef.current = new Set();
    setAutoLanguage(null);
    setAutoError(null);
    writePersistedAutoState(null);
    onlineQueueRef.current = nextOnlineQueue;
    setOnlineQueue(nextOnlineQueue);

    setTracks((prev) => [
      ...nextOnlineQueue,
      ...prev.filter(
        (t) => !seenIds.has(t.id) && (t.source === 'local' || favoriteIdsRef.current.has(t.id))
      ),
    ]);

    playTrack(clickedTrack);
  };

  const handleQueueOnlineTrack = (item: OnlineSearchResult) => {
    const track = toOnlineTrack(item);
    mergeTracks([track]);
    if (onlineQueueRef.current && !onlineQueueRef.current.some((t) => t.id === track.id)) {
      const appended = [...onlineQueueRef.current, track];
      onlineQueueRef.current = appended;
      setOnlineQueue(appended);
    }
    if (!currentTrackId) {
      setCurrentTrackId(track.id);
    }
  };

  const handleSelectTrackFromQueue = useCallback(
    (track: Track) => {
      if (autoTrackIdsRef.current.has(track.id)) {
        setIsOnlineOpen(false);
        setIsAutoMenuOpen(false);
      }
      if (onlineQueueRef.current && !onlineQueueRef.current.some((t) => t.id === track.id)) {
        onlineQueueRef.current = null;
        setOnlineQueue(null);
      }
      playTrack(track);
    },
    [playTrack]
  );

  const getLocalDateKey = () => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
      now.getDate()
    ).padStart(2, '0')}`;
  };

  const handleSelectAutoLanguage = useCallback(
    async (
      language: AutoLanguage,
      isBackgroundRefresh = false,
      forceRefresh = false,
      suppressAutoplay = false
    ) => {
      if (!isBackgroundRefresh) {
        ensureAudioGraph();
        setIsOnlineOpen(false);
        setIsAutoMenuOpen(false);
      }
      autoAbortControllerRef.current?.abort();
      const abortCtrl = new AbortController();
      autoAbortControllerRef.current = abortCtrl;

      const reqSeq = ++autoRequestSeqRef.current;
      const dayKey = getLocalDateKey();
      const shouldForce =
        forceRefresh ||
        Boolean(autoDayKeyRef.current && autoDayKeyRef.current !== dayKey);
      autoDayKeyRef.current = dayKey;
      autoFetchedAtRef.current = Date.now();
      setAutoLanguage(language);
      setAutoError(null);
      setIsLoadingAuto(true);

      try {
        const results = await fetchAutoLanguagePlaylist(
          language,
          dayKey,
          shouldForce,
          abortCtrl.signal
        );
        if (reqSeq !== autoRequestSeqRef.current) return;

        if (results.length === 0) {
          if (!isBackgroundRefresh) {
            setAutoError(
              `No live trending tracks available right now for ${language}. Please retry.`
            );
          }
          return;
        }

        const fetchedAt = Date.now();
        autoFetchedAtRef.current = fetchedAt;
        writePersistedAutoState({
          language,
          dayKey,
          fetchedAt,
          active: true,
        });

        const trendingTracks = results.map(toOnlineTrack);
        const trendingIds = new Set(trendingTracks.map((t) => t.id));

        autoTrackIdsRef.current = trendingIds;
        onlineQueueRef.current = trendingTracks;
        setOnlineQueue(trendingTracks);

        setTracks((prev) => [
          ...trendingTracks,
          ...prev.filter((item) => !trendingIds.has(item.id)),
        ]);

        if (!isBackgroundRefresh && !suppressAutoplay) {
          playTrack(trendingTracks[0]);
        } else if (!currentTrackRef.current && trendingTracks.length > 0) {
          setCurrentTrackId(trendingTracks[0].id);
        }
      } catch {
        if (reqSeq === autoRequestSeqRef.current && !isBackgroundRefresh) {
          setAutoError(
            'Unable to load trending tracks. Please check your connection and try again.'
          );
        }
      } finally {
        if (reqSeq === autoRequestSeqRef.current) {
          setIsLoadingAuto(false);
        }
      }
    },
    [ensureAudioGraph, playTrack, toOnlineTrack]
  );

  // Restore last active AUTO station queue on startup & immediately refresh if calendar day/24h rolled over
  useEffect(() => {
    if (!initialAutoState?.active) return;
    const todayKey = getLocalDateKey();
    const isStaleDay = initialAutoState.dayKey !== todayKey;
    const elapsed24h = Date.now() - initialAutoState.fetchedAt >= 24 * 60 * 60 * 1000;
    void handleSelectAutoLanguage(
      initialAutoState.language,
      true,
      isStaleDay || elapsed24h,
      true
    );
    // Run once on initial mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Automatically re-fetch and rotate active AUTO playlists on midnight calendar rollover, 24h elapsed, or reconnect
  useEffect(() => {
    if (!autoLanguage) return;

    const ONE_DAY_MS = 24 * 60 * 60 * 1000;
    const checkDailyRotation = () => {
      const todayKey = getLocalDateKey();
      const dayChanged = Boolean(autoDayKeyRef.current && autoDayKeyRef.current !== todayKey);
      const elapsed24h = Boolean(
        autoFetchedAtRef.current !== null && Date.now() - autoFetchedAtRef.current >= ONE_DAY_MS
      );
      if (dayChanged || elapsed24h) {
        void handleSelectAutoLanguage(autoLanguage, true, true, true);
      }
    };

    const intervalId = window.setInterval(checkDailyRotation, 60_000);
    window.addEventListener('focus', checkDailyRotation);
    window.addEventListener('online', checkDailyRotation);
    document.addEventListener('visibilitychange', checkDailyRotation);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', checkDailyRotation);
      window.removeEventListener('online', checkDailyRotation);
      document.removeEventListener('visibilitychange', checkDailyRotation);
    };
  }, [autoLanguage, handleSelectAutoLanguage]);

  return (
    <div
      className="yky-app-shell bg-[#060607] text-white flex flex-col relative"
      onDragEnter={(e) => {
        e.preventDefault();
        dragCounterRef.current += 1;
        setIsDraggingFiles(true);
      }}
      onDragOver={(e) => {
        e.preventDefault();
      }}
      onDragLeave={(e) => {
        e.preventDefault();
        dragCounterRef.current -= 1;
        if (dragCounterRef.current <= 0) {
          dragCounterRef.current = 0;
          setIsDraggingFiles(false);
        }
      }}
      onDrop={async (e) => {
        e.preventDefault();
        dragCounterRef.current = 0;
        setIsDraggingFiles(false);
        if (e.dataTransfer?.items && e.dataTransfer.items.length > 0) {
          setIsScanningLocal(true);
          try {
            const collected = await collectFilesFromDataTransfer(e.dataTransfer.items);
            const { addedTracks, summary } = await ingestFilesIntoLocalStorage(
              collected,
              (batch) => {
                mergeTracks(batch);
                setCurrentTrackId((prev) => prev || batch[0]?.id || null);
              }
            );
            setLastScanSummary(summary);
            if (!currentTrackId && addedTracks.length > 0) {
              setCurrentTrackId(addedTracks[0].id);
            }
          } catch {
            // Gracefully handle invalid drop payloads
          } finally {
            setIsScanningLocal(false);
          }
        }
      }}
    >
      <audio ref={audioRef} preload="auto" crossOrigin="anonymous" />
      <audio ref={directAudioRef} preload="auto" />

      {/* Header with Logo, Moving Real-Time Visualizer Bar, AUTO Button, and Online Search Button */}
      <HeaderVisualizer
        analyser={analyser}
        isPlaying={isPlaying}
        audioVolume={isMuted ? 0 : volume}
        isOnlineOpen={isOnlineOpen}
        isAboutOpen={isAboutOpen}
        isAutoMenuOpen={isAutoMenuOpen}
        autoLanguage={autoLanguage}
        isLoadingAuto={isLoadingAuto}
        onToggleAutoMenu={() => setIsAutoMenuOpen((prev) => !prev)}
        onCloseAutoMenu={() => setIsAutoMenuOpen(false)}
        onSelectAutoLanguage={handleSelectAutoLanguage}
        onToggleOnline={() => setIsOnlineOpen((prev) => !prev)}
        onOpenAbout={() => {
          setIsOnlineOpen(false);
          setIsAutoMenuOpen(false);
          setIsAboutOpen(true);
        }}
      />

      {/* Horizontal Landscape Main Console */}
      <main className="yky-console-main flex-1 min-h-0">
        <div className="yky-console-left min-w-0">
          <PlayerDeck
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            isBuffering={isBuffering}
            currentTime={currentTime}
            duration={duration}
            volume={volume}
            isMuted={isMuted}
            isShuffle={isShuffle}
            repeatMode={repeatMode}
            hasTracks={tracks.length > 0}
            isFavorite={Boolean(currentTrack && favoriteIds.has(currentTrack.id))}
            analyser={analyser}
            playbackRate={playbackRate}
            getPlaybackTime={getPlaybackTime}
            getPlaybackRate={getPlaybackRate}
            onTogglePlay={handleTogglePlay}
            onToggleFavorite={handleToggleFavorite}
            onPrev={handlePrev}
            onNext={handleNext}
            onSeek={(time) => {
              const audioEl = getActiveAudioEl();
              if (!audioEl || !Number.isFinite(time)) return;
              try {
                const maxDur =
                  Number.isFinite(audioEl.duration) && audioEl.duration > 0
                    ? audioEl.duration
                    : duration || time;
                const clamped = Math.max(0, Math.min(maxDur, time));
                audioEl.currentTime = clamped;
                lastKnownPosRef.current = clamped;
                setCurrentTime(clamped);
              } catch {
                // Ignore seek attempts before metadata is ready
              }
            }}
            onVolumeChange={(vol) => {
              const clamped = Math.max(0, Math.min(1, Number.isFinite(vol) ? vol : 0.85));
              setVolume(clamped);
              if (clamped > 0 && isMuted) setIsMuted(false);
            }}
            onToggleMute={() => setIsMuted((prev) => !prev)}
            onToggleShuffle={() => setIsShuffle((prev) => !prev)}
            onCycleRepeat={() =>
              setRepeatMode((prev) =>
                prev === 'off' ? 'all' : prev === 'all' ? 'one' : 'off'
              )
            }
          />
        </div>

        <div className="yky-console-right min-w-0">
          <TrackQueue
            tracks={tracks}
            currentTrackId={currentTrackId}
            isPlaying={isPlaying}
            filter={queueFilter}
            searchQuery={queueSearch}
            lastScanSummary={lastScanSummary}
            autoError={autoError}
            isScanningLocal={isScanningLocal}
            favoriteIds={favoriteIds}
            onFilterChange={setQueueFilter}
            onSearchChange={setQueueSearch}
            onSelectTrack={handleSelectTrackFromQueue}
            onRemoveTrack={handleRemoveTrack}
            onToggleFavorite={handleToggleFavorite}
            onSyncLocalFolder={handleSyncLocalFolder}
            onImportFiles={handleImportFiles}
            onDismissSummary={() => setLastScanSummary(null)}
            onRetryAuto={
              autoLanguage
                ? () => {
                    void handleSelectAutoLanguage(autoLanguage, false, true);
                  }
                : undefined
            }
            onDismissAutoError={() => setAutoError(null)}
            onOpenOnline={() => setIsOnlineOpen(true)}
          />
        </div>
      </main>

      {/* Non-Blocking Floating Online Search Pop-up */}
      <OnlineSearchPopup
        isOpen={isOnlineOpen}
        isAutoMenuOpen={isAutoMenuOpen}
        isPlaying={isPlaying}
        currentStreamUrl={currentTrack?.streamUrl || null}
        queuedIds={queuedIds}
        onClose={() => setIsOnlineOpen(false)}
        onStreamNow={handleStreamOnlineNow}
        onAddToQueue={handleQueueOnlineTrack}
      />

      {/* Full-Screen About, Terms of Service & Privacy Policy Overlay */}
      <AboutModal isOpen={isAboutOpen} onClose={() => setIsAboutOpen(false)} />

      {/* Drag & Drop MP3 Ingestion Overlay */}
      {isDraggingFiles && (
        <div className="fixed inset-0 z-50 pointer-events-none bg-[#060607]/85 border-2 border-dashed border-[#EA4D2E] m-3 rounded-2xl flex items-center justify-center">
          <div className="text-center space-y-1.5">
            <p className="font-display text-xl font-bold text-white">
              Drop MP3 Files or Music Folder
            </p>
            <p className="text-sm text-[#A1A1AA]">
              Voice recordings, call recordings, and system audio are filtered out automatically
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
