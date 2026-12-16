import { describe, expect, it, vi } from 'vitest';
import {
  analyzeAudioAndGenerateCharts,
  analyzeMonoPcm,
  prepareMonoPcm,
  type MonoPcm,
} from './beatDetector';
import { analyzeAudioBufferAsync } from './beatAnalysis';

const SR = 22050;
const DURATION_SEC = 20;
const BPM = 120;
const BEAT_SEC = 60 / BPM;

let cachedPcm: MonoPcm | null = null;

/** Deterministic 4/4 drum loop: kick on 1 & 3, snare on 2 & 4, hats on 8ths. */
function makeDrumLoop(): MonoPcm {
  if (cachedPcm) return cachedPcm;

  const total = Math.floor(SR * DURATION_SEC);
  const samples = new Float32Array(total);
  let seed = 123456789;
  const noise = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  const addHit = (startSec: number, lengthSec: number, render: (t: number) => number) => {
    const start = Math.floor(startSec * SR);
    const len = Math.floor(lengthSec * SR);
    for (let i = 0; i < len && start + i < total; i++) {
      samples[start + i] += render(i / SR);
    }
  };

  const beatCount = Math.floor(DURATION_SEC / BEAT_SEC);
  for (let beat = 0; beat < beatCount; beat++) {
    const t = beat * BEAT_SEC;
    if (beat % 4 === 0 || beat % 4 === 2) {
      let phase = 0;
      addHit(t, 0.18, (local) => {
        const freq = 45 + 110 * Math.exp(-local * 35);
        phase += (2 * Math.PI * freq) / SR;
        return Math.sin(phase) * Math.exp(-local * 22) * 0.9;
      });
    } else {
      addHit(t, 0.14, (local) => {
        const body = Math.sin(2 * Math.PI * 190 * local) * 0.3;
        return (noise() * 0.85 + body) * Math.exp(-local * 30) * 0.7;
      });
    }

    for (const offset of [0, BEAT_SEC / 2]) {
      addHit(t + offset, 0.035, (local) =>
        noise() * Math.exp(-local * 120) * 0.18
      );
    }
  }

  let peak = 0.0001;
  for (let i = 0; i < total; i++) peak = Math.max(peak, Math.abs(samples[i]));
  const gain = 0.9 / peak;
  for (let i = 0; i < total; i++) samples[i] = Math.tanh(samples[i] * gain * 1.2);

  cachedPcm = { samples, sampleRate: SR };
  return cachedPcm;
}

/** Same groove with a quiet first 16s and a loud 24s section to exercise density shaping. */
function makeDynamicLoop(): MonoPcm {
  const quietSec = 16;
  const total = Math.floor(SR * (quietSec + 24));
  const base = makeDrumLoop().samples;
  const samples = new Float32Array(total);
  const quietLen = Math.floor(SR * quietSec);
  for (let i = 0; i < total; i++) {
    const value = base[i % base.length];
    samples[i] = i < quietLen ? value * 0.22 : value;
  }
  return { samples, sampleRate: SR };
}

function fakeAudioBuffer(channels: Float32Array[], sampleRate: number, duration: number): AudioBuffer {
  return {
    sampleRate,
    numberOfChannels: channels.length,
    duration,
    length: channels[0]?.length ?? 0,
    getChannelData: (index: number) => channels[index] ?? channels[0],
  } as unknown as AudioBuffer;
}

describe('prepareMonoPcm', () => {
  it('downmixes stereo and anti-alias decimates to ~22 kHz', () => {
    const left = new Float32Array([1, 0.5, -1, 0, 0.25, 0.25]);
    const right = new Float32Array([0, 0.5, 1, 0, 0.75, 0.25]);

    const { samples, sampleRate } = prepareMonoPcm(fakeAudioBuffer([left, right], 44100, 1));

    expect(sampleRate).toBe(22050);
    expect(samples).toHaveLength(3);
    expect(samples[0]).toBeCloseTo((0.5 + 0.5) * 0.5);
    expect(samples[2]).toBeCloseTo((0.5 + 0.25) * 0.5);
  });

  it('keeps mono 22 kHz data as-is', () => {
    const mono = new Float32Array([0.1, -0.2, 0.3]);
    const { samples, sampleRate } = prepareMonoPcm(fakeAudioBuffer([mono], 22050, 1));

    expect(sampleRate).toBe(22050);
    expect(Array.from(samples)).toEqual(Array.from(mono));
  });
});

describe('beat detection', () => {
  it('detects a 120 BPM drum loop and builds all three charts', () => {
    const { samples, sampleRate } = makeDrumLoop();
    const result = analyzeMonoPcm(samples, sampleRate, DURATION_SEC, 'test-track');

    expect(result.bpm).toBeGreaterThan(118.5);
    expect(result.bpm).toBeLessThan(121.5);
    expect(result.previewStartSec).toBeGreaterThanOrEqual(0);

    for (const difficulty of ['normal', 'hard', 'merciless'] as const) {
      const notes = result.charts[difficulty];
      expect(notes.length).toBeGreaterThan(0);
      expect(notes.length).toBeLessThanOrEqual(2000);
      for (let i = 0; i < notes.length; i++) {
        const note = notes[i];
        expect(note.lane).toBeGreaterThanOrEqual(0);
        expect(note.lane).toBeLessThanOrEqual(3);
        expect(Number.isFinite(note.timeMs)).toBe(true);
        if (i > 0) expect(note.timeMs).toBeGreaterThanOrEqual(notes[i - 1].timeMs);
        if (note.type === 'hold') expect(note.durationMs).toBeGreaterThan(0);
      }
    }
  });

  it('shapes density with the song energy instead of charting flat from intro to chorus', () => {
    const { samples, sampleRate } = makeDynamicLoop();
    const result = analyzeMonoPcm(samples, sampleRate, 40, 'dynamic-track');
    const notes = result.charts.hard;

    const quiet = notes.filter((note) => note.timeMs < 16000 - 600);
    const loud = notes.filter((note) => note.timeMs >= 16000 + 600);
    const quietPerSec = quiet.length / 15.4;
    const loudPerSec = loud.length / 23.4;

    expect(quietPerSec).toBeGreaterThan(0);
    // v19 density shaping: the loud half must chart at least ~35% more notes per second
    // than the quiet intro (v18 produced almost the same density in both).
    expect(loudPerSec).toBeGreaterThan(quietPerSec * 1.35);
  });

  it('produces the same BPM through the synchronous AudioBuffer entry point', () => {
    const { samples, sampleRate } = makeDrumLoop();
    const result = analyzeAudioAndGenerateCharts(
      fakeAudioBuffer([samples], sampleRate, DURATION_SEC),
      'test-track'
    );

    expect(result.bpm).toBeGreaterThan(118.5);
    expect(result.bpm).toBeLessThan(121.5);
  });

  it('falls back to the synchronous analyzer when workers are unavailable', async () => {
    vi.stubGlobal('Worker', undefined);
    try {
      const { samples, sampleRate } = makeDrumLoop();
      const result = await analyzeAudioBufferAsync(
        fakeAudioBuffer([samples], sampleRate, DURATION_SEC),
        'test-track'
      );

      expect(result.bpm).toBeGreaterThan(118.5);
      expect(result.bpm).toBeLessThan(121.5);
      expect(result.charts.normal.length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
