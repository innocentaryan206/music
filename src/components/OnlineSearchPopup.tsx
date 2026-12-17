import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Globe, ListPlus, Music2, Play, Search, X } from 'lucide-react';
import type { OnlineSearchResult } from '../types/music';
import { formatTime } from '../utils/formatTime';
import { fetchOnlineCatalog, resolvePlayableStreamUrl } from '../utils/networkClient';

interface OnlineSearchPopupProps {
  isOpen: boolean;
  isAutoMenuOpen: boolean;
  isPlaying: boolean;
  currentStreamUrl: string | null;
  queuedIds: Set<string>;
  onClose: () => void;
  onStreamNow: (item: OnlineSearchResult, searchResults: OnlineSearchResult[]) => void;
  onAddToQueue: (item: OnlineSearchResult) => void;
}

const QUICK_SEARCHES = ['Arijit Singh', 'Lo-Fi Chill', 'Punjabi Hits', 'Acoustic'];

export function OnlineSearchPopup({
  isOpen,
  isAutoMenuOpen,
  isPlaying,
  currentStreamUrl,
  queuedIds,
  onClose,
  onStreamNow,
  onAddToQueue,
}: OnlineSearchPopupProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<OnlineSearchResult[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);
  const [failedThumbs, setFailedThumbs] = useState<Record<string, boolean>>({});
  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    if (isOpen) {
      const timer = setTimeout(() => inputRef.current?.focus(), 60);
      return () => clearTimeout(timer);
    }
  }, [isOpen]);

  const loadCatalog = useCallback(async (term: string) => {
    const trimmed = term.trim();
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const reqSeq = ++requestSeqRef.current;

    setIsLoading(true);
    setError(null);
    setHasSearched(Boolean(trimmed));

    try {
      const fullSongsOnly = await fetchOnlineCatalog(trimmed, controller.signal);
      if (controller.signal.aborted || reqSeq !== requestSeqRef.current) return;
      setResults(fullSongsOnly);
    } catch (err) {
      if ((err as Error).name !== 'AbortError' && reqSeq === requestSeqRef.current) {
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        setError(
          offline
            ? 'Connection paused. Results will reload automatically when back online.'
            : 'Unable to reach online catalog right now. Please try again.'
        );
      }
    } finally {
      if (!controller.signal.aborted && reqSeq === requestSeqRef.current) {
        setIsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    if (!query.trim()) {
      void loadCatalog('');
      return;
    }
    const timer = setTimeout(() => {
      void loadCatalog(query);
    }, 320);
    return () => clearTimeout(timer);
  }, [query, isOpen, loadCatalog]);

  useEffect(() => {
    if (!isOpen || !error) return;
    const handleOnline = () => {
      void loadCatalog(query);
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [isOpen, error, query, loadCatalog]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  if (!isOpen) return null;

  return (
    <aside
      role="dialog"
      aria-modal="false"
      aria-label="Online song search"
      className={`fixed right-5 z-30 w-[440px] max-w-[calc(100vw-2.5rem)] h-[500px] bg-[#141418] border border-white/15 rounded-xl shadow-[0_24px_60px_rgba(0,0,0,0.75)] flex flex-col overflow-hidden transition-[top,max-height] duration-150 ${
        isAutoMenuOpen
          ? 'top-[176px] sm:top-[132px] max-h-[calc(100vh-11.5rem)] sm:max-h-[calc(100vh-9.25rem)]'
          : 'top-20 max-h-[calc(100vh-6rem)]'
      }`}
    >
      {/* Pop-up Header */}
      <div className="px-4 py-3 border-b border-white/[0.08] bg-[#18181D] flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Globe className="w-4 h-4 text-[#EA4D2E] shrink-0" />
          <h3 className="font-display text-sm font-bold text-white truncate">
            Online Stream Search
          </h3>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close online search"
          className="h-8 w-8 rounded-lg flex items-center justify-center text-[#A1A1AA] hover:text-white hover:bg-white/[0.08] transition-colors cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Search Form */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void loadCatalog(query);
        }}
        className="p-3 border-b border-white/[0.08] shrink-0"
      >
        <div className="relative flex items-center gap-2">
          <Search className="w-4 h-4 text-[#6B6B76] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search songs, artists, or albums..."
            aria-label="Search online songs"
            className="w-full h-10 pl-9 pr-8 rounded-lg bg-[#09090B] border border-white/10 text-sm text-white placeholder:text-[#6B6B76] focus:outline-none focus:border-[#EA4D2E]"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear search query"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#6B6B76] hover:text-white p-1 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </form>

      {/* Results Area */}
      <div className="flex-1 min-h-0 overflow-y-auto yky-scroll">
        {isLoading ? (
          <div className="p-3 space-y-2.5" aria-label="Searching online songs">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div
                key={idx}
                className="flex items-center gap-3 p-2 rounded-lg bg-white/[0.03] animate-pulse"
              >
                <div className="w-10 h-10 rounded-lg bg-white/[0.08] shrink-0" />
                <div className="flex-1 space-y-1.5">
                  <div className="h-3.5 w-2/3 bg-white/[0.08] rounded" />
                  <div className="h-2.5 w-1/2 bg-white/[0.06] rounded" />
                </div>
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="p-6 text-center space-y-2">
            <p className="text-sm text-white font-medium">{error}</p>
            <button
              type="button"
              onClick={() => void loadCatalog(query)}
              className="px-4 py-2 rounded-lg bg-[#EA4D2E] text-xs font-semibold text-white cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : results.length === 0 ? (
          <div className="p-6 text-center space-y-3">
            <div className="space-y-1">
              <p className="text-sm font-semibold text-white">No full-length songs found</p>
              <p className="text-xs text-[#A1A1AA]">
                Try a different song title, artist name, or quick pick below.
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              {QUICK_SEARCHES.map((term) => (
                <button
                  key={term}
                  type="button"
                  onClick={() => setQuery(term)}
                  className="px-3 py-1.5 rounded-lg bg-[#1D1D23] hover:bg-[#27272F] border border-white/10 text-xs font-medium text-white transition-colors cursor-pointer"
                >
                  {term}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <>
            <div className="px-3.5 py-2 border-b border-white/[0.06] bg-[#111115] flex items-center justify-between gap-2 text-xs text-[#A1A1AA]">
              <span className="font-medium text-white/90">
                {hasSearched ? 'Search Results' : 'New Releases & Trending'}
              </span>
              <span className="font-mono-tabular">
                {results.length} full-length {results.length === 1 ? 'song' : 'songs'}
              </span>
            </div>
            <ul className="p-2 space-y-1">
            {results.map((item) => {
              const isStreamingNow =
                Boolean(currentStreamUrl) &&
                (currentStreamUrl === item.streamUrl ||
                  resolvePlayableStreamUrl(currentStreamUrl || '') ===
                    resolvePlayableStreamUrl(item.streamUrl));
              const isCurrentlyPlaying = isStreamingNow && isPlaying;
              const isQueued = queuedIds.has(item.id);
              const showArt = Boolean(item.artworkUrl) && !failedThumbs[item.id];

              return (
                <li
                  key={item.id}
                  className={`flex items-center gap-3 px-3 py-2 rounded-lg transition-all duration-200 ${
                    isCurrentlyPlaying
                      ? 'yky-playing-track-border'
                      : isStreamingNow
                      ? 'border-[2.5px] border-[#FF2E2E]/65 bg-[#EA4D2E]/12'
                      : 'border-[2.5px] border-transparent hover:bg-white/[0.04]'
                  }`}
                >
                  <div className="w-10 h-10 rounded-lg overflow-hidden bg-[#09090B] border border-white/10 shrink-0 flex items-center justify-center">
                    {showArt ? (
                      <img
                        src={item.artworkUrl}
                        alt=""
                        loading="lazy"
                        referrerPolicy="no-referrer"
                        onError={() =>
                          setFailedThumbs((prev) => ({ ...prev, [item.id]: true }))
                        }
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <Music2 className="w-4 h-4 text-[#6B6B76]" />
                    )}
                  </div>

                  <div className="min-w-0 flex-1">
                    <p
                      className={`text-sm font-semibold truncate ${
                        isStreamingNow ? 'text-[#EA4D2E]' : 'text-white'
                      }`}
                      title={item.title}
                    >
                      {item.title}
                    </p>
                    <p className="text-xs text-[#A1A1AA] truncate">
                      {item.artist}
                      {item.year && (
                        <>
                          <span className="mx-1.5" aria-hidden="true">
                            ·
                          </span>
                          <span className="font-mono-tabular">{item.year}</span>
                        </>
                      )}
                      <span className="mx-1.5" aria-hidden="true">
                        ·
                      </span>
                      <span>{item.streamKind}</span>
                      {item.duration > 0 && (
                        <>
                          <span className="mx-1.5" aria-hidden="true">
                            ·
                          </span>
                          <span className="font-mono-tabular">{formatTime(item.duration)}</span>
                        </>
                      )}
                    </p>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => onAddToQueue(item)}
                      disabled={isQueued}
                      title={isQueued ? 'Already in queue' : 'Add to queue without interrupting playback'}
                      aria-label={`Queue ${item.title}`}
                      className={`h-8 px-2.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1 transition-colors cursor-pointer ${
                        isQueued
                          ? 'bg-white/[0.06] border-white/10 text-[#A1A1AA] cursor-default'
                          : 'bg-[#1A1A20] border-white/10 text-white hover:border-white/25'
                      }`}
                    >
                      {isQueued ? (
                        <Check className="w-3.5 h-3.5 text-[#EA4D2E]" />
                      ) : (
                        <ListPlus className="w-3.5 h-3.5" />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => onStreamNow(item, results)}
                      aria-label={`Stream ${item.title}`}
                      className="h-8 px-3 rounded-lg bg-[#EA4D2E] hover:bg-[#F25E40] text-xs font-semibold text-white inline-flex items-center gap-1 transition-colors cursor-pointer"
                    >
                      <Play className="w-3 h-3 fill-current" />
                      <span>{isStreamingNow ? 'Playing' : 'Stream'}</span>
                    </button>
                  </div>
                </li>
              );
            })}
            </ul>
          </>
        )}
      </div>
    </aside>
  );
}
