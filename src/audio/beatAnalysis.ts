import {
  analyzeAudioAndGenerateCharts,
  prepareMonoPcm,
  type AnalyzeChartOptions,
  type AnalyzedAudioResult,
} from './beatDetector';

interface PendingAnalysis {
  resolve: (result: AnalyzedAudioResult) => void;
  reject: (error: Error) => void;
  timer: number;
}

const ANALYSIS_TIMEOUT_MS = 90_000;

let worker: Worker | null = null;
let requestSeq = 0;
const pending = new Map<number, PendingAnalysis>();

function rejectAll(reason: string): void {
  for (const [id, request] of pending) {
    pending.delete(id);
    window.clearTimeout(request.timer);
    request.reject(new Error(reason));
  }
}

function disposeWorker(reason: string): void {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  rejectAll(reason);
}

function getWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null;
  if (worker) return worker;

  try {
    worker = new Worker(new URL('./beatWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }

  worker.onmessage = (event: MessageEvent) => {
    const message = event.data as {
      id: number;
      ok: boolean;
      result?: AnalyzedAudioResult;
      error?: string;
    };
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    window.clearTimeout(request.timer);
    if (message.ok && message.result) {
      request.resolve(message.result);
    } else {
      request.reject(new Error(message.error || 'Falha na análise em segundo plano.'));
    }
  };

  worker.onerror = () => {
    // A crashed worker must not leave imports hanging: reject and recreate next time.
    disposeWorker('A análise em segundo plano falhou.');
  };

  return worker;
}

/**
 * Runs the heavy beat detection off the UI thread. Falls back to the synchronous
 * implementation when workers are unavailable so importing never dead-ends.
 */
export async function analyzeAudioBufferAsync(
  buffer: AudioBuffer,
  songId: string,
  options?: AnalyzeChartOptions
): Promise<AnalyzedAudioResult> {
  const activeWorker = getWorker();
  if (!activeWorker) {
    return analyzeAudioAndGenerateCharts(buffer, songId, options);
  }

  let prepared: ReturnType<typeof prepareMonoPcm>;
  try {
    // Cheap downmix/decimation on the main thread; the expensive FFT/DP runs in the worker.
    prepared = prepareMonoPcm(buffer);
  } catch {
    return analyzeAudioAndGenerateCharts(buffer, songId, options);
  }

  const { samples, sampleRate } = prepared;
  const durationSec = buffer.duration;
  const id = ++requestSeq;

  try {
    return await new Promise<AnalyzedAudioResult>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        pending.delete(id);
        reject(new Error('Tempo esgotado na análise em segundo plano.'));
        // A stuck worker would block every future import; recycle it.
        disposeWorker('Análise expirada.');
      }, ANALYSIS_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      // Transferring avoids copying tens of MB of PCM to the worker.
      activeWorker.postMessage(
        { id, samples, sampleRate, durationSec, songId, options },
        [samples.buffer]
      );
    });
  } catch (error) {
    pending.delete(id);
    console.warn('[Dark Hour 4K] Análise em segundo plano indisponível, usando fallback.', error);
    // The original AudioBuffer is intact (only the copy was transferred).
    return analyzeAudioAndGenerateCharts(buffer, songId, options);
  }
}
