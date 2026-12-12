export type Difficulty = 'normal' | 'hard' | 'merciless';
export type NoteType = 'tap' | 'hold' | 'shift' | 'theurgy';
export type Judgment = 'PERFECT' | 'GREAT' | 'GOOD' | 'MISS';
export type HitSoundMode = 'soft' | 'crisp' | 'off';

export interface BeatNote {
  id: string;
  timeMs: number;
  lane: 0 | 1 | 2 | 3;
  type: NoteType;
  durationMs?: number;
}

export interface RuntimeNote extends BeatNote {
  hit?: boolean;
  missed?: boolean;
  holding?: boolean;
  holdCompleted?: boolean;
  holdReleased?: boolean;
  lastTickMs?: number;
}

export interface SongTrack {
  id: string;
  title: string;
  subtitle: string;
  artist: string;
  bpm: number;
  durationSec: number;
  previewStartSec?: number;
  chartVersion?: number;
  isCustom: boolean;
  accentColor: string;
  secondaryColor: string;
  synthPreset?: 'ambush' | 'moonlight' | 'tartarus';
  charts: Record<Difficulty, BeatNote[]>;
}

export type RankGrade = 'S+' | 'S' | 'A' | 'B' | 'C';

export interface PlayResult {
  song: SongTrack;
  difficulty: Difficulty;
  score: number;
  maxCombo: number;
  counts: Record<Judgment, number>;
  accuracy: number;
  rank: RankGrade;
  fullCombo: boolean;
  avgTimingOffsetMs: number;
  theurgiesTriggered: number;
  shiftsTriggered: number;
  /** Holds released after the halfway point: combo broken and points lost. */
  holdBreaks?: number;
  cleared: boolean;
  noFailUsed?: boolean;
}

export interface SongBestRecord {
  score: number;
  rank?: RankGrade;
  accuracy?: number;
  maxCombo?: number;
  fullCombo?: boolean;
}

export interface UserSettings {
  audioOffsetMs: number;
  noteSpeed: number;
  musicVolume: number;
  sfxVolume: number;
  hitSoundMode: HitSoundMode;
  showTouchHints: boolean;
  noFail: boolean;
  keybinds: [string, string, string, string];
}
