import { useDeferredValue, useMemo, useRef, useState } from 'react';
import { FolderSync, Heart, Music2, Search, Trash2, X } from 'lucide-react';
import type { FilterSummary, QueueFilter, Track } from '../types/music';
import { openAndroidNativePicker } from '../utils/androidBridge';
import { formatTime } from '../utils/formatTime';

interface TrackQueueProps {
  tracks: Track[];
  currentTrackId: string | null;
  isPlaying: boolean;
  filter: QueueFilter;
  searchQuery: string;
  lastScanSummary: FilterSummary | null;
  autoError?: string | null;
  isScanningLocal: boolean;
  favoriteIds: Set<string>;
  onFilterChange: (filter: QueueFilter) => void;
  onSearchChange: (q: string) => void;
  onSelectTrack: (track: Track) => void;
  onRemoveTrack: (track: Track) => void;
  onToggleFavorite: (track: Track) => void;
  onSyncLocalFolder: () => Promise<boolean> | void;
  onImportFiles: (files: FileList) => void;
  onDismissSummary: () => void;
  onRetryAuto?: () => void;
  onDismissAutoError?: () => void;
  onOpenOnline: () => void;
}

export function TrackQueue({
  tracks,
  currentTrackId,
  isPlaying,
  filter,
  searchQuery,
  lastScanSummary,
  autoError,
  isScanningLocal,
  favoriteIds,
  onFilterChange,
  onSearchChange,
  onSelectTrack,
  onRemoveTrack,
  onToggleFavorite,
  onSyncLocalFolder,
  onImportFiles,
  onDismissSummary,
  onRetryAuto,
  onDismissAutoError,
  onOpenOnline,
}: TrackQueueProps) {
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [failedThumbs, setFailedThumbs] = useState<Record<string, boolean>>({});
  const deferredSearch = useDeferredValue(searchQuery);

  const { localCount, onlineCount, favoriteCount } = useMemo(() => {
    let local = 0;
    let online = 0;
    let fav = 0;
    for (const t of tracks) {
      if (t.source === 'local') local += 1;
      else online += 1;
      if (favoriteIds.has(t.id)) fav += 1;
    }
    return { localCount: local, onlineCount: online, favoriteCount: fav };
  }, [tracks, favoriteIds]);

  const isTopLevelWindow = () => {
    try {
      return window.self === window.top;
    } catch {
      return false;
    }
  };

  const isAndroidEnvironment = () =>
    typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent);

  const openFolderPicker = async () => {
    if (openAndroidNativePicker('folder')) {
      return;
    }

    if ('showDirectoryPicker' in window && isTopLevelWindow() && !isAndroidEnvironment()) {
      const handled = await onSyncLocalFolder();
      if (handled !== false) return;
    }

    // Android WebView generally does not support <input webkitdirectory>, so route to multi-file audio picker
    if (isAndroidEnvironment()) {
      fileInputRef.current?.click();
    } else {
      folderInputRef.current?.click();
    }
  };

  const openLoadMp3Picker = () => {
    if (openAndroidNativePicker('files')) {
      return;
    }

    // Always open the file picker (<input type="file">) so Android WebChromeClient.onShowFileChooser
    // and mobile/desktop static GitHub Pages browsers open the native MP3 file selector cleanly.
    fileInputRef.current?.click();
  };

  const visibleTracks = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return tracks.filter((track) => {
      if (filter === 'favorite') {
        if (!favoriteIds.has(track.id)) return false;
      } else if (filter !== 'all' && track.source !== filter) {
        return false;
      }
      if (q) {
        return (
          track.title.toLowerCase().includes(q) ||
          track.artist.toLowerCase().includes(q) ||
          track.album.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [tracks, filter, favoriteIds, deferredSearch]);

  return (
    <section
      aria-label="Music playlist queue"
      className="h-full bg-[#111114] border border-white/[0.08] rounded-xl flex flex-col min-h-0 overflow-hidden"
    >
      {/* Hidden folder input for selecting an entire folder of MP3s */}
      <input
        ref={(node) => {
          folderInputRef.current = node;
          if (node) {
            node.webkitdirectory = true;
            node.setAttribute('webkitdirectory', '');
            node.setAttribute('directory', '');
          }
        }}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onImportFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />

      {/* Hidden MP3 file input fallback for Android WebView onShowFileChooser & static web browsers */}
      <input
        ref={fileInputRef}
        type="file"
        accept="audio/mpeg,audio/*,.mp3"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            onImportFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />

      {/* Queue Toolbar */}
      <div className="yky-queue-toolbar px-3 sm:px-4 py-2.5 sm:py-3 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div
          className="flex items-center justify-between xl:justify-start gap-0.5 sm:gap-1 p-1 bg-[#08080A] rounded-lg border border-white/[0.06] w-full xl:w-auto overflow-hidden shrink-0"
          role="tablist"
          aria-label="Track source filter"
        >
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'all'}
            onClick={() => onFilterChange('all')}
            className={`px-1.5 sm:px-2.5 xl:px-3 py-1.5 rounded-md text-[10px] min-[420px]:text-[11px] xl:text-xs font-medium whitespace-nowrap text-center transition-colors cursor-pointer ${
              filter === 'all'
                ? 'bg-[#EA4D2E] text-white'
                : 'text-[#A1A1AA] hover:text-white'
            }`}
          >
            All ({tracks.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'local'}
            onClick={() => onFilterChange('local')}
            className={`px-1.5 sm:px-2.5 xl:px-3 py-1.5 rounded-md text-[10px] min-[420px]:text-[11px] xl:text-xs font-medium whitespace-nowrap text-center transition-colors cursor-pointer ${
              filter === 'local'
                ? 'bg-[#EA4D2E] text-white'
                : 'text-[#A1A1AA] hover:text-white'
            }`}
          >
            Local MP3 ({localCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'online'}
            onClick={() => onFilterChange('online')}
            className={`px-1.5 sm:px-2.5 xl:px-3 py-1.5 rounded-md text-[10px] min-[420px]:text-[11px] xl:text-xs font-medium whitespace-nowrap text-center transition-colors cursor-pointer ${
              filter === 'online'
                ? 'bg-[#EA4D2E] text-white'
                : 'text-[#A1A1AA] hover:text-white'
            }`}
          >
            Online ({onlineCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'favorite'}
            onClick={() => onFilterChange('favorite')}
            className={`px-1.5 sm:px-2.5 xl:px-3 py-1.5 rounded-md text-[10px] min-[420px]:text-[11px] xl:text-xs font-medium whitespace-nowrap text-center transition-colors cursor-pointer ${
              filter === 'favorite'
                ? 'bg-[#EA4D2E] text-white'
                : 'text-[#A1A1AA] hover:text-white'
            }`}
          >
            Favorite ({favoriteCount})
          </button>
        </div>

        <div className="flex items-center gap-2 flex-1 justify-end min-w-0">
          <div className="relative flex-1 max-w-[220px]">
            <Search className="w-3.5 h-3.5 text-[#6B6B76] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Filter library..."
              aria-label="Filter library tracks"
              className="w-full h-9 pl-8 pr-3 rounded-lg bg-[#08080A] border border-white/[0.08] text-xs text-white placeholder:text-[#6B6B76] focus:outline-none focus:border-[#EA4D2E]"
            />
          </div>

          <button
            type="button"
            disabled={isScanningLocal}
            onClick={() => {
              void openFolderPicker();
            }}
            className="h-9 px-3 rounded-lg bg-[#18181D] hover:bg-[#222228] border border-white/10 text-xs font-medium text-white inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA4D2E]"
          >
            <FolderSync className={`w-3.5 h-3.5 text-[#EA4D2E] ${isScanningLocal ? 'animate-spin' : ''}`} />
            <span>{isScanningLocal ? 'Filtering...' : 'Sync Local MP3s'}</span>
          </button>
        </div>
      </div>

      {autoError && (
        <div className="px-4 py-2 bg-[#18181D] border-b border-[#EA4D2E]/35 flex items-center justify-between gap-3 text-xs shrink-0">
          <p className="text-[#E4E4E7] truncate">{autoError}</p>
          <div className="flex items-center gap-1.5 shrink-0">
            {onRetryAuto && (
              <button
                type="button"
                onClick={onRetryAuto}
                className="px-2.5 py-1 rounded-md bg-[#EA4D2E] hover:bg-[#F25E40] text-white font-semibold cursor-pointer"
              >
                Retry
              </button>
            )}
            {onDismissAutoError && (
              <button
                type="button"
                onClick={onDismissAutoError}
                aria-label="Dismiss AUTO error notice"
                className="text-[#A1A1AA] hover:text-white p-1 rounded cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Automatic Audio Filter Feedback Banner */}
      {lastScanSummary && (
        <div className="px-4 py-2 bg-[#18181D] border-b border-white/[0.08] flex items-center justify-between gap-3 text-xs shrink-0">
          <p className="text-[#D4D4D8] truncate">
            Added <span className="text-white font-semibold">{lastScanSummary.loadedCount}</span>{' '}
            MP3 music {lastScanSummary.loadedCount === 1 ? 'track' : 'tracks'}
            {lastScanSummary.filteredCount > 0 && (
              <>
                {' '}
                · Automatically filtered{' '}
                <span className="text-[#EA4D2E] font-semibold">
                  {lastScanSummary.filteredCount}
                </span>{' '}
                non-music / voice / call / system files
              </>
            )}
          </p>
          <button
            type="button"
            onClick={onDismissSummary}
            aria-label="Dismiss filter summary"
            className="text-[#A1A1AA] hover:text-white p-1 rounded cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Track List */}
      <div className="flex-1 min-h-0 overflow-y-auto yky-scroll">
        {visibleTracks.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-6 py-8 gap-3">
            <div className="w-12 h-12 rounded-xl bg-[#18181D] border border-white/10 flex items-center justify-center">
              <Music2 className="w-5 h-5 text-[#EA4D2E]" />
            </div>
            <div className="max-w-sm">
              <p className="text-sm font-semibold text-white">
                {filter === 'favorite'
                  ? 'No favorite tracks yet'
                  : tracks.length === 0
                  ? 'No local MP3 tracks loaded yet'
                  : 'No matching tracks in this view'}
              </p>
              <p className="text-xs text-[#A1A1AA] mt-1 leading-relaxed">
                {filter === 'favorite'
                  ? 'Click the heart icon below the download button on any Local MP3 or online stream to save it here permanently.'
                  : tracks.length === 0
                  ? 'Drop MP3 files anywhere on the player or sync a folder once. Voice recordings, call recordings, and system audio are filtered out automatically.'
                  : 'Try clearing your filter or search online for new tracks.'}
              </p>
            </div>
            <div className="flex items-center gap-2.5 pt-1">
              <button
                type="button"
                disabled={isScanningLocal}
                onClick={openLoadMp3Picker}
                className="px-4 py-2 rounded-lg bg-[#18181D] hover:bg-[#222228] border border-white/15 text-xs font-semibold text-white whitespace-nowrap cursor-pointer disabled:opacity-50"
              >
                {isScanningLocal ? 'Loading Folder...' : 'Load MP3'}
              </button>
              <button
                type="button"
                onClick={onOpenOnline}
                className="px-4 py-2 rounded-lg bg-[#EA4D2E] hover:bg-[#F25E40] text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
              >
                Search Online
              </button>
            </div>
          </div>
        ) : (
          <ul className="p-2 space-y-1.5" role="listbox" aria-label="Playlist tracks">
            {visibleTracks.map((track, idx) => {
              const isActive = track.id === currentTrackId;
              const isCurrentlyPlaying = isActive && isPlaying;
              const showThumb = Boolean(track.artworkUrl) && !failedThumbs[track.id];

              return (
                <li
                  key={track.id}
                  role="option"
                  aria-selected={isActive}
                  className={`group flex items-center gap-3 px-3 py-2.5 rounded-lg transition-all duration-200 ${
                    isCurrentlyPlaying
                      ? 'yky-playing-track-border'
                      : isActive
                      ? 'border-[2.5px] border-[#FF2E2E]/65 bg-[#EA4D2E]/[0.08]'
                      : 'border-[2.5px] border-white/[0.04] hover:border-white/12 hover:bg-white/[0.04]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectTrack(track)}
                    className="flex items-center gap-3 flex-1 min-w-0 text-left cursor-pointer focus-visible:outline-none"
                  >
                    <span
                      className={`w-6 text-right text-xs font-mono-tabular shrink-0 ${
                        isCurrentlyPlaying
                          ? 'text-[#FF2E2E] font-semibold'
                          : isActive
                          ? 'text-[#EA4D2E] font-semibold'
                          : 'text-[#6B6B76]'
                      }`}
                    >
                      {isCurrentlyPlaying ? '▶' : idx + 1}
                    </span>

                    <div
                      className={`w-10 h-10 rounded-lg overflow-hidden bg-[#08080A] border shrink-0 flex items-center justify-center transition-colors ${
                        isCurrentlyPlaying ? 'border-[#FF2E2E]' : 'border-white/10'
                      }`}
                    >
                      {showThumb ? (
                        <img
                          src={track.artworkUrl}
                          alt=""
                          referrerPolicy="no-referrer"
                          onError={() =>
                            setFailedThumbs((prev) => ({ ...prev, [track.id]: true }))
                          }
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <Music2
                          className={`w-4 h-4 ${
                            isCurrentlyPlaying
                              ? 'text-[#FF2E2E]'
                              : isActive
                              ? 'text-[#EA4D2E]'
                              : 'text-[#6B6B76]'
                          }`}
                        />
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <p
                        className={`text-sm font-semibold truncate ${
                          isActive ? 'text-[#EA4D2E]' : 'text-white'
                        }`}
                      >
                        {track.title}
                      </p>
                      <p className="text-xs text-[#A1A1AA] truncate">
                        {track.artist}
                        <span className="mx-1.5" aria-hidden="true">
                          ·
                        </span>
                        <span>{track.source === 'online' ? 'Online' : 'Local MP3'}</span>
                      </p>
                    </div>
                  </button>

                  {favoriteIds.has(track.id) && (
                    <button
                      type="button"
                      onClick={() => onToggleFavorite(track)}
                      aria-label={`Remove ${track.title} from Favorites`}
                      title="Favorited (click to remove)"
                      className="h-7 w-7 rounded-md flex items-center justify-center text-[#FF2E2E] hover:bg-white/[0.06] shrink-0 transition-colors cursor-pointer"
                    >
                      <Heart className="w-3.5 h-3.5 fill-[#FF2E2E] text-[#FF2E2E]" />
                    </button>
                  )}

                  <span className="text-xs font-mono-tabular text-[#A1A1AA] shrink-0">
                    {track.duration > 0 ? formatTime(track.duration) : '--:--'}
                  </span>

                  <button
                    type="button"
                    onClick={() => onRemoveTrack(track)}
                    aria-label={`Remove ${track.title}`}
                    className="h-8 w-8 rounded-md flex items-center justify-center text-[#6B6B76] opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-[#EA4D2E] hover:bg-white/[0.06] transition-opacity cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
