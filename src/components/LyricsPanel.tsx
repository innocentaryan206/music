import { useEffect, useMemo, useRef, useState } from 'react';
import type { Track } from '../types/music';
import {
  computeSyncState,
  pacePlainLyrics,
  parseLrcLyrics,
  type LyricLine,
} from '../utils/lrcParser';
import { fetchTrackLyrics } from '../utils/networkClient';

interface LyricsPanelProps {
  currentTrack: Track | null;
  currentTime: number;
  duration: number;
  isPlaying: boolean;
  isBuffering: boolean;
  isAudioMuted: boolean;
  analyser: AnalyserNode | null;
  playbackRate: number;
  getPlaybackTime: () => number;
  getPlaybackRate: () => number;
  onSeek: (time: number) => void;
}

const SILENCE_RMS_THRESHOLD = 0.006;
const BASE_SILENCE_HOLD_DELAY_MS = 240;

function measureAudioRms(analyser: AnalyserNode, buffer: Uint8Array<ArrayBuffer>): number {
  analyser.getByteTimeDomainData(buffer);
  let sumSquares = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    const normalized = (buffer[i] - 128) / 128;
    sumSquares += normalized * normalized;
  }
  return Math.sqrt(sumSquares / buffer.length);
}

export function LyricsPanel({
  currentTrack,
  currentTime,
  duration,
  isPlaying,
  isBuffering,
  isAudioMuted,
  analyser,
  playbackRate,
  getPlaybackTime,
  getPlaybackRate,
  onSeek,
}: LyricsPanelProps) {
  const [rawSynced, setRawSynced] = useState<string | null>(null);
  const [rawPlain, setRawPlain] = useState<string | null>(null);
  const [lyricsRefDuration, setLyricsRefDuration] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [fetchError, setFetchError] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [liveTime, setLiveTime] = useState(currentTime);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const lineRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const userScrolledAtRef = useRef<number>(0);

  const liveTimeRef = useRef(currentTime);
  const lastRawClockRef = useRef(currentTime);
  const clockAnchorRef = useRef<{ mediaTime: number; perfTime: number; rate: number }>({
    mediaTime: currentTime,
    perfTime: performance.now(),
    rate: playbackRate || 1,
  });
  const silenceStartedAtRef = useRef<number | null>(null);
  const timeDomainBufRef = useRef<Uint8Array<ArrayBuffer> | null>(null);

  const effectiveDuration = duration > 0 ? duration : currentTrack?.duration || 0;

  // Reset sync timers cleanly when switching tracks
  useEffect(() => {
    const now = performance.now();
    silenceStartedAtRef.current = null;
    lastRawClockRef.current = 0;
    liveTimeRef.current = 0;
    clockAnchorRef.current = { mediaTime: 0, perfTime: now, rate: getPlaybackRate() };
    setLiveTime(0);
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [currentTrack?.id, getPlaybackRate]);

  // Keep liveTime immediately locked when paused, rate changes, or when the user seeks
  useEffect(() => {
    const isSeekJump = Math.abs(currentTime - liveTimeRef.current) > 0.35;
    if (!isPlaying || isSeekJump) {
      const now = performance.now();
      silenceStartedAtRef.current = null;
      lastRawClockRef.current = currentTime;
      liveTimeRef.current = currentTime;
      clockAnchorRef.current = { mediaTime: currentTime, perfTime: now, rate: getPlaybackRate() };
      setLiveTime(currentTime);
    }
  }, [currentTime, isPlaying, playbackRate, getPlaybackRate]);

  const lines = useMemo<LyricLine[]>(() => {
    if (rawSynced) {
      const parsed = parseLrcLyrics(rawSynced, effectiveDuration, {
        referenceDuration: lyricsRefDuration,
        trackTitle: currentTrack?.title,
      });
      if (parsed.length > 0) return parsed;
    }
    if (rawPlain) {
      const paced = pacePlainLyrics(rawPlain, effectiveDuration);
      if (paced.length > 0) return paced;
    }
    return [];
  }, [rawSynced, rawPlain, effectiveDuration, lyricsRefDuration, currentTrack?.title]);

  const hasLines = lines.length > 0;

  // High-precision sub-frame audio clock & playback-rate interpolator with real-time silence freeze
  useEffect(() => {
    if (!isPlaying || !hasLines) return;
    let rafId = 0;
    let lastCommitAt = 0;

    const tick = (now: number) => {
      if (document.hidden) {
        rafId = requestAnimationFrame(tick);
        return;
      }

      const rawClock = getPlaybackTime();
      const rawRate = Math.max(0.5, Math.min(3, getPlaybackRate() || 1));
      const jumped = Math.abs(rawClock - lastRawClockRef.current) > 0.35;

      // Re-anchor interpolation whenever the hardware media clock advances, jumps, or speed changes
      if (rawClock !== lastRawClockRef.current || Math.abs(rawRate - clockAnchorRef.current.rate) > 0.01) {
        lastRawClockRef.current = rawClock;
        clockAnchorRef.current = {
          mediaTime: rawClock,
          perfTime: now,
          rate: rawRate,
        };
      }

      // Compute smooth sub-frame timestamp synced tightly to playback speed and output latency
      const elapsedWallSec = Math.max(0, (now - clockAnchorRef.current.perfTime) / 1000);
      const interpolated = clockAnchorRef.current.mediaTime + elapsedWallSec * rawRate;
      const boundedClock = Math.max(
        Math.max(0, rawClock - 0.08),
        Math.min(rawClock + 0.14 * rawRate, interpolated)
      );
      const audioCtx = analyser?.context as AudioContext | undefined;
      const latencyCompSec =
        audioCtx && typeof audioCtx.outputLatency === 'number' && audioCtx.outputLatency > 0
          ? Math.min(0.06, audioCtx.outputLatency * 0.6) * rawRate
          : 0;
      const effectiveTime = Math.max(0, boundedClock - latencyCompSec);

      if (jumped) {
        silenceStartedAtRef.current = null;
        liveTimeRef.current = effectiveTime;
        lastCommitAt = now;
        setLiveTime(effectiveTime);
        rafId = requestAnimationFrame(tick);
        return;
      }

      if (isBuffering) {
        rafId = requestAnimationFrame(tick);
        return;
      }

      const silenceHoldDelayMs = Math.max(90, Math.round(BASE_SILENCE_HOLD_DELAY_MS / rawRate));
      if (analyser && !isAudioMuted && analyser.context.state === 'running') {
        try {
          if (!timeDomainBufRef.current || timeDomainBufRef.current.length !== analyser.fftSize) {
            timeDomainBufRef.current = new Uint8Array(new ArrayBuffer(analyser.fftSize));
          }
          const rms = measureAudioRms(analyser, timeDomainBufRef.current);
          if (rms < SILENCE_RMS_THRESHOLD) {
            if (silenceStartedAtRef.current === null) {
              silenceStartedAtRef.current = now;
            }
            if (now - silenceStartedAtRef.current >= silenceHoldDelayMs) {
              rafId = requestAnimationFrame(tick);
              return;
            }
          } else {
            silenceStartedAtRef.current = null;
          }
        } catch {
          silenceStartedAtRef.current = null;
        }
      } else {
        silenceStartedAtRef.current = null;
      }

      liveTimeRef.current = effectiveTime;
      // Scale UI commit cadence dynamically with playback speed (up to 60fps on fast remixes)
      const commitIntervalMs = Math.max(16, Math.round(32 / Math.max(1, rawRate)));
      if (now - lastCommitAt >= commitIntervalMs) {
        lastCommitAt = now;
        setLiveTime(effectiveTime);
      }
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, hasLines, isBuffering, isAudioMuted, analyser, getPlaybackTime, getPlaybackRate]);

  useEffect(() => {
    setFetchError(false);
    setRetryNonce(0);
  }, [currentTrack?.id]);

  useEffect(() => {
    if (!fetchError || !currentTrack) return;
    const handleOnline = () => setRetryNonce((prev) => prev + 1);
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [fetchError, currentTrack?.id]);

  const activeTrackIdRef = useRef<string | null>(null);
  const hasLoadedLyricsRef = useRef(false);
  hasLoadedLyricsRef.current = Boolean(rawSynced || rawPlain);

  useEffect(() => {
    if (!currentTrack) {
      activeTrackIdRef.current = null;
      setRawSynced(null);
      setRawPlain(null);
      setLyricsRefDuration(null);
      setIsLoading(false);
      setFetchError(false);
      return;
    }

    const isSameTrack = activeTrackIdRef.current === currentTrack.id;
    activeTrackIdRef.current = currentTrack.id;

    const embeddedLyrics = currentTrack.lyrics?.trim() || null;
    const embeddedHasTimestamps = Boolean(
      embeddedLyrics && /\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]/.test(embeddedLyrics)
    );

    const controller = new AbortController();
    if (!isSameTrack) {
      setIsLoading(!embeddedLyrics);
      setFetchError(false);
      setRawSynced(embeddedHasTimestamps ? embeddedLyrics : null);
      setRawPlain(!embeddedHasTimestamps ? embeddedLyrics : null);
      setLyricsRefDuration(null);
    } else if (!hasLoadedLyricsRef.current) {
      setIsLoading(!embeddedLyrics);
      setFetchError(false);
    }

    fetchTrackLyrics(
      currentTrack.title,
      currentTrack.artist,
      currentTrack.duration || 0,
      controller.signal,
      {
        trackId: currentTrack.id,
        fileName: currentTrack.fileName,
        album: currentTrack.album,
        source: currentTrack.source,
        forceRefresh: retryNonce > 0,
      }
    )
      .then((data) => {
        if (controller.signal.aborted || !data) return;
        setFetchError(false);
        if (data.syncedLyrics || data.plainLyrics) {
          setRawSynced(data.syncedLyrics);
          setRawPlain(data.plainLyrics);
          setLyricsRefDuration(
            typeof data.duration === 'number' && data.duration > 0 ? data.duration : null
          );
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && !embeddedLyrics && !hasLoadedLyricsRef.current) {
          setFetchError(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      });

    return () => controller.abort();
  }, [
    currentTrack?.id,
    currentTrack?.title,
    currentTrack?.artist,
    currentTrack?.album,
    currentTrack?.fileName,
    retryNonce,
  ]);

  const syncState = useMemo(
    () => computeSyncState(lines, liveTime, playbackRate),
    [lines, liveTime, playbackRate]
  );
  const activeIndex = syncState.activeIndex;
  const scrollTargetIndex =
    syncState.activeIndex >= 0
      ? syncState.activeIndex
      : syncState.mode === 'instrumental' || syncState.mode === 'intro'
      ? syncState.nextLineIndex
      : -1;

  useEffect(() => {
    if (scrollTargetIndex < 0) return;
    if (Date.now() - userScrolledAtRef.current < 3000) return;

    const container = containerRef.current;
    const targetEl = lineRefs.current[scrollTargetIndex];
    if (!container || !targetEl) return;

    const targetTop =
      targetEl.offsetTop - container.clientHeight / 2 + targetEl.clientHeight / 2;

    container.scrollTo({
      top: Math.max(0, targetTop),
      behavior: 'smooth',
    });
  }, [scrollTargetIndex]);

  return (
    <div
      aria-label="Real-time lyrics"
      className="yky-lyrics-box flex-1 min-h-[120px] bg-[#08080A] border border-white/[0.08] rounded-xl flex flex-col overflow-hidden relative"
    >
      {!currentTrack ? (
        <div className="h-full flex items-center justify-center px-4 text-center">
          <p className="text-xs text-white/45">
            Play a track to display live lyrics
          </p>
        </div>
      ) : isLoading ? (
        <div className="h-full flex flex-col items-center justify-center gap-2.5 px-6">
          <div className="h-3.5 w-3/4 rounded bg-white/15 animate-pulse" />
          <div className="h-4 w-5/6 rounded bg-white/25 animate-pulse" />
          <div className="h-3.5 w-2/3 rounded bg-white/10 animate-pulse" />
        </div>
      ) : lines.length === 0 ? (
        <div className="h-full flex flex-col items-center justify-center gap-2 px-5 text-center">
          <p className="text-xs text-white/55">
            {fetchError
              ? 'Unable to reach live lyrics right now'
              : 'No lyrics available for this track'}
          </p>
          <button
            type="button"
            onClick={() => setRetryNonce((prev) => prev + 1)}
            className="px-3 py-1 rounded-md text-[11px] font-semibold bg-[#EA4D2E] hover:bg-[#F25E40] text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA4D2E]"
          >
            {fetchError ? 'Retry Lyrics' : 'Refresh'}
          </button>
        </div>
      ) : (
        <>
          <div className="pointer-events-none absolute inset-x-0 top-0 h-5 bg-gradient-to-b from-[#08080A] to-transparent z-10" />
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-6 bg-gradient-to-t from-[#08080A] to-transparent z-10" />

          <div
            ref={containerRef}
            onWheel={() => {
              userScrolledAtRef.current = Date.now();
            }}
            onTouchMove={() => {
              userScrolledAtRef.current = Date.now();
            }}
            className="h-full overflow-y-auto yky-scroll px-4 py-8 space-y-2.5"
          >
            {lines.map((line, index) => {
              const isActive = syncState.mode === 'vocal' && index === activeIndex;
              const isPast =
                syncState.mode === 'vocal'
                  ? activeIndex >= 0 && index < activeIndex
                  : syncState.mode === 'instrumental' || syncState.mode === 'ended'
                  ? index <= syncState.lastCompletedIndex
                  : false;

              return (
                <button
                  key={`${line.time}-${index}`}
                  ref={(el) => {
                    lineRefs.current[index] = el;
                  }}
                  type="button"
                  onClick={() => onSeek(line.time)}
                  className={`w-full text-left block rounded-md px-2 py-1 ease-out origin-left cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/60 ${
                    playbackRate >= 1.25 ? 'transition-all duration-150' : 'transition-all duration-300'
                  } ${
                    isActive
                      ? 'font-semibold text-base lg:text-[17px] opacity-100 scale-[1.02]'
                      : isPast
                      ? 'text-white/30 text-sm font-normal hover:text-white/60'
                      : 'text-white/50 text-sm font-normal hover:text-white/80'
                  }`}
                >
                  {isActive ? (
                    <span className="flex flex-wrap gap-x-1.5 leading-snug">
                      {line.words.map((word, wIdx) => {
                        const span = Math.max(0.05, word.endTime - word.startTime);
                        const progress = Math.max(
                          0,
                          Math.min(100, ((liveTime - word.startTime) / span) * 100)
                        );
                        const isDone = liveTime >= word.endTime;
                        const isCurrentWord = liveTime >= word.startTime && liveTime < word.endTime;

                        return (
                          <span
                            key={`${wIdx}-${word.text}`}
                            className={`inline-block ${
                              playbackRate >= 1.25 ? 'transition-transform duration-75' : 'transition-transform duration-150'
                            } ${
                              isCurrentWord
                                ? 'scale-[1.04] drop-shadow-[0_0_10px_rgba(255,46,46,0.55)]'
                                : ''
                            }`}
                            style={
                              isDone
                                ? { color: '#FF2E2E' }
                                : isCurrentWord
                                ? {
                                    backgroundImage: `linear-gradient(to right, #FF2E2E ${progress}%, #FFFFFF ${progress}%)`,
                                    WebkitBackgroundClip: 'text',
                                    backgroundClip: 'text',
                                    color: 'transparent',
                                  }
                                : { color: '#FFFFFF' }
                            }
                          >
                            {word.text}
                          </span>
                        );
                      })}
                    </span>
                  ) : (
                    <span className="block leading-snug">{line.text}</span>
                  )}
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
