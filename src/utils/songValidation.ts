import type { BeatNote, Difficulty, NoteType, SongTrack } from '../types';

const NOTE_TYPES: NoteType[] = ['tap', 'hold', 'shift', 'theurgy'];
const DIFFICULTIES: Difficulty[] = ['normal', 'hard', 'merciless'];
const MAX_NOTES_PER_CHART = 20000;
const MAX_SONG_MS = 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

function sanitizeColor(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
}

function sanitizeText(value: unknown, maxLen: number, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : fallback;
}

/**
 * Validates and normalizes notes coming from .dh4k packages or JSON imports.
 * Invalid notes are dropped instead of crashing the game (bad lanes, NaN times, etc).
 */
export function sanitizeNotes(raw: unknown, idPrefix = 'note'): BeatNote[] {
  if (!Array.isArray(raw)) return [];

  const out: BeatNote[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < raw.length && out.length < MAX_NOTES_PER_CHART; i++) {
    const item = raw[i];
    if (!isRecord(item)) continue;

    const timeMs = Number(item.timeMs);
    const lane = Number(item.lane);
    if (!Number.isFinite(timeMs) || timeMs < 0 || timeMs > MAX_SONG_MS) continue;
    if (!Number.isInteger(lane) || lane < 0 || lane > 3) continue;

    const rawType = typeof item.type === 'string' ? item.type : 'tap';
    const type = (NOTE_TYPES as string[]).includes(rawType) ? (rawType as NoteType) : 'tap';

    let durationMs: number | undefined;
    if (type === 'hold') {
      durationMs = clampNumber(item.durationMs, 80, 60000, 500);
    }

    let id =
      typeof item.id === 'string' && item.id.trim()
        ? item.id.trim().slice(0, 100)
        : `${idPrefix}-${i}`;
    while (seenIds.has(id)) id = `${id}_${i}`;
    seenIds.add(id);

    out.push({
      id,
      timeMs: Math.round(timeMs),
      lane: lane as 0 | 1 | 2 | 3,
      type,
      durationMs,
    });
  }

  return out.sort((a, b) => a.timeMs - b.timeMs);
}

/**
 * Ensures all three difficulties exist. Missing difficulties fall back to the first
 * available chart; explicit empty arrays are preserved (an empty map is still valid).
 */
export function sanitizeCharts(raw: unknown): Record<Difficulty, BeatNote[]> {
  const charts = isRecord(raw) ? raw : {};
  const hasAnyChart = DIFFICULTIES.some((diff) => Array.isArray(charts[diff]));
  if (!hasAnyChart) throw new Error('Beatmaps ausentes ou inválidos.');

  const parsed = {} as Record<Difficulty, BeatNote[]>;
  for (const diff of DIFFICULTIES) {
    if (Array.isArray(charts[diff])) {
      parsed[diff] = sanitizeNotes(charts[diff], diff);
    }
  }

  if (DIFFICULTIES.every((diff) => parsed[diff]?.length === 0)) {
    throw new Error('Beatmap vazio ou inválido.');
  }

  const fallback =
    parsed.normal ?? parsed.hard ?? parsed.merciless ?? ([] as BeatNote[]);
  for (const diff of DIFFICULTIES) {
    if (!parsed[diff]) parsed[diff] = fallback.map((note) => ({ ...note }));
  }
  return parsed;
}

/** Validates a SongTrack metadata payload before it enters the app state. */
export function sanitizeSongTrack(raw: unknown): SongTrack {
  if (!isRecord(raw)) throw new Error('Metadados da música inválidos.');

  const id =
    typeof raw.id === 'string' && /^[A-Za-z0-9._:-]{1,80}$/.test(raw.id) ? raw.id : null;
  if (!id) throw new Error('Identificador de música inválido.');

  const durationSec = clampNumber(raw.durationSec, 1, 3600, 60);
  const previewStartSec = clampNumber(raw.previewStartSec, 0, durationSec, 0);
  const chartVersion = Number.isFinite(Number(raw.chartVersion))
    ? Math.max(0, Math.floor(Number(raw.chartVersion)))
    : undefined;
  const synthPreset =
    raw.synthPreset === 'ambush' || raw.synthPreset === 'moonlight' || raw.synthPreset === 'tartarus'
      ? raw.synthPreset
      : undefined;

  return {
    id,
    title: sanitizeText(raw.title, 80, 'MÚSICA SEM TÍTULO'),
    subtitle: sanitizeText(raw.subtitle, 120, 'CUSTOM TRACK'),
    artist: sanitizeText(raw.artist, 120, 'Desconhecido'),
    bpm: Math.round(clampNumber(raw.bpm, 30, 300, 120) * 10) / 10,
    durationSec: Math.round(durationSec * 10) / 10,
    previewStartSec,
    chartVersion,
    isCustom: raw.isCustom === true,
    accentColor: sanitizeColor(raw.accentColor, '#00e5ff'),
    secondaryColor: sanitizeColor(raw.secondaryColor, '#84ff9f'),
    synthPreset,
    charts: sanitizeCharts(raw.charts),
  };
}
