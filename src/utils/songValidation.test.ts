import { describe, expect, it } from 'vitest';
import { sanitizeCharts, sanitizeNotes, sanitizeSongTrack } from './songValidation';

const note = (overrides: Record<string, unknown>) => ({
  id: 'note',
  timeMs: 1000,
  lane: 0,
  type: 'tap',
  ...overrides,
});

describe('sanitizeNotes', () => {
  it('drops invalid notes, normalizes and sorts the rest', () => {
    const notes = sanitizeNotes([
      note({ id: 'late', timeMs: 2000, lane: 1 }),
      note({ id: 'nan', timeMs: 'abc' }),
      note({ id: 'bad-lane', lane: 4 }),
      note({ id: 'negative', timeMs: -1 }),
      note({ id: 'hold', timeMs: 500, lane: 2, type: 'hold', durationMs: 1200 }),
      note({ id: 'bad-type', timeMs: 1500, lane: 3, type: 'nope' }),
      'not a note',
    ]);

    expect(notes.map((n) => n.id)).toEqual(['hold', 'bad-type', 'late']);
    expect(notes[0]).toMatchObject({ timeMs: 500, lane: 2, type: 'hold', durationMs: 1200 });
    expect(notes[1].type).toBe('tap');
    expect(notes[1].durationMs).toBeUndefined();
  });

  it('clamps hold duration and rounds fractional times', () => {
    const [shortHold] = sanitizeNotes([note({ type: 'hold', durationMs: 1, timeMs: 999.6 })]);
    const [longHold] = sanitizeNotes([note({ type: 'hold', durationMs: 99_999 })]);

    expect(shortHold.timeMs).toBe(1000);
    expect(shortHold.durationMs).toBe(80);
    expect(longHold.durationMs).toBe(60000);
  });

  it('uses a fallback duration for holds without a valid duration', () => {
    const [hold] = sanitizeNotes([note({ type: 'hold', durationMs: 'x' })]);
    expect(hold.durationMs).toBe(500);
  });

  it('deduplicates repeated ids and fills missing ids', () => {
    const notes = sanitizeNotes([
      note({ id: 'dup', timeMs: 100 }),
      note({ id: 'dup', timeMs: 200 }),
      { timeMs: 300, lane: 1 },
    ]);

    expect(new Set(notes.map((n) => n.id)).size).toBe(3);
    expect(notes[2].id).toContain('note-2');
  });

  it('returns an empty array for non-array input', () => {
    expect(sanitizeNotes(null)).toEqual([]);
    expect(sanitizeNotes({})).toEqual([]);
  });
});

describe('sanitizeCharts', () => {
  it('falls back missing difficulties to the first available chart', () => {
    const charts = sanitizeCharts({ hard: [note({ id: 'h', lane: 1 })] });

    expect(charts.normal).toHaveLength(1);
    expect(charts.merciless).toHaveLength(1);
    expect(charts.normal[0]).toEqual(charts.hard[0]);
    expect(charts.normal[0]).not.toBe(charts.hard[0]);
  });

  it('preserves an explicit empty difficulty', () => {
    const charts = sanitizeCharts({
      normal: [note({ id: 'n' })],
      hard: [],
      merciless: [note({ id: 'm', lane: 3 })],
    });

    expect(charts.hard).toEqual([]);
    expect(charts.merciless).toHaveLength(1);
  });

  it('throws when no chart array exists', () => {
    expect(() => sanitizeCharts({})).toThrow(/ausentes/i);
    expect(() => sanitizeCharts(null)).toThrow(/ausentes/i);
  });

  it('throws when every difficulty is empty or unusable', () => {
    expect(() => sanitizeCharts({ normal: [], hard: [], merciless: [] })).toThrow(/vazio/i);
    expect(() =>
      sanitizeCharts({ normal: [note({ lane: 9 })], hard: [], merciless: [] })
    ).toThrow(/vazio/i);
  });
});

describe('sanitizeSongTrack', () => {
  it('fills safe defaults for a minimal valid track', () => {
    const track = sanitizeSongTrack({
      id: 'custom-123',
      charts: { normal: [note({})] },
    });

    expect(track).toMatchObject({
      id: 'custom-123',
      title: 'MÚSICA SEM TÍTULO',
      artist: 'Desconhecido',
      bpm: 120,
      durationSec: 60,
      previewStartSec: 0,
      isCustom: false,
      accentColor: '#00e5ff',
      secondaryColor: '#84ff9f',
    });
  });

  it('rejects path-like or malformed ids', () => {
    expect(() => sanitizeSongTrack({ id: '../evil', charts: { normal: [note({})] } })).toThrow(
      /Identificador/i
    );
    expect(() => sanitizeSongTrack({ id: '', charts: { normal: [note({})] } })).toThrow(
      /Identificador/i
    );
  });

  it('clamps numeric metadata and validates colors', () => {
    const track = sanitizeSongTrack({
      id: 'custom-1',
      bpm: 999,
      durationSec: 5,
      previewStartSec: 99,
      accentColor: 'red',
      synthPreset: 'unknown',
      charts: { normal: [note({})] },
    });

    expect(track.bpm).toBe(300);
    expect(track.durationSec).toBe(5);
    expect(track.previewStartSec).toBe(5);
    expect(track.accentColor).toBe('#00e5ff');
    expect(track.synthPreset).toBeUndefined();
  });

  it('keeps known presets and custom flags', () => {
    const track = sanitizeSongTrack({
      id: 'builtin-ambush',
      isCustom: true,
      synthPreset: 'ambush',
      charts: { normal: [note({})] },
    });

    expect(track.isCustom).toBe(true);
    expect(track.synthPreset).toBe('ambush');
  });
});
