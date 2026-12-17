import { useEffect, useRef } from 'react';
import { Globe, Info, Loader2, Search } from 'lucide-react';
import type { AutoLanguage } from '../types/music';

interface HeaderVisualizerProps {
  analyser: AnalyserNode | null;
  isPlaying: boolean;
  audioVolume: number;
  isOnlineOpen: boolean;
  isAboutOpen: boolean;
  isAutoMenuOpen: boolean;
  autoLanguage: AutoLanguage | null;
  isLoadingAuto: boolean;
  onToggleAutoMenu: () => void;
  onCloseAutoMenu: () => void;
  onSelectAutoLanguage: (language: AutoLanguage) => void;
  onToggleOnline: () => void;
  onOpenAbout: () => void;
}

interface FallingParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  hue: number;
  alpha: number;
  decay: number;
}

export function HeaderVisualizer({
  analyser,
  isPlaying,
  audioVolume,
  isOnlineOpen,
  isAboutOpen,
  isAutoMenuOpen,
  autoLanguage,
  isLoadingAuto,
  onToggleAutoMenu,
  onCloseAutoMenu,
  onSelectAutoLanguage,
  onToggleOnline,
  onOpenAbout,
}: HeaderVisualizerProps) {
  const autoMenuRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const smoothedRef = useRef<number[]>([]);
  const peakYRef = useRef<number[]>([]);
  const peakVelRef = useRef<number[]>([]);
  const particlesRef = useRef<FallingParticle[]>([]);

  useEffect(() => {
    if (!isAutoMenuOpen) return;

    const handlePointerDown = (e: MouseEvent) => {
      if (autoMenuRef.current && !autoMenuRef.current.contains(e.target as Node)) {
        onCloseAutoMenu();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onCloseAutoMenu();
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isAutoMenuOpen, onCloseAutoMenu]);

  useEffect(() => {
    if (!isPlaying) {
      smoothedRef.current = [];
      peakYRef.current = [];
      peakVelRef.current = [];
      particlesRef.current = [];
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let rafId = 0;

    const frequencyBuffer = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    const timeDomainBuffer = analyser ? new Uint8Array(analyser.fftSize) : null;
    const sampleRate = analyser?.context.sampleRate || 44100;
    const nyquist = sampleRate / 2;

    const renderFrame = () => {
      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(240, Math.floor(rect.width));
      const height = Math.max(48, Math.floor(rect.height));

      if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
        canvas.width = width * dpr;
        canvas.height = height * dpr;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const barCount = Math.max(48, Math.min(120, Math.floor(width / 11)));
      if (smoothedRef.current.length !== barCount) {
        smoothedRef.current = new Array(barCount).fill(2);
        peakYRef.current = new Array(barCount).fill(height - 3);
        peakVelRef.current = new Array(barCount).fill(0);
      }

      const gap = 3;
      const barWidth = Math.max(2, (width - gap * (barCount - 1)) / barCount);

      let bassEnergy = 0;
      let audioIntensity = 0;

      if (analyser && frequencyBuffer && timeDomainBuffer) {
        if (analyser.context.state === 'suspended' && 'resume' in analyser.context) {
          void (analyser.context as AudioContext).resume();
        }
        analyser.getByteFrequencyData(frequencyBuffer);
        analyser.getByteTimeDomainData(timeDomainBuffer);

        // Compute real-time time-domain RMS intensity
        let rmsSq = 0;
        for (let i = 0; i < timeDomainBuffer.length; i += 1) {
          const norm = (timeDomainBuffer[i] - 128) / 128;
          rmsSq += norm * norm;
        }
        const rms = Math.sqrt(rmsSq / timeDomainBuffer.length);
        audioIntensity = Math.min(1.35, rms * 3.1);

        // Compute dedicated sub-bass & kick energy (32 Hz - 160 Hz)
        const bassMinBin = Math.max(1, Math.floor((32 / nyquist) * frequencyBuffer.length));
        const bassMaxBin = Math.max(
          bassMinBin + 1,
          Math.min(frequencyBuffer.length - 1, Math.ceil((160 / nyquist) * frequencyBuffer.length))
        );
        let bassSum = 0;
        for (let b = bassMinBin; b <= bassMaxBin; b += 1) {
          bassSum += frequencyBuffer[b] / 255;
        }
        bassEnergy = bassSum / (bassMaxBin - bassMinBin + 1);
      }

      // Compensate gently when user lowers player volume so low-volume playback remains expressive without faking silence
      const volumeComp = audioVolume > 0.01 ? Math.min(2.1, 1 / Math.max(0.48, audioVolume)) : 0;
      const minFreq = 32;
      const maxFreq = Math.min(13500, nyquist * 0.85);
      const maxBarHeight = height - 6;

      for (let i = 0; i < barCount; i += 1) {
        let targetHeight = 2;

        if (!prefersReducedMotion && analyser && frequencyBuffer) {
          const t0 = i / barCount;
          const t1 = (i + 1) / barCount;
          const f0 = minFreq * Math.pow(maxFreq / minFreq, t0);
          const f1 = minFreq * Math.pow(maxFreq / minFreq, t1);

          const binStart = Math.max(
            1,
            Math.min(frequencyBuffer.length - 1, Math.floor((f0 / nyquist) * frequencyBuffer.length))
          );
          const binEnd = Math.max(
            binStart,
            Math.min(frequencyBuffer.length - 1, Math.ceil((f1 / nyquist) * frequencyBuffer.length))
          );

          let peakBin = 0;
          let sumBin = 0;
          for (let b = binStart; b <= binEnd; b += 1) {
            const v = frequencyBuffer[b] / 255;
            if (v > peakBin) peakBin = v;
            sumBin += v;
          }
          const avgBin = sumBin / (binEnd - binStart + 1);
          // Blend peak and average energy for responsive yet smooth musical motion
          const bandEnergy = peakBin * 0.65 + avgBin * 0.35;

          if (bandEnergy > 0.005) {
            // Boost sub-bass / kick response on low end and apply gentle high-frequency tilt compensation
            const isBassBand = t0 < 0.28;
            const spectralTilt = 1 + t0 * 0.38;
            const bassWeight = isBassBand ? 1 + bassEnergy * 0.35 : 1 + audioIntensity * 0.18;
            const curved = Math.pow(Math.min(1, bandEnergy * volumeComp * spectralTilt * bassWeight), 1.12);
            targetHeight = Math.max(3, Math.min(maxBarHeight, 3 + curved * (maxBarHeight - 3)));
          }
        }

        const prev = smoothedRef.current[i] || 2;
        const nextVal = targetHeight > prev ? prev + (targetHeight - prev) * 0.56 : prev * 0.82;
        const barH = Math.max(2, nextVal);
        smoothedRef.current[i] = barH;

        const x = Math.round(i * (barWidth + gap));
        const w = Math.max(2, Math.round(barWidth));
        const topY = Math.round(height - barH);

        // High-contrast vivid neon spectrum gradient across full header width
        const hue = (335 + (i / barCount) * 300) % 360;
        const tipHue = (hue + 28) % 360;
        const barGrad = ctx.createLinearGradient(0, height, 0, topY);
        barGrad.addColorStop(0, `hsla(${hue}, 100%, 52%, 0.45)`);
        barGrad.addColorStop(0.5, `hsla(${hue}, 100%, 58%, 0.95)`);
        barGrad.addColorStop(1, `hsla(${tipHue}, 100%, 70%, 1)`);

        ctx.fillStyle = barGrad;
        ctx.fillRect(x, topY, w, Math.round(barH));

        // Gravity-driven falling peak cap + burst particles triggered by real bass/peak surges
        if (!prefersReducedMotion) {
          const currentPeakY = peakYRef.current[i];
          if (topY < currentPeakY) {
            const surge = currentPeakY - topY;
            peakYRef.current[i] = topY;
            peakVelRef.current[i] = -Math.min(2.6, surge * 0.16);

            if (
              surge > 5 &&
              particlesRef.current.length < 240 &&
              Math.random() < Math.min(0.75, 0.25 + bassEnergy * 0.65)
            ) {
              particlesRef.current.push({
                x: x + w * 0.5 + (Math.random() - 0.5) * w,
                y: topY,
                vx: (Math.random() - 0.5) * 1.0,
                vy: -(0.6 + Math.random() * 1.6),
                size: 1.5 + Math.random() * 2,
                hue: tipHue,
                alpha: 1,
                decay: 0.015 + Math.random() * 0.018,
              });
            }
          } else {
            peakVelRef.current[i] += 0.16;
            peakYRef.current[i] = Math.min(height - 2, currentPeakY + peakVelRef.current[i]);
          }

          if (peakYRef.current[i] < height - 3) {
            ctx.fillStyle = `hsla(${tipHue}, 100%, 78%, 1)`;
            ctx.fillRect(x, Math.round(peakYRef.current[i]), w, 2);
          }
        }
      }

      // Update & draw particle-style falling sparks
      if (!prefersReducedMotion && particlesRef.current.length > 0) {
        const alive: FallingParticle[] = [];
        for (const p of particlesRef.current) {
          p.vy += 0.085; // downward gravity
          p.x += p.vx;
          p.y += p.vy;
          p.alpha -= p.decay;

          if (p.alpha > 0.04 && p.y <= height + 2) {
            alive.push(p);
            ctx.fillStyle = `hsla(${p.hue}, 100%, 75%, ${p.alpha})`;
            ctx.fillRect(Math.round(p.x), Math.round(p.y), p.size, p.size);
          }
        }
        particlesRef.current = alive;
      }

      rafId = requestAnimationFrame(renderFrame);
    };

    rafId = requestAnimationFrame(renderFrame);
    return () => cancelAnimationFrame(rafId);
  }, [analyser, isPlaying, audioVolume]);

  const autoLanguages: Array<{ id: AutoLanguage; label: string }> = [
    { id: 'english', label: 'English' },
    { id: 'hindi', label: 'Hindi' },
    { id: 'punjabi', label: 'Punjabi' },
    { id: 'haryanvi', label: 'Haryanvi' },
    { id: 'hindi-bhakti', label: 'Hindi Bhakti' },
    { id: 'punjabi-bhakti', label: 'Punjabi Bhakti' },
  ];

  return (
    <header className="yky-header relative z-50 h-16 shrink-0 border-b border-white/[0.1] bg-[#040405] px-3 sm:px-5 lg:px-7 flex items-center justify-between gap-2 sm:gap-5">
      {/* Full-Width 100% Dynamic Multi-Colored Neon Audio Visualizer with Falling Particles (only shown during active playback) */}
      {isPlaying && (
        <div className="absolute inset-0 overflow-hidden pointer-events-none">
          <canvas
            ref={canvasRef}
            aria-label="Full-width real-time multi-colored audio visualizer"
            className="w-full h-full block"
          />
        </div>
      )}

      {/* Left Zone: Logo + Brand Title floating directly over the visualizer */}
      <div className="relative z-10 flex items-center gap-2 sm:gap-3 min-w-0 flex-1">
        <img
          src="./assets/aistudio/logo_31cfa3bc.png"
          alt="Yaaro Ka Yaar Logo"
          referrerPolicy="no-referrer"
          className="h-8 w-8 sm:h-10 sm:w-10 lg:h-11 lg:w-11 rounded-lg object-cover shrink-0 drop-shadow-[0_2px_8px_rgba(0,0,0,0.9)]"
        />
        <h1 className="font-display text-xs sm:text-base lg:text-xl font-bold tracking-tight text-white truncate drop-shadow-[0_2px_10px_rgba(0,0,0,0.95)]">
          Yaaro Ka Yaar Music Player
        </h1>
      </div>

      {/* Right Zone: Transparent AUTO Language Menu + Online Search Button + About Button */}
      <div className="static lg:relative z-20 flex items-center gap-1.5 sm:gap-2.5 shrink-0">
        <div ref={autoMenuRef} className="static lg:relative">
          <button
            type="button"
            onClick={onToggleAutoMenu}
            aria-haspopup="menu"
            aria-expanded={isAutoMenuOpen}
            className={`inline-flex items-center gap-1.5 px-2.5 sm:px-3.5 py-2 sm:py-2.5 rounded-lg bg-transparent text-white text-xs sm:text-sm font-semibold tracking-wider whitespace-nowrap shrink-0 border transition-colors duration-150 drop-shadow-[0_1px_6px_rgba(0,0,0,0.95)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white cursor-pointer ${
              isAutoMenuOpen || autoLanguage
                ? 'border-white/80'
                : 'border-white/35 hover:border-white/80'
            }`}
          >
            {isLoadingAuto && <Loader2 className="w-3.5 h-3.5 text-white animate-spin" />}
            <span>AUTO</span>
          </button>

          {isAutoMenuOpen && (
            <div
              role="menu"
              aria-label="Select language for trending playback"
              className="absolute right-2 sm:right-5 lg:right-0 top-full mt-1.5 bg-[#111114] border border-white/15 rounded-xl shadow-[0_18px_40px_rgba(0,0,0,0.9)] p-1.5 grid grid-cols-2 min-[460px]:grid-cols-3 lg:flex lg:flex-nowrap items-stretch gap-1 sm:gap-1.5 w-max max-w-[calc(100vw-1rem)] sm:max-w-[calc(100vw-2.5rem)] lg:max-w-none z-50"
            >
              {autoLanguages.map((lang) => {
                const isSelected = autoLanguage === lang.id;
                return (
                  <button
                    key={lang.id}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      onCloseAutoMenu();
                      onSelectAutoLanguage(lang.id);
                    }}
                    className={`px-2.5 sm:px-3 py-2 rounded-lg text-xs sm:text-sm font-medium flex items-center justify-center text-center leading-tight whitespace-nowrap transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-[#EA4D2E] text-white'
                        : 'text-white/90 hover:bg-white/[0.08] hover:text-white'
                    }`}
                  >
                    <span>{lang.label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <button
          type="button"
          onClick={onToggleOnline}
          aria-expanded={isOnlineOpen}
          className={`inline-flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-4 py-2 sm:py-2.5 rounded-lg text-xs sm:text-sm font-semibold whitespace-nowrap shrink-0 border transition-colors duration-150 drop-shadow-[0_1px_6px_rgba(0,0,0,0.95)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA4D2E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#040405] cursor-pointer ${
            isOnlineOpen
              ? 'bg-[#EA4D2E] text-white border-[#EA4D2E] hover:bg-[#F25E40]'
              : 'bg-transparent text-white border-white/35 hover:border-white/80'
          }`}
        >
          {isOnlineOpen ? <Search className="w-3.5 h-3.5 sm:w-4 sm:h-4" /> : <Globe className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-[#EA4D2E]" />}
          <span>Online</span>
        </button>

        <button
          type="button"
          onClick={onOpenAbout}
          aria-label="About Yaaro Ka Yaar, Terms of Service, and Privacy Policy"
          aria-expanded={isAboutOpen}
          title="About Yaaro Ka Yaar"
          className={`h-8 w-8 sm:h-10 sm:w-10 inline-flex items-center justify-center rounded-lg whitespace-nowrap shrink-0 border transition-colors duration-150 drop-shadow-[0_1px_6px_rgba(0,0,0,0.95)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA4D2E] focus-visible:ring-offset-2 focus-visible:ring-offset-[#040405] cursor-pointer ${
            isAboutOpen
              ? 'bg-[#EA4D2E] text-white border-[#EA4D2E] hover:bg-[#F25E40]'
              : 'bg-transparent text-white border-white/35 hover:border-white/80'
          }`}
        >
          <Info className="w-3.5 h-3.5 sm:w-4 sm:h-4" />
        </button>
      </div>
    </header>
  );
}
