import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnalyzedAudioResult } from './beatDetector';

const SR = 22050;

const expected: AnalyzedAudioResult = {
  bpm: 128,
  previewStartSec: 4,
  charts: { normal: [], hard: [], merciless: [] },
};

function fakeAudioBuffer(seconds = 2): AudioBuffer {
  const length = Math.floor(SR * seconds);
  const channel = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    channel[i] = Math.sin((2 * Math.PI * 440 * i) / SR) * 0.2;
  }
  return {
    sampleRate: SR,
    numberOfChannels: 1,
    duration: seconds,
    length,
    getChannelData: () => channel,
  } as unknown as AudioBuffer;
}

class FakeWorker {
  static instances: FakeWorker[] = [];

  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  terminated = false;
  posted: Array<{ message: Record<string, unknown>; transfer?: Transferable[] }> = [];

  constructor() {
    FakeWorker.instances.push(this);
  }

  postMessage(message: Record<string, unknown>, transfer?: Transferable[]) {
    this.posted.push({ message, transfer });
  }

  terminate() {
    this.terminated = true;
  }

  emit(data: Record<string, unknown>) {
    this.onmessage?.({ data } as MessageEvent);
  }
}

async function importAnalysis() {
  const module = await import('./beatAnalysis');
  return module.analyzeAudioBufferAsync;
}

describe('analyzeAudioBufferAsync', () => {
  beforeEach(() => {
    vi.resetModules();
    FakeWorker.instances = [];
    // beatAnalysis passes timeouts through `window`, which does not exist in node.
    vi.stubGlobal('window', globalThis);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('transfers the downmixed PCM to the worker and resolves its result', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const analyzeAudioBufferAsync = await importAnalysis();

    const promise = analyzeAudioBufferAsync(fakeAudioBuffer(), 'custom-1');
    const worker = FakeWorker.instances[0];
    const { message, transfer } = worker.posted[0];

    expect(message.songId).toBe('custom-1');
    expect(message.sampleRate).toBe(SR);
    expect(message.samples).toBeInstanceOf(Float32Array);
    expect(transfer?.[0]).toBe((message.samples as Float32Array).buffer);

    worker.emit({ id: message.id, ok: true, result: expected });

    await expect(promise).resolves.toBe(expected);
  });

  it('falls back to the synchronous analyzer when the worker reports an error', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const analyzeAudioBufferAsync = await importAnalysis();

    const promise = analyzeAudioBufferAsync(fakeAudioBuffer(), 'custom-2');
    const worker = FakeWorker.instances[0];
    worker.emit({ id: worker.posted[0].message.id, ok: false, error: 'boom' });

    const result = await promise;

    expect(Number.isFinite(result.bpm)).toBe(true);
    expect(result.charts.normal.length).toBeGreaterThanOrEqual(0);
  });

  it('times out, recycles the worker and still falls back', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('Worker', FakeWorker);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const analyzeAudioBufferAsync = await importAnalysis();

    const promise = analyzeAudioBufferAsync(fakeAudioBuffer(), 'custom-3');
    const worker = FakeWorker.instances[0];

    await vi.advanceTimersByTimeAsync(90_000);
    const result = await promise;

    expect(worker.terminated).toBe(true);
    expect(Number.isFinite(result.bpm)).toBe(true);
  });

  it('falls back when worker construction is unavailable', async () => {
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          throw new Error('workers bloqueados');
        }
      }
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const analyzeAudioBufferAsync = await importAnalysis();

    const result = await analyzeAudioBufferAsync(fakeAudioBuffer(), 'custom-4');

    expect(Number.isFinite(result.bpm)).toBe(true);
  });
});
