export type OutputProfile = 'auto' | 'speakers' | 'bluetooth';

export type ResolvedOutputDevice = 'speakers' | 'bluetooth';

export type EqPresetId =
  | 'balanced'
  | 'dolby'
  | 'bass'
  | 'vocal'
  | 'bluetooth_hifi'
  | 'custom';

export interface EqBandDefinition {
  label: string;
  frequency: number;
  type: BiquadFilterType;
  q: number;
}

export interface AudioEnhancementSettings {
  dolbyClarity: boolean;
  clarityAmount: number; // 0 - 100
  bassBoost: boolean;
  bassAmount: number; // 0 - 100
  spatialWidth: number; // 0 - 100
  outputProfile: OutputProfile;
  preset: EqPresetId;
  eqBands: [number, number, number, number, number, number]; // -12 to +12 dB
}
