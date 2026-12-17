import type {
  AudioEnhancementSettings,
  EqBandDefinition,
  EqPresetId,
  ResolvedOutputDevice,
} from '../types/audio';

const STORAGE_KEY = 'yaaro_ka_yaar_audio_dsp_v1';

export const EQ_BAND_DEFINITIONS: EqBandDefinition[] = [
  { label: '60Hz', frequency: 60, type: 'lowshelf', q: 0.7 },
  { label: '150Hz', frequency: 150, type: 'peaking', q: 1.0 },
  { label: '400Hz', frequency: 400, type: 'peaking', q: 1.1 },
  { label: '1.2k', frequency: 1200, type: 'peaking', q: 1.0 },
  { label: '4k', frequency: 4000, type: 'peaking', q: 1.1 },
  { label: '10k', frequency: 10000, type: 'highshelf', q: 0.7 },
];

export const EQ_PRESETS: Record<
  Exclude<EqPresetId, 'custom'>,
  {
    name: string;
    bands: [number, number, number, number, number, number];
    dolbyClarity: boolean;
    clarityAmount: number;
    bassBoost: boolean;
    bassAmount: number;
    spatialWidth: number;
  }
> = {
  balanced: {
    name: 'Balanced HD',
    bands: [2, 1.5, -0.5, 1, 2, 2.5],
    dolbyClarity: true,
    clarityAmount: 55,
    bassBoost: true,
    bassAmount: 45,
    spatialWidth: 60,
  },
  dolby: {
    name: 'Dolby Clarity',
    bands: [3, 2, -1.5, 2.5, 4, 4.5],
    dolbyClarity: true,
    clarityAmount: 80,
    bassBoost: true,
    bassAmount: 55,
    spatialWidth: 78,
  },
  bass: {
    name: 'Deep Bass',
    bands: [6.5, 5, -1, 0.5, 2, 2.5],
    dolbyClarity: true,
    clarityAmount: 50,
    bassBoost: true,
    bassAmount: 85,
    spatialWidth: 62,
  },
  vocal: {
    name: 'Vocal Studio',
    bands: [0, 0.5, -1.5, 3.5, 4, 3],
    dolbyClarity: true,
    clarityAmount: 72,
    bassBoost: false,
    bassAmount: 25,
    spatialWidth: 50,
  },
  bluetooth_hifi: {
    name: 'Bluetooth Hi-Fi',
    bands: [4.5, 3, -1, 1.5, 3.5, 5],
    dolbyClarity: true,
    clarityAmount: 75,
    bassBoost: true,
    bassAmount: 70,
    spatialWidth: 82,
  },
};

export const DEFAULT_AUDIO_SETTINGS: AudioEnhancementSettings = {
  dolbyClarity: true,
  clarityAmount: 68,
  bassBoost: true,
  bassAmount: 60,
  spatialWidth: 68,
  outputProfile: 'auto',
  preset: 'dolby',
  eqBands: [...EQ_PRESETS.dolby.bands],
};

export function loadAudioSettings(): AudioEnhancementSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_AUDIO_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AudioEnhancementSettings>;
    const bands =
      Array.isArray(parsed.eqBands) && parsed.eqBands.length === 6
        ? (parsed.eqBands.map((v) =>
            Math.max(-12, Math.min(12, Number(v) || 0))
          ) as [number, number, number, number, number, number])
        : [...DEFAULT_AUDIO_SETTINGS.eqBands];

    return {
      dolbyClarity:
        typeof parsed.dolbyClarity === 'boolean'
          ? parsed.dolbyClarity
          : DEFAULT_AUDIO_SETTINGS.dolbyClarity,
      clarityAmount:
        typeof parsed.clarityAmount === 'number'
          ? Math.max(0, Math.min(100, parsed.clarityAmount))
          : DEFAULT_AUDIO_SETTINGS.clarityAmount,
      bassBoost:
        typeof parsed.bassBoost === 'boolean'
          ? parsed.bassBoost
          : DEFAULT_AUDIO_SETTINGS.bassBoost,
      bassAmount:
        typeof parsed.bassAmount === 'number'
          ? Math.max(0, Math.min(100, parsed.bassAmount))
          : DEFAULT_AUDIO_SETTINGS.bassAmount,
      spatialWidth:
        typeof parsed.spatialWidth === 'number'
          ? Math.max(0, Math.min(100, parsed.spatialWidth))
          : DEFAULT_AUDIO_SETTINGS.spatialWidth,
      outputProfile:
        parsed.outputProfile === 'speakers' ||
        parsed.outputProfile === 'bluetooth' ||
        parsed.outputProfile === 'auto'
          ? parsed.outputProfile
          : 'auto',
      preset:
        parsed.preset &&
        ['balanced', 'dolby', 'bass', 'vocal', 'bluetooth_hifi', 'custom'].includes(
          parsed.preset
        )
          ? parsed.preset
          : 'dolby',
      eqBands: bands as [number, number, number, number, number, number],
    };
  } catch {
    return DEFAULT_AUDIO_SETTINGS;
  }
}

export function saveAudioSettings(settings: AudioEnhancementSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota issues
  }
}

const BLUETOOTH_KEYWORDS = [
  'bluetooth',
  'airpods',
  'buds',
  'earbuds',
  'headphone',
  'headset',
  'a2dp',
  'wireless',
  'jbl',
  'sony',
  'bose',
  'beats',
  'anker',
  'soundcore',
  'sennheiser',
  'oneplus',
  'nothing ear',
  'boat',
];

export async function detectOutputDevice(): Promise<{
  resolved: ResolvedOutputDevice;
  deviceLabel: string;
}> {
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return { resolved: 'speakers', deviceLabel: 'Device Speakers' };
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter((d) => d.kind === 'audiooutput');

    const defaultOrFirst =
      outputs.find((d) => d.deviceId === 'default') || outputs[0];

    for (const dev of outputs) {
      const label = (dev.label || '').toLowerCase();
      if (label && BLUETOOTH_KEYWORDS.some((kw) => label.includes(kw))) {
        return {
          resolved: 'bluetooth',
          deviceLabel: dev.label || 'Bluetooth Audio',
        };
      }
    }

    if (defaultOrFirst?.label) {
      return {
        resolved: 'speakers',
        deviceLabel: defaultOrFirst.label,
      };
    }

    return { resolved: 'speakers', deviceLabel: 'Device Speakers' };
  } catch {
    return { resolved: 'speakers', deviceLabel: 'Device Speakers' };
  }
}

function buildWarmBassSaturationCurve(): Float32Array<ArrayBuffer> {
  const samples = 512;
  const buffer = new ArrayBuffer(samples * 4);
  const curve = new Float32Array(buffer);
  const k = 2.4;
  for (let i = 0; i < samples; i += 1) {
    const x = (i * 2) / samples - 1;
    curve[i] = ((1 + k) * x) / (1 + k * Math.abs(x));
  }
  return curve;
}

export class AudioEnhancementPipeline {
  readonly context: AudioContext;
  readonly analyser: AnalyserNode;

  private readonly inputTrim: GainNode;
  private readonly subSonicHighpass: BiquadFilterNode;
  private readonly eqFilters: BiquadFilterNode[];
  private readonly clarityPresence: BiquadFilterNode;
  private readonly clarityAir: BiquadFilterNode;
  private readonly speakerPunch: BiquadFilterNode;

  // Parallel bass harmonic exciter
  private readonly bassLowpass: BiquadFilterNode;
  private readonly bassShaper: WaveShaperNode;
  private readonly bassBlendGain: GainNode;

  // Mid/Side spatializer
  private readonly splitter: ChannelSplitterNode;
  private readonly merger: ChannelMergerNode;
  private readonly midL: GainNode;
  private readonly midR: GainNode;
  private readonly sidePos: GainNode;
  private readonly sideNeg: GainNode;
  private readonly outL: GainNode;
  private readonly outR: GainNode;
  private readonly sideWidthGain: GainNode;
  private readonly sideInvertGain: GainNode;

  private readonly compressor: DynamicsCompressorNode;
  private readonly makeupGain: GainNode;

  constructor(audioElement: HTMLAudioElement) {
    const AudioContextCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;

    const ctx = new AudioContextCtor({ latencyHint: 'playback' });
    this.context = ctx;

    const source = ctx.createMediaElementSource(audioElement);

    this.inputTrim = ctx.createGain();
    this.inputTrim.gain.value = 0.88;

    this.subSonicHighpass = ctx.createBiquadFilter();
    this.subSonicHighpass.type = 'highpass';
    this.subSonicHighpass.frequency.value = 32;
    this.subSonicHighpass.Q.value = 0.707;

    this.eqFilters = EQ_BAND_DEFINITIONS.map((def) => {
      const f = ctx.createBiquadFilter();
      f.type = def.type;
      f.frequency.value = def.frequency;
      f.Q.value = def.q;
      f.gain.value = 0;
      return f;
    });

    this.speakerPunch = ctx.createBiquadFilter();
    this.speakerPunch.type = 'peaking';
    this.speakerPunch.frequency.value = 125;
    this.speakerPunch.Q.value = 1.1;
    this.speakerPunch.gain.value = 0;

    // Dolby-like clarity filters
    this.clarityPresence = ctx.createBiquadFilter();
    this.clarityPresence.type = 'peaking';
    this.clarityPresence.frequency.value = 3200;
    this.clarityPresence.Q.value = 0.9;
    this.clarityPresence.gain.value = 0;

    this.clarityAir = ctx.createBiquadFilter();
    this.clarityAir.type = 'highshelf';
    this.clarityAir.frequency.value = 11000;
    this.clarityAir.gain.value = 0;

    // Parallel bass harmonic enhancer
    this.bassLowpass = ctx.createBiquadFilter();
    this.bassLowpass.type = 'lowpass';
    this.bassLowpass.frequency.value = 105;
    this.bassLowpass.Q.value = 0.8;

    this.bassShaper = ctx.createWaveShaper();
    this.bassShaper.curve = buildWarmBassSaturationCurve();
    this.bassShaper.oversample = '2x';

    this.bassBlendGain = ctx.createGain();
    this.bassBlendGain.gain.value = 0.14;

    // Mid/Side stereo spatializer matrix
    this.splitter = ctx.createChannelSplitter(2);
    this.merger = ctx.createChannelMerger(2);

    this.midL = ctx.createGain();
    this.midR = ctx.createGain();
    this.midL.gain.value = 0.5;
    this.midR.gain.value = 0.5;

    this.sidePos = ctx.createGain();
    this.sideNeg = ctx.createGain();
    this.sidePos.gain.value = 0.5;
    this.sideNeg.gain.value = -0.5;

    this.sideWidthGain = ctx.createGain();
    this.sideWidthGain.gain.value = 1.0;

    this.sideInvertGain = ctx.createGain();
    this.sideInvertGain.gain.value = -1.0;

    this.outL = ctx.createGain();
    this.outR = ctx.createGain();
    this.outL.gain.value = 1.0;
    this.outR.gain.value = 1.0;

    // Master soft-knee dynamics compressor / limiter
    this.compressor = ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -14;
    this.compressor.knee.value = 12;
    this.compressor.ratio.value = 3.5;
    this.compressor.attack.value = 0.004;
    this.compressor.release.value = 0.16;

    this.makeupGain = ctx.createGain();
    this.makeupGain.gain.value = 1.08;

    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.65;
    this.analyser.minDecibels = -85;
    this.analyser.maxDecibels = -15;

    // Wire serial chain: source -> inputTrim -> subSonicHighpass -> EQ[0..5] -> speakerPunch -> clarityPresence -> clarityAir
    source.connect(this.inputTrim);
    this.inputTrim.connect(this.subSonicHighpass);

    let chainNode: AudioNode = this.subSonicHighpass;
    for (const eq of this.eqFilters) {
      chainNode.connect(eq);
      chainNode = eq;
    }
    chainNode.connect(this.speakerPunch);
    this.speakerPunch.connect(this.clarityPresence);
    this.clarityPresence.connect(this.clarityAir);

    // Parallel bass harmonic exciter fed from post-highpass into post-clarity sum
    this.subSonicHighpass.connect(this.bassLowpass);
    this.bassLowpass.connect(this.bassShaper);
    this.bassShaper.connect(this.bassBlendGain);

    // Sum main + bass harmonic exciter into stereo splitter
    this.clarityAir.connect(this.splitter);
    this.bassBlendGain.connect(this.splitter);

    // M/S encode: Mid = 0.5*L + 0.5*R, Side = 0.5*L - 0.5*R
    const midSum = ctx.createGain();
    const sideSum = ctx.createGain();
    this.splitter.connect(this.midL, 0);
    this.splitter.connect(this.midR, 1);
    this.midL.connect(midSum);
    this.midR.connect(midSum);

    this.splitter.connect(this.sidePos, 0);
    this.splitter.connect(this.sideNeg, 1);
    this.sidePos.connect(sideSum);
    this.sideNeg.connect(sideSum);

    // Width scaling on Side
    sideSum.connect(this.sideWidthGain);
    this.sideWidthGain.connect(this.sideInvertGain);

    // M/S decode: L = Mid + Side', R = Mid - Side'
    midSum.connect(this.outL);
    this.sideWidthGain.connect(this.outL);

    midSum.connect(this.outR);
    this.sideInvertGain.connect(this.outR);

    this.outL.connect(this.merger, 0, 0);
    this.outR.connect(this.merger, 0, 1);

    // Final mastering stage -> Analyser -> Destination
    this.merger.connect(this.compressor);
    this.compressor.connect(this.makeupGain);
    this.makeupGain.connect(this.analyser);
    this.analyser.connect(ctx.destination);
  }

  resumeIfNeeded(): void {
    if (this.context.state === 'suspended') {
      void this.context.resume();
    }
  }

  applySettings(
    settings: AudioEnhancementSettings,
    resolvedDevice: ResolvedOutputDevice
  ): void {
    const now = this.context.currentTime;
    const ramp = 0.03;

    const targetProfile: ResolvedOutputDevice =
      settings.outputProfile === 'auto' ? resolvedDevice : settings.outputProfile;

    const isBluetooth = targetProfile === 'bluetooth';

    // 1. Sub-sonic protection vs deep Bluetooth sub-bass extension
    const highpassFreq = isBluetooth ? 26 : 72;
    this.subSonicHighpass.frequency.setTargetAtTime(highpassFreq, now, ramp);

    // 2. 6-Band EQ + Bass Boost offset on low bands
    const bassFactor = settings.bassBoost ? settings.bassAmount / 100 : 0;
    const bassSubBoost = bassFactor * (isBluetooth ? 5.5 : 3.0);
    const bassUpperBoost = bassFactor * (isBluetooth ? 3.0 : 4.2);

    this.eqFilters.forEach((filter, idx) => {
      let db = settings.eqBands[idx] || 0;
      if (idx === 0) db += bassSubBoost;
      if (idx === 1) db += bassUpperBoost;
      // Gentle codec air compensation for Bluetooth A2DP
      if (idx === 5 && isBluetooth) db += 1.8;
      db = Math.max(-14, Math.min(15, db));
      filter.gain.setTargetAtTime(db, now, ramp);
    });

    // 3. Speaker upper-bass fullness compensation
    this.speakerPunch.gain.setTargetAtTime(
      isBluetooth ? 0.5 : 1.5 + bassFactor * 2.2,
      now,
      ramp
    );

    // 4. Dolby-like HD Clarity (vocal presence + crystal air)
    const clarityFactor = settings.dolbyClarity ? settings.clarityAmount / 100 : 0;
    this.clarityPresence.gain.setTargetAtTime(clarityFactor * 3.8, now, ramp);
    this.clarityAir.gain.setTargetAtTime(
      clarityFactor * (isBluetooth ? 4.4 : 3.2),
      now,
      ramp
    );

    // 5. Parallel Bass Harmonic Exciter blend
    const exciterGain = settings.bassBoost ? 0.08 + bassFactor * 0.22 : 0;
    this.bassBlendGain.gain.setTargetAtTime(exciterGain, now, ramp);

    // 6. Mid/Side Spatial Width (wider soundstage on Bluetooth, controlled clarity on Device Speakers)
    const baseWidth = 0.85 + (settings.spatialWidth / 100) * 0.55;
    const profileWidth = settings.dolbyClarity
      ? isBluetooth
        ? baseWidth * 1.15
        : baseWidth * 0.94
      : 1.0;
    this.sideWidthGain.gain.setTargetAtTime(
      Math.max(0.7, Math.min(1.65, profileWidth)),
      now,
      ramp
    );

    // 7. Mastering Compressor / Limiter tuned per output profile
    if (isBluetooth) {
      this.compressor.threshold.setTargetAtTime(-15, now, ramp);
      this.compressor.ratio.setTargetAtTime(3.2, now, ramp);
      this.compressor.attack.setTargetAtTime(0.005, now, ramp);
      this.compressor.release.setTargetAtTime(0.18, now, ramp);
      this.makeupGain.gain.setTargetAtTime(1.12, now, ramp);
    } else {
      this.compressor.threshold.setTargetAtTime(-11, now, ramp);
      this.compressor.ratio.setTargetAtTime(5.0, now, ramp);
      this.compressor.attack.setTargetAtTime(0.002, now, ramp);
      this.compressor.release.setTargetAtTime(0.12, now, ramp);
      this.makeupGain.gain.setTargetAtTime(1.15, now, ramp);
    }
  }
}
