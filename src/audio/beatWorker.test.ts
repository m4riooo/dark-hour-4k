import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnalyzedAudioResult } from './beatDetector';

const analyzeMonoPcm = vi.fn();

vi.mock('./beatDetector', () => ({
  analyzeMonoPcm: (...args: unknown[]) => analyzeMonoPcm(...args),
}));

const result: AnalyzedAudioResult = {
  bpm: 120,
  previewStartSec: 0,
  charts: { normal: [], hard: [], merciless: [] },
};

const request = {
  id: 7,
  samples: new Float32Array([0, 0.5, -0.5]),
  sampleRate: 22050,
  durationSec: 2,
  songId: 'custom-test',
};

describe('beatWorker message contract', () => {
  const postMessage = vi.fn();

  beforeEach(async () => {
    vi.resetModules();
    postMessage.mockReset();
    analyzeMonoPcm.mockReset();
    vi.stubGlobal('postMessage', postMessage);
    vi.stubGlobal('onmessage', null);
    await import('./beatWorker');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const dispatch = (data: typeof request & { options?: { forcedBpm?: number } }) => {
    const handler = (globalThis as unknown as { onmessage: (event: MessageEvent) => void })
      .onmessage;
    handler({ data } as MessageEvent);
  };

  it('returns the analysis result with the request id', () => {
    analyzeMonoPcm.mockReturnValue(result);

    dispatch(request);

    expect(analyzeMonoPcm).toHaveBeenCalledWith(
      request.samples,
      request.sampleRate,
      request.durationSec,
      request.songId,
      undefined
    );
    expect(postMessage).toHaveBeenCalledWith({ id: 7, ok: true, result });
  });

  it('forwards options and reports errors without crashing the worker', () => {
    analyzeMonoPcm.mockImplementation(() => {
      throw new Error('buffer inválido');
    });

    dispatch({ ...request, options: { forcedBpm: 128 } });

    expect(analyzeMonoPcm).toHaveBeenCalledWith(
      request.samples,
      request.sampleRate,
      request.durationSec,
      request.songId,
      { forcedBpm: 128 }
    );
    expect(postMessage).toHaveBeenCalledWith({ id: 7, ok: false, error: 'buffer inválido' });
  });

  it('stringifies non-Error throws', () => {
    analyzeMonoPcm.mockImplementation(() => {
      throw 'falha estranha';
    });

    dispatch(request);

    expect(postMessage).toHaveBeenCalledWith({ id: 7, ok: false, error: 'falha estranha' });
  });
});
