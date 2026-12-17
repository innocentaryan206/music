import { useEffect, useState } from 'react';
import {
  Download,
  Heart,
  Loader2,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { RepeatMode, Track } from '../types/music';
import { formatTime } from '../utils/formatTime';
import {
  downloadAudioViaCorsFallback,
  fetchWithRetry,
  isStaticHostMode,
  markBackendUnavailable,
  resolvePlayableStreamUrl,
} from '../utils/networkClient';
import { LyricsPanel } from './LyricsPanel';

interface PlayerDeckProps {
  currentTrack: Track | null;
  isPlaying: boolean;
  isBuffering: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  isMuted: boolean;
  isShuffle: boolean;
  repeatMode: RepeatMode;
  hasTracks: boolean;
  isFavorite: boolean;
  analyser: AnalyserNode | null;
  playbackRate: number;
  getPlaybackTime: () => number;
  getPlaybackRate: () => number;
  onTogglePlay: () => void;
  onToggleFavorite: (track: Track) => void;
  onPrev: () => void;
  onNext: () => void;
  onSeek: (time: number) => void;
  onVolumeChange: (vol: number) => void;
  onToggleMute: () => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
}

function DefaultArtworkEmblem() {
  return (
    <div className="w-full h-full bg-[#070708] flex flex-col items-center justify-center p-4 select-none">
      <svg
        viewBox="0 0 120 120"
        className="w-16 h-16 lg:w-20 lg:h-20"
        aria-hidden="true"
      >
        <polygon points="28,14 82,48 28,68" fill="#FFFFFF" />
        <line
          x1="14"
          y1="78"
          x2="94"
          y2="34"
          stroke="#FFFFFF"
          strokeWidth="3.5"
          strokeLinecap="round"
        />
        <polygon points="44,72 96,42 94,104" fill="#EA4D2E" />
      </svg>
    </div>
  );
}

export function PlayerDeck({
  currentTrack,
  isPlaying,
  isBuffering,
  currentTime,
  duration,
  volume,
  isMuted,
  isShuffle,
  repeatMode,
  hasTracks,
  isFavorite,
  analyser,
  playbackRate,
  getPlaybackTime,
  getPlaybackRate,
  onTogglePlay,
  onToggleFavorite,
  onPrev,
  onNext,
  onSeek,
  onVolumeChange,
  onToggleMute,
  onToggleShuffle,
  onCycleRepeat,
}: PlayerDeckProps) {
  const [failedArtUrl, setFailedArtUrl] = useState<string | null>(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  useEffect(() => {
    setDownloadError(null);
  }, [currentTrack?.id]);

  const effectiveDuration = duration > 0 ? duration : currentTrack?.duration || 0;
  const progressPercent =
    effectiveDuration > 0 ? Math.min(100, (currentTime / effectiveDuration) * 100) : 0;
  const volumePercent = isMuted ? 0 : Math.round(volume * 100);
  const showImage =
    Boolean(currentTrack?.artworkUrl) && currentTrack?.artworkUrl !== failedArtUrl;

  const isMp3Bytes = async (blob: Blob): Promise<boolean> => {
    if (blob.size < 128) return false;
    const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    const hasId3 = head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33;
    const hasMpegSync = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
    return hasId3 || hasMpegSync;
  };

  const handleDownloadCurrentTrack = async () => {
    if (!currentTrack || isDownloading) return;

    const rawBase = currentTrack.fileName
      ? currentTrack.fileName.replace(/\.(mp3|m4a|mp4|aac|wav|ogg|flac)$/i, '')
      : `${currentTrack.title}${currentTrack.artist ? ` - ${currentTrack.artist}` : ''}`;
    const safeBase =
      rawBase
        .replace(/[/\\:*?"<>|\r\n]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim() || 'track';
    const mp3FileName = `${safeBase}.mp3`;

    setDownloadError(null);
    setIsDownloading(true);
    try {
      let validMp3Blob: Blob | null = null;
      const playableUrl = resolvePlayableStreamUrl(currentTrack.streamUrl, isStaticHostMode());

      if (playableUrl.startsWith('blob:')) {
        const localRes = await fetch(playableUrl);
        if (!localRes.ok) {
          throw new Error('Local audio buffer is unavailable. Please reload the MP3.');
        }
        const sourceBlob = await localRes.blob();

        if ((await isMp3Bytes(sourceBlob)) || isStaticHostMode()) {
          validMp3Blob = new Blob([sourceBlob], { type: 'audio/mpeg' });
        } else {
          // Convert non-MP3 local audio payloads into a finalized valid MP3 file when backend encoder is available
          const convParams = new URLSearchParams({ filename: safeBase });
          if (currentTrack.title) convParams.set('title', currentTrack.title);
          if (currentTrack.artist) convParams.set('artist', currentTrack.artist);
          if (currentTrack.album) convParams.set('album', currentTrack.album);

          try {
            const convRes = await fetchWithRetry(`./api/audio/convert-mp3?${convParams.toString()}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/octet-stream' },
              body: sourceBlob,
              timeoutMs: 30000,
              maxRetries: 1,
            });
            if (convRes.ok) {
              const convertedBlob = await convRes.blob();
              if (convertedBlob.size > 1024) {
                validMp3Blob = new Blob([convertedBlob], { type: 'audio/mpeg' });
              }
            }
          } catch {
            // Fall through to static-host fallback
          }

          if (!validMp3Blob) {
            markBackendUnavailable();
            validMp3Blob = new Blob([sourceBlob], { type: 'audio/mpeg' });
          }
        }
      } else if (playableUrl.startsWith('https://') || playableUrl.startsWith('http://')) {
        const directBlob = await downloadAudioViaCorsFallback(
          currentTrack.streamUrl,
          60000,
          currentTrack.id
        );
        if (directBlob.size > 1024) {
          validMp3Blob = new Blob([directBlob], { type: 'audio/mpeg' });
        }
      } else if (playableUrl.startsWith('content://') || playableUrl.startsWith('file://')) {
        try {
          const nativeRes = await fetch(playableUrl);
          if (nativeRes.ok) {
            const nativeBlob = await nativeRes.blob();
            if (nativeBlob.size > 1024) {
              validMp3Blob = new Blob([nativeBlob], { type: 'audio/mpeg' });
            }
          }
        } catch {
          throw new Error('This device audio file is already stored locally.');
        }
      } else {
        const url = new URL(playableUrl, window.location.href);
        url.searchParams.set('download', '1');
        url.searchParams.set('filename', safeBase);
        if (currentTrack.title) url.searchParams.set('title', currentTrack.title);
        if (currentTrack.artist) url.searchParams.set('artist', currentTrack.artist);
        if (currentTrack.album) url.searchParams.set('album', currentTrack.album);

        try {
          const res = await fetchWithRetry(url.toString(), {
            timeoutMs: 30000,
            maxRetries: 1,
          });
          if (res.ok) {
            const encodedBlob = await res.blob();
            if (encodedBlob.size > 1024 && (await isMp3Bytes(encodedBlob))) {
              validMp3Blob = new Blob([encodedBlob], { type: 'audio/mpeg' });
            }
          }
        } catch {
          // Fall through to static-host fallback
        }

        // Static-host fallback if a relative /api/online/stream path failed outside a backend server
        if (
          !validMp3Blob &&
          (playableUrl.startsWith('/api/online/stream') ||
            playableUrl.startsWith('./api/online/stream'))
        ) {
          markBackendUnavailable();
          const fallbackBlob = await downloadAudioViaCorsFallback(
            currentTrack.streamUrl,
            60000,
            currentTrack.id
          );
          if (fallbackBlob.size > 1024) {
            validMp3Blob = new Blob([fallbackBlob], { type: 'audio/mpeg' });
          }
        }
      }

      if (!validMp3Blob) {
        throw new Error('Unable to download MP3 file. Please try again.');
      }

      const downloadUrl = URL.createObjectURL(validMp3Blob);
      const anchor = document.createElement('a');
      anchor.href = downloadUrl;
      anchor.download = mp3FileName;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 10_000);
    } catch (err) {
      const message =
        err instanceof Error && err.message
          ? err.message
          : 'Unable to download MP3 file right now. Please try again.';
      setDownloadError(message);
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <section
      aria-label="Now playing console"
      className="yky-player-deck h-full bg-[#111114] border border-white/[0.08] rounded-xl p-5 flex flex-col justify-between gap-4 min-h-0"
    >
      {/* Top Track Info */}
      <div className="yky-player-info-row flex items-center gap-3 lg:gap-4 shrink-0">
        <div className="yky-player-art w-20 h-20 lg:w-28 lg:h-28 shrink-0 rounded-xl overflow-hidden bg-[#060607] border border-white/10">
          {showImage ? (
            <img
              src={currentTrack?.artworkUrl}
              alt={`${currentTrack?.title || 'Track'} cover artwork`}
              referrerPolicy="no-referrer"
              onError={() => setFailedArtUrl(currentTrack?.artworkUrl || null)}
              className="w-full h-full object-cover"
            />
          ) : (
            <DefaultArtworkEmblem />
          )}
        </div>

        <div className="min-w-0 flex-1 flex flex-col justify-center gap-1">
          <div className="flex items-center gap-2 text-xs text-[#A1A1AA]">
            <span>{currentTrack ? currentTrack.streamKind || 'Local MP3' : 'Ready to Play'}</span>
            {currentTrack?.album && (
              <>
                <span aria-hidden="true">·</span>
                <span className="truncate">{currentTrack.album}</span>
              </>
            )}
          </div>

          <div className="flex items-start gap-2.5 min-w-0">
            <div className="min-w-0 flex-1 flex flex-col justify-center gap-1">
              <h2
                className="font-display text-lg lg:text-xl font-bold text-white leading-tight truncate"
                title={currentTrack?.title || 'No track selected'}
              >
                {currentTrack?.title || 'Select or stream a track'}
              </h2>
              <p className="text-sm text-[#A1A1AA] truncate">
                {currentTrack?.artist || 'Local MP3s load automatically into your queue'}
              </p>
            </div>

            {currentTrack && (
              <div className="flex flex-col items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    void handleDownloadCurrentTrack();
                  }}
                  disabled={isDownloading}
                  aria-label={
                    isDownloading
                      ? `Encoding ${currentTrack.title} to MP3`
                      : `Download ${currentTrack.title} as MP3`
                  }
                  title={isDownloading ? 'Encoding valid MP3...' : 'Download MP3'}
                  className="h-7 w-7 rounded-md flex items-center justify-center text-[#A1A1AA] hover:text-white hover:bg-white/[0.08] border border-white/10 hover:border-white/25 disabled:opacity-70 disabled:cursor-wait transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA4D2E]"
                >
                  {isDownloading ? (
                    <Loader2 className="w-3.5 h-3.5 text-[#EA4D2E] animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => onToggleFavorite(currentTrack)}
                  aria-label={
                    isFavorite
                      ? `Remove ${currentTrack.title} from Favorites`
                      : `Add ${currentTrack.title} to Favorites`
                  }
                  aria-pressed={isFavorite}
                  title={isFavorite ? 'Remove from Favorite' : 'Save to Favorite'}
                  className={`h-7 w-7 rounded-md flex items-center justify-center border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA4D2E] ${
                    isFavorite
                      ? 'bg-[#FF2E2E]/15 border-[#FF2E2E]/45 text-[#FF2E2E] hover:bg-[#FF2E2E]/25'
                      : 'text-[#A1A1AA] hover:text-white hover:bg-white/[0.08] border-white/10 hover:border-white/25'
                  }`}
                >
                  <Heart
                    className={`w-3.5 h-3.5 transition-colors ${
                      isFavorite ? 'fill-[#FF2E2E] text-[#FF2E2E]' : ''
                    }`}
                  />
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {downloadError && (
        <div
          role="alert"
          className="px-3 py-1.5 rounded-lg bg-[#18181D] border border-[#EA4D2E]/35 flex items-center justify-between gap-2 text-xs shrink-0"
        >
          <p className="text-[#E4E4E7] truncate">{downloadError}</p>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                void handleDownloadCurrentTrack();
              }}
              className="px-2 py-0.5 rounded bg-[#EA4D2E] hover:bg-[#F25E40] text-white font-semibold cursor-pointer"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => setDownloadError(null)}
              aria-label="Dismiss download error"
              className="text-[#A1A1AA] hover:text-white p-0.5 rounded cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Dynamic Real-Time Synced Lyrics Panel */}
      <LyricsPanel
        currentTrack={currentTrack}
        currentTime={currentTime}
        duration={duration}
        isPlaying={isPlaying}
        isBuffering={isBuffering}
        isAudioMuted={isMuted || volume <= 0.01}
        analyser={analyser}
        playbackRate={playbackRate}
        getPlaybackTime={getPlaybackTime}
        getPlaybackRate={getPlaybackRate}
        onSeek={onSeek}
      />

      {/* Bottom Transport & Seek Controls */}
      <div className="flex flex-col gap-3 shrink-0">
        {/* Progress / Seek Slider */}
        <div className="flex flex-col gap-1.5">
          <input
            type="range"
            min={0}
            max={effectiveDuration > 0 ? effectiveDuration : 100}
            step={0.5}
            value={effectiveDuration > 0 ? Math.min(currentTime, effectiveDuration) : 0}
            disabled={!currentTrack || effectiveDuration <= 0}
            onChange={(e) => onSeek(Number(e.target.value))}
            aria-label="Seek track position"
            className="yky-range w-full disabled:opacity-40"
            style={{
              background: `linear-gradient(to right, #EA4D2E ${progressPercent}%, rgba(255,255,255,0.14) ${progressPercent}%)`,
              borderRadius: '9999px',
              height: '5px',
            }}
          />
          <div className="flex items-center justify-between text-xs font-mono-tabular text-[#A1A1AA]">
            <span>{formatTime(currentTime)}</span>
            <span>{formatTime(effectiveDuration)}</span>
          </div>
        </div>

        {/* Transport Row + Volume */}
        <div className="yky-transport-row flex items-center justify-between gap-2 lg:gap-4 pt-1 border-t border-white/[0.06]">
          <div className="flex items-center gap-0.5 sm:gap-1 lg:gap-2">
            <button
              type="button"
              onClick={onToggleShuffle}
              aria-label="Toggle shuffle"
              aria-pressed={isShuffle}
              className={`yky-transport-btn h-9 w-9 lg:h-11 lg:w-11 rounded-lg flex items-center justify-center transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA4D2E] ${
                isShuffle
                  ? 'text-[#EA4D2E] bg-[#EA4D2E]/12'
                  : 'text-[#A1A1AA] hover:text-white hover:bg-white/[0.06]'
              }`}
            >
              <Shuffle className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={onPrev}
              disabled={!hasTracks}
              aria-label="Previous track"
              className="yky-transport-btn h-9 w-9 lg:h-11 lg:w-11 rounded-lg flex items-center justify-center text-white hover:bg-white/[0.08] disabled:opacity-35 transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA4D2E]"
            >
              <SkipBack className="w-4 h-4 lg:w-5 lg:h-5" />
            </button>

            <button
              type="button"
              onClick={onTogglePlay}
              disabled={!hasTracks}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              className="yky-play-btn h-10 w-10 lg:h-12 lg:w-12 rounded-xl bg-[#EA4D2E] hover:bg-[#F25E40] disabled:opacity-35 text-white flex items-center justify-center transition-transform duration-150 active:scale-95 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              {isPlaying ? (
                <Pause className="w-4 h-4 lg:w-5 lg:h-5 fill-current" />
              ) : (
                <Play className="w-4 h-4 lg:w-5 lg:h-5 fill-current ml-0.5" />
              )}
            </button>

            <button
              type="button"
              onClick={onNext}
              disabled={!hasTracks}
              aria-label="Next track"
              className="yky-transport-btn h-9 w-9 lg:h-11 lg:w-11 rounded-lg flex items-center justify-center text-white hover:bg-white/[0.08] disabled:opacity-35 transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA4D2E]"
            >
              <SkipForward className="w-4 h-4 lg:w-5 lg:h-5" />
            </button>

            <button
              type="button"
              onClick={onCycleRepeat}
              aria-label={`Repeat mode: ${repeatMode}`}
              className={`yky-transport-btn h-9 w-9 lg:h-11 lg:w-11 rounded-lg flex items-center justify-center transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA4D2E] ${
                repeatMode !== 'off'
                  ? 'text-[#EA4D2E] bg-[#EA4D2E]/12'
                  : 'text-[#A1A1AA] hover:text-white hover:bg-white/[0.06]'
              }`}
            >
              {repeatMode === 'one' ? (
                <Repeat1 className="w-4 h-4" />
              ) : (
                <Repeat className="w-4 h-4" />
              )}
            </button>
          </div>

          {/* Volume Control */}
          <div className="flex items-center gap-1.5 lg:gap-2 shrink-0">
            <button
              type="button"
              onClick={onToggleMute}
              aria-label={isMuted ? 'Unmute volume' : 'Mute volume'}
              className="yky-transport-btn h-9 w-9 lg:h-10 lg:w-10 rounded-lg flex items-center justify-center text-[#A1A1AA] hover:text-white hover:bg-white/[0.06] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA4D2E]"
            >
              {isMuted || volume === 0 ? (
                <VolumeX className="w-4 h-4 text-[#EA4D2E]" />
              ) : (
                <Volume2 className="w-4 h-4" />
              )}
            </button>
            <input
              type="range"
              min={0}
              max={1}
              step={0.02}
              value={isMuted ? 0 : volume}
              onChange={(e) => onVolumeChange(Number(e.target.value))}
              aria-label="Volume"
              className="yky-range yky-volume-slider w-16 sm:w-20 lg:w-28"
              style={{
                background: `linear-gradient(to right, #FFFFFF ${volumePercent}%, rgba(255,255,255,0.16) ${volumePercent}%)`,
                borderRadius: '9999px',
                height: '5px',
              }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
