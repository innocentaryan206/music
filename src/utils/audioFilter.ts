export type ExclusionReason =
  | 'non_mp3'
  | 'voice_recording'
  | 'call_recording'
  | 'system_audio'
  | 'too_short'
  | null;

const VOICE_RECORDING_PATTERNS = [
  /(^|[\/\\_\-\s.])(voice[\s_\-]?(note|memo|rec|record|recording|msg|message|clip)s?)([\/\\_\-\s.]|$)/i,
  /(^|[\/\\_\-\s.])(sound[\s_\-]?recorder|voicerecorder|voice_recorder)([\/\\_\-\s.]|$)/i,
  /(^|[\/\\_\-\s.])(dictation|memo|audio[\s_\-]?note)([\/\\_\-\s.]|$)/i,
  /(^|[\/\\])(recordings|voice\s*recordings|voice\s*memos|voicenotes|whatsapp\s*voice\s*notes|whatsapp\s*audio|telegram\s*audio)([\/\\]|$)/i,
  /^ptt-\d{6,}/i,
  /^vn[-_]\d+/i,
  /^rec[-_]?\d{6,}/i,
  /^aud-\d{8}-wa\d+/i,
];

const CALL_RECORDING_PATTERNS = [
  /(^|[\/\\_\-\s.])(call[\s_\-]?(rec|record|recording|log|audio)s?)([\/\\_\-\s.]|$)/i,
  /(^|[\/\\_\-\s.])(callrec|callrecorder|cube[\s_\-]?acr|acr[\s_\-]?rec|phone[\s_\-]?rec|tel[\s_\-]?rec)([\/\\_\-\s.]|$)/i,
  /(^|[\/\\_\-\s.])(incoming[\s_\-]?call|outgoing[\s_\-]?call)([\/\\_\-\s.]|$)/i,
  /(^|[\/\\])(call\s*recordings|callrecordings|call\s*records|miui[\/\\]sound_recorder[\/\\]call_rec)([\/\\]|$)/i,
];

const SYSTEM_AUDIO_PATTERNS = [
  /(^|[\/\\])(ringtones?|notifications?|alarms?|ui|system|system[\s_\-]?audio|media[\/\\]audio|android[\/\\]media)([\/\\]|$)/i,
  /(^|[\/\\_\-\s.])(ringtone|notification|alarm[\s_\-]?tone|message[\s_\-]?tone|alert[\s_\-]?tone|sfx|sound[\s_\-]?effect)([\/\\_\-\s.]|$)/i,
  /(^|[\/\\_\-\s.])(shutter|camera[\s_\-]?click|keypress|key[\s_\-]?press|dtmf|dial[\s_\-]?tone|busy[\s_\-]?tone|hangup)([\/\\_\-\s.]|$)/i,
  /(^|[\/\\_\-\s.])(boot[\s_\-]?sound|startup|shutdown|lock[\s_\-]?screen|unlock|charging[\s_\-]?sound|low[\s_\-]?battery|beep)([\/\\_\-\s.]|$)/i,
  /^ui[-_]/i,
];

export interface AudioFilterInput {
  fileName: string;
  relativePath?: string;
  mimeType?: string;
  title?: string;
  album?: string;
  duration?: number;
}

const NON_MP3_EXTENSION_PATTERN =
  /\.(m4a|mp4|aac|wav|wave|ogg|oga|opus|amr|awb|3gp|3gpp|flac|wma|webm|mid|midi|aiff|alac|mka|caf|mov|avi|mkv|txt|jpg|jpeg|png|webp|pdf|zip)$/i;

export function isMp3File(fileName: string, mimeType?: string): boolean {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith('.mp3')) {
    return true;
  }
  if (mimeType) {
    const mime = mimeType.toLowerCase();
    if (mime === 'audio/mpeg' || mime === 'audio/mp3' || mime === 'audio/x-mp3') {
      return !NON_MP3_EXTENSION_PATTERN.test(lower);
    }
  }
  return false;
}

export function classifyAudioExclusion(input: AudioFilterInput): ExclusionReason {
  if (!isMp3File(input.fileName, input.mimeType)) {
    return 'non_mp3';
  }

  const haystacks = [
    input.fileName,
    input.relativePath || '',
    input.title || '',
    input.album || '',
  ].filter(Boolean);

  for (const text of haystacks) {
    for (const pattern of CALL_RECORDING_PATTERNS) {
      if (pattern.test(text)) {
        return 'call_recording';
      }
    }
    for (const pattern of VOICE_RECORDING_PATTERNS) {
      if (pattern.test(text)) {
        return 'voice_recording';
      }
    }
    for (const pattern of SYSTEM_AUDIO_PATTERNS) {
      if (pattern.test(text)) {
        return 'system_audio';
      }
    }
  }

  // Filter out ultra-short system clicks/beeps when duration is already parsed
  if (typeof input.duration === 'number' && input.duration > 0 && input.duration < 10) {
    return 'too_short';
  }

  return null;
}

export function cleanFileTitle(fileName: string): { title: string; artist: string } {
  const base = fileName
    .replace(/\.mp3$/i, '')
    .replace(/_/g, ' ')
    .replace(/^\s*(?:track\s*)?\d{1,3}\s*[-._)]\s+(?=[a-z0-9\u0900-\u097F\u0A00-\u0A7F])/i, '')
    .trim();
  const parts = base.split(/\s+-\s+/);
  if (parts.length >= 2) {
    const artist = parts[0].trim();
    const title = parts.slice(1).join(' - ').trim();
    if (artist && title && !/^\d{1,3}$/.test(artist)) {
      return { title, artist };
    }
  }
  return {
    title: base || 'Untitled Track',
    artist: 'Local Library',
  };
}
