import { analyzeMonoPcm, type AnalyzeChartOptions, type AnalyzedAudioResult } from './beatDetector';

interface BeatAnalysisRequest {
  id: number;
  samples: Float32Array;
  sampleRate: number;
  durationSec: number;
  songId: string;
  options?: AnalyzeChartOptions;
}

interface BeatAnalysisResponse {
  id: number;
  ok: boolean;
  result?: AnalyzedAudioResult;
  error?: string;
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<BeatAnalysisRequest>) => void) | null;
  postMessage: (message: BeatAnalysisResponse) => void;
}

// Typed locally so this module does not need the WebWorker lib (which conflicts with DOM).
const scope = globalThis as unknown as WorkerScope;

scope.onmessage = (event) => {
  const { id, samples, sampleRate, durationSec, songId, options } = event.data;
  try {
    const result = analyzeMonoPcm(samples, sampleRate, durationSec, songId, options);
    scope.postMessage({ id, ok: true, result });
  } catch (error) {
    scope.postMessage({
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
