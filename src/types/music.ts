export type TrackSource = 'local' | 'online';

export type RepeatMode = 'off' | 'all' | 'one';

export type QueueFilter = 'all' | 'local' | 'online' | 'favorite';

export type AutoLanguage =
  | 'english'
  | 'hindi'
  | 'punjabi'
  | 'haryanvi'
  | 'hindi-bhakti'
  | 'punjabi-bhakti';

export interface Track {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number; // seconds, 0 if unknown until loaded
  source: TrackSource;
  streamUrl: string;
  artworkUrl?: string;
  fileName?: string;
  relativePath?: string;
  fileSize?: number;
  streamKind?: 'Local MP3' | 'Full Stream';
  lyrics?: string;
  year?: string;
  addedAt: number;
}

export interface OnlineSearchResult {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  year?: string;
  artworkUrl?: string;
  streamUrl: string;
  streamKind: 'Full Stream';
  provider: 'saavn' | 'audius';
}

export interface FilterSummary {
  loadedCount: number;
  filteredCount: number;
  reasons: {
    nonMp3: number;
    voiceRecording: number;
    callRecording: number;
    systemAudio: number;
    tooShort: number;
  };
}
