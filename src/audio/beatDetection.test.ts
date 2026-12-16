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

/**
 * Slow ballad (78 BPM) built from soft fingerpicked tones only: no drum transients, exactly the
 * case where a pure waveform-attack gate throws the riff away.
 */
function makeSoftBallad(): MonoPcm {
  const sec = 24;
  const total = Math.floor(SR * sec);
  const samples = new Float32Array(total);
  const beat = 60 / 78;
  const eighth = beat / 2;
  const chord = [220, 277.18, 329.63, 440, 329.63, 277.18];

  const pluck = (startSec: number, freq: number, amp: number) => {
    const start = Math.floor(startSec * SR);
    const len = Math.floor(0.55 * SR);
    for (let i = 0; i < len && start + i < total; i++) {
      const t = i / SR;
      const attack = Math.min(1, t / 0.03);
      const env = attack * Math.exp(-t * 4.2);
      const body =
        Math.sin(2 * Math.PI * freq * t) * 0.72 + Math.sin(2 * Math.PI * freq * 2 * t) * 0.18;
      samples[start + i] += body * env * amp;
    }
  };

  const steps = Math.floor(sec / eighth);
  for (let step = 0; step < steps; step++) {
    const t = step * eighth;
    const isBeat = step % 2 === 0;
    pluck(t, chord[step % chord.length], isBeat ? 0.3 : 0.15);
    if (isBeat) pluck(t, 55, 0.07);
  }

  let peak = 0.0001;
  for (let i = 0; i < total; i++) peak = Math.max(peak, Math.abs(samples[i]));
  const gain = 0.55 / peak;
  for (let i = 0; i < total; i++) samples[i] *= gain;

  return { samples, sampleRate: SR };
}

/** Where the arpeggio generator puts its plucks, as a fraction of the beat. */
const ARPEGGIO_OFFSETS = [0, 0.3, 0.5, 0.68];

/**
 * The Dream On intro shape: an accented thumb on every beat (which is what fixes the 78 BPM
 * pulse) plus softer rolled plucks inside the beat, two of them deliberately off the 16th grid.
 */
function makeBalladArpeggio(): MonoPcm {
  const sec = 24;
  const total = Math.floor(SR * sec);
  const samples = new Float32Array(total);
  const beat = 60 / 78;
  const chord = [146.83, 220, 293.66, 392];
  const amps = [0.3, 0.24, 0.26, 0.22];

  const pluck = (startSec: number, freq: number, amp: number) => {
    const start = Math.floor(startSec * SR);
    const len = Math.floor(0.4 * SR);
    for (let i = 0; i < len && start + i < total; i++) {
      const t = i / SR;
      const attack = Math.min(1, t / 0.03);
      const env = attack * Math.exp(-t * 5.5);
      const body =
        Math.sin(2 * Math.PI * freq * t) * 0.72 +
        Math.sin(2 * Math.PI * freq * 2 * t) * 0.2 +
        Math.sin(2 * Math.PI * freq * 3 * t) * 0.08;
      samples[start + i] += body * env * amp;
    }
  };

  const beats = Math.floor(sec / beat);
  for (let b = 0; b < beats; b++) {
    for (let k = 0; k < ARPEGGIO_OFFSETS.length; k++) {
      const start = (b + ARPEGGIO_OFFSETS[k]) * beat;
      pluck(start, chord[k], amps[k]);
      if (k === 0) pluck(start, 73.42, 0.1);
    }
  }

  let peak = 0.0001;
  for (let i = 0; i < total; i++) peak = Math.max(peak, Math.abs(samples[i]));
  const gain = 0.55 / peak;
  for (let i = 0; i < total; i++) samples[i] *= gain;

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

  it('charts the soft fingerpicked riff of a slow ballad instead of only its transients', () => {
    const { samples, sampleRate } = makeSoftBallad();
    const result = analyzeMonoPcm(samples, sampleRate, 24, 'soft-ballad');
    const notes = result.charts.hard;
    const eighth = 60 / 78 / 2;

    // Every 8th of the riff after the 2s warm-up should have a note close by.
    const covered = [];
    for (let t = 2000; t < 22000; t += eighth * 1000) {
      covered.push(notes.some((n) => Math.abs(n.timeMs - t) <= 90));
    }
    const coverage = covered.filter(Boolean).length / covered.length;
    const gaps = notes
      .slice(1)
      .map((note, i) => note.timeMs - notes[i].timeMs)
      .sort((a, b) => a - b);
    const medianGap = gaps[Math.floor(gaps.length / 2)];

    // The riff is an 8th-note figure: a chart that only keeps quarters would double this gap.
    expect(medianGap).toBeLessThan(520);
    expect(coverage).toBeGreaterThan(0.75);
  });

  it('charts the off-grid plucks inside the beat of a ballad arpeggio', () => {
    const { samples, sampleRate } = makeBalladArpeggio();
    const result = analyzeMonoPcm(samples, sampleRate, 24, 'ballad-arpeggio');
    const beat = 60 / 78;
    const plucks: number[] = [];
    for (let b = 0; b * beat * 1000 < 16000; b++) {
      for (const o of ARPEGGIO_OFFSETS) {
        const t = (b + o) * beat * 1000;
        if (t >= 2000 && t < 16000) plucks.push(t);
      }
    }

    const coverageOf = (notes: { timeMs: number }[]) =>
      plucks.filter((t) => notes.some((n) => Math.abs(n.timeMs - t) <= 70)).length / plucks.length;
    const hard = result.charts.hard;
    const gaps = hard
      .slice(1)
      .map((note, i) => note.timeMs - hard[i].timeMs)
      .sort((a, b) => a - b);
    const medianGap = gaps[Math.floor(gaps.length / 2)];

    // The figure is a 16th-note arpeggio: keeping only 8ths doubles the gap and leaves the plucks
    // at 0.30 / 0.68 of the beat with nothing to tap.
    expect(medianGap).toBeLessThan(300);
    expect(coverageOf(hard)).toBeGreaterThan(0.6);
    // Every difficulty has to follow the figure — else "joguei em todos e deu o mesmo".
    // NORMAL deliberately taps only the 2 strongest attacks of each beat (~half of the arpeggio).
    expect(coverageOf(result.charts.normal)).toBeGreaterThan(0.35);
    expect(coverageOf(result.charts.merciless)).toBeGreaterThan(0.6);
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
