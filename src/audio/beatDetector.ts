import type { BeatNote, Difficulty } from '../types.ts';

export const CURRENT_CHART_VERSION = 9;

export interface AnalyzedAudioResult {
  bpm: number;
  previewStartSec: number;
  charts: Record<Difficulty, BeatNote[]>;
}

const FFT_SIZE = 512;
const HALF_FFT = FFT_SIZE >> 1;
const HANN_WIN = new Float32Array(FFT_SIZE);
const BIT_REV = new Uint16Array(FFT_SIZE);
const COS_TAB = new Float32Array(HALF_FFT);
const SIN_TAB = new Float32Array(HALF_FFT);

(function initFftTables() {
  for (let i = 0; i < FFT_SIZE; i++) {
    HANN_WIN[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
    let rev = 0;
    let x = i;
    for (let b = 0; b < 9; b++) {
      rev = (rev << 1) | (x & 1);
      x >>= 1;
    }
    BIT_REV[i] = rev;
  }
  for (let k = 0; k < HALF_FFT; k++) {
    const ang = (-2 * Math.PI * k) / FFT_SIZE;
    COS_TAB[k] = Math.cos(ang);
    SIN_TAB[k] = Math.sin(ang);
  }
})();

function fft512InPlace(re: Float32Array, im: Float32Array): void {
  for (let len = 2; len <= FFT_SIZE; len <<= 1) {
    const half = len >> 1;
    const step = FFT_SIZE / len;
    for (let i = 0; i < FFT_SIZE; i += len) {
      let twIdx = 0;
      for (let j = 0; j < half; j++) {
        const uIdx = i + j;
        const vIdx = uIdx + half;
        const wr = COS_TAB[twIdx];
        const wi = SIN_TAB[twIdx];
        twIdx += step;

        const tr = wr * re[vIdx] - wi * im[vIdx];
        const ti = wr * im[vIdx] + wi * re[vIdx];

        re[vIdx] = re[uIdx] - tr;
        im[vIdx] = im[uIdx] - ti;
        re[uIdx] += tr;
        im[uIdx] += ti;
      }
    }
  }
}

const BAND_EDGES: [number, number][] = [
  [1, 2],     // 0: 43-86 Hz (Sub Kick)
  [2, 3],     // 1: 86-129 Hz (Kick Punch)
  [3, 4],     // 2: 129-172 Hz (Upper Kick / Bass)
  [4, 6],     // 3: 172-258 Hz (Bass / Snare Body)
  [6, 8],     // 4: 258-344 Hz (Low Melodic)
  [8, 10],    // 5: 344-430 Hz
  [10, 13],   // 6: 430-560 Hz
  [13, 16],   // 7: 560-689 Hz
  [16, 20],   // 8: 689-861 Hz
  [20, 24],   // 9: 861-1033 Hz
  [24, 29],   // 10: 1033-1249 Hz
  [29, 35],   // 11: 1249-1507 Hz
  [35, 42],   // 12: 1507-1809 Hz
  [42, 50],   // 13: 1809-2153 Hz
  [50, 59],   // 14: 2153-2541 Hz
  [59, 70],   // 15: 2541-3015 Hz
  [70, 82],   // 16: 3015-3531 Hz
  [82, 96],   // 17: 3531-4134 Hz
  [96, 112],  // 18: 4134-4823 Hz
  [112, 130], // 19: 4823-5599 Hz
  [130, 150], // 20: 5599-6460 Hz
  [150, 172], // 21: 6460-7407 Hz
  [172, 196], // 22: 7407-8441 Hz
  [196, 224], // 23: 8441-9647 Hz
];
const NUM_BANDS = BAND_EDGES.length;

type OnsetRole = 'kick' | 'snare' | 'melody';

interface GridSlot {
  timeMs: number;
  frameIdx: number;
  subIndex: number; // 0 = quarter, 2 = 8th, 1/3 = 16th, 4/5 = triplet
  isDownbeat: boolean;
  beatInBar: number;
  barIndex: number;
  role: OnsetRole;
  salience: number;
  prominence: number;
  drumSalience: number;
  melSalience: number;
  melodyPitch: number;
  rmsRatio: number;
  barEnergy: number;
}

/**
 * Auto-Beatmap v9 ("4/4 Meter Contrast BPM + Dynamic Bar Budgeting + Phrase Wave Choreography"):
 * 1. Uses 512-pt SuperFlux across 24 perceptual bands + 4/4 grid contrast over [x1, x0.5, x2, x4/3, x3/4]
 *    so 3/4 poly-harmonics (e.g. 96.5 vs 129 BPM, 84 vs 112 BPM) never steal true tempo.
 * 2. Skips non-beat SFX/bird intros cleanly and cuts trailing outro fadeouts.
 * 3. Uses dynamic Top-K per-bar onset budgeting + prevents orphaned 3/16 stumbles so brickwalled MP3s
 *    breathe in verses and explode musically in choruses without endless 16th-note walls.
 * 4. Replaces noisy single-frame FFT centroid lane picking with readable 4-bar Phrase Wave / Staircase /
 *    Drum-Pocket choreography + 2-bar Motif Echo & Turnaround mirroring.
 */
export function analyzeAudioAndGenerateCharts(
  buffer: AudioBuffer,
  songId: string
): AnalyzedAudioResult {
  const origSr = buffer.sampleRate;
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  // 1. Anti-aliased 2x decimation to ~22050 Hz mono
  const decim = origSr >= 38000 ? 2 : 1;
  const sr = origSr / decim;
  const monoLen = Math.floor(ch0.length / decim);
  const mono = new Float32Array(monoLen);

  if (decim === 2) {
    for (let i = 0; i < monoLen; i++) {
      const idx = i * 2;
      const s0 = (ch0[idx] + ch1[idx]) * 0.5;
      const s1 = idx + 1 < ch0.length ? (ch0[idx + 1] + ch1[idx + 1]) * 0.5 : s0;
      mono[i] = (s0 + s1) * 0.5;
    }
  } else {
    for (let i = 0; i < monoLen; i++) {
      mono[i] = (ch0[i] + ch1[i]) * 0.5;
    }
  }

  // 2. 512-pt STFT & Multi-Role Onset Decomposition
  const hop = 128;
  const frameRate = sr / hop; // ~172.27 Hz
  const numFrames = Math.max(1, Math.floor((monoLen - FFT_SIZE) / hop));
  const windowCenterOffsetMs = ((FFT_SIZE * 0.58) / sr) * 1000;

  const rawFlux = new Float32Array(numFrames);
  const kickFluxArr = new Float32Array(numFrames);
  const snareFluxArr = new Float32Array(numFrames);
  const melFluxArr = new Float32Array(numFrames);
  const melPitchArr = new Float32Array(numFrames);
  const frameRms = new Float32Array(numFrames);
  const harmonicSustain = new Float32Array(numFrames);

  const re = new Float32Array(FFT_SIZE);
  const im = new Float32Array(FFT_SIZE);
  const curBands = new Float32Array(NUM_BANDS);
  const hist0 = new Float32Array(NUM_BANDS);
  const hist1 = new Float32Array(NUM_BANDS);
  const hist2 = new Float32Array(NUM_BANDS);

  for (let f = 0; f < numFrames; f++) {
    const offset = f * hop;
    let sumSq = 0;
    for (let i = 0; i < FFT_SIZE; i++) {
      const sample = mono[offset + i];
      sumSq += sample * sample;
      re[BIT_REV[i]] = sample * HANN_WIN[i];
      im[BIT_REV[i]] = 0;
    }
    frameRms[f] = Math.sqrt(sumSq / FFT_SIZE);
    fft512InPlace(re, im);

    let midHarmonic = 0;
    for (let b = 0; b < NUM_BANDS; b++) {
      const [kStart, kEnd] = BAND_EDGES[b];
      let magSum = 0;
      for (let k = kStart; k < kEnd; k++) {
        magSum += Math.hypot(re[k], im[k]);
      }
      curBands[b] = Math.log1p(24 * (magSum / (kEnd - kStart)));
      if (b >= 4 && b <= 15) midHarmonic += curBands[b];
    }
    harmonicSustain[f] = midHarmonic / 12;

    if (f >= 3) {
      let kFlux = 0;
      let mFlux = 0;
      let sibilantFlux = 0;
      let melWeightedBand = 0;
      let melWeightSum = 0.0001;
      let broadbandActive = 0;
      let snareRawSum = 0;

      for (let b = 0; b < NUM_BANDS; b++) {
        if (b <= 2) {
          const diff = curBands[b] - Math.max(hist1[b], hist2[b]);
          if (diff > 0) kFlux += diff;
        } else if (b <= 16) {
          const ref = Math.max(hist1[b - 1], hist1[b], hist1[Math.min(NUM_BANDS - 1, b + 1)]);
          const diff = curBands[b] - ref;
          if (diff > 0) {
            mFlux += diff;
            melWeightedBand += ((b - 3) / 13) * diff;
            melWeightSum += diff;
            if (diff > 0.13) broadbandActive++;
            if (b >= 5) snareRawSum += diff;
          }
        } else {
          const diff = curBands[b] - Math.max(hist1[b - 1], hist1[b]);
          if (diff > 0) {
            sibilantFlux += diff;
            if (diff > 0.15) broadbandActive++;
          }
        }
      }

      const broadbandFactor = Math.min(1.4, Math.max(0, (broadbandActive - 4) / 5));
      const snFlux = snareRawSum * broadbandFactor;
      const coreSupport = kFlux * 2.1 + mFlux * 1.1;
      const gatedHigh = coreSupport > 0.5 ? sibilantFlux * 0.12 : 0;

      kickFluxArr[f] = kFlux;
      snareFluxArr[f] = snFlux;
      melFluxArr[f] = mFlux;
      melPitchArr[f] = melWeightedBand / melWeightSum;
      rawFlux[f] = kFlux * 2.0 + snFlux * 1.45 + mFlux * 1.0 + gatedHigh;
    }

    hist2.set(hist1);
    hist1.set(hist0);
    hist0.set(curBands);
  }

  // Smooth onset streams lightly (3-tap Hann)
  const flux = new Float32Array(numFrames);
  const drumEnv = new Float32Array(numFrames);
  const melEnv = new Float32Array(numFrames);
  for (let f = 1; f < numFrames - 1; f++) {
    flux[f] = rawFlux[f - 1] * 0.2 + rawFlux[f] * 0.6 + rawFlux[f + 1] * 0.2;
    const d0 = kickFluxArr[f - 1] * 2.1 + snareFluxArr[f - 1] * 1.6;
    const d1 = kickFluxArr[f] * 2.1 + snareFluxArr[f] * 1.6;
    const d2 = kickFluxArr[f + 1] * 2.1 + snareFluxArr[f + 1] * 1.6;
    drumEnv[f] = d0 * 0.25 + d1 * 0.5 + d2 * 0.25;
    melEnv[f] = melFluxArr[f - 1] * 0.25 + melFluxArr[f] * 0.5 + melFluxArr[f + 1] * 0.25;
  }

  // 3. Best Energetic Preview Start Point
  let bestPrevScore = -1;
  let bestPrevFrame = Math.floor(numFrames * 0.18);
  const win4s = Math.floor(frameRate * 4);
  const pSearchStart = Math.floor(numFrames * 0.1);
  const pSearchEnd = Math.max(pSearchStart + 1, Math.floor(numFrames * 0.55) - win4s);
  for (let f = pSearchStart; f < pSearchEnd; f += Math.max(1, Math.floor(frameRate * 0.5))) {
    let sc = 0;
    for (let k = 0; k < win4s && f + k < numFrames; k += 4) {
      sc += frameRms[f + k] * 2 + flux[f + k] * 0.25;
    }
    if (sc > bestPrevScore) {
      bestPrevScore = sc;
      bestPrevFrame = f;
    }
  }
  const previewStartSec = Math.max(0, Math.round((bestPrevFrame / frameRate) * 10) / 10);

  // Prefix sums for fast local mean & RMS stats
  const prefFlux = new Float64Array(numFrames + 1);
  const prefDrum = new Float64Array(numFrames + 1);
  const prefMel = new Float64Array(numFrames + 1);
  for (let f = 0; f < numFrames; f++) {
    prefFlux[f + 1] = prefFlux[f] + flux[f];
    prefDrum[f + 1] = prefDrum[f] + drumEnv[f];
    prefMel[f + 1] = prefMel[f] + melEnv[f];
  }

  const sortedFlux = Float32Array.from(flux).sort();
  const p90Flux = Math.max(0.01, sortedFlux[Math.floor(numFrames * 0.9)] || 0.1);
  const p96Flux = Math.max(p90Flux, sortedFlux[Math.floor(numFrames * 0.96)] || p90Flux);
  const sortedRms = Float32Array.from(frameRms).sort();
  const p90Rms = Math.max(0.005, sortedRms[Math.floor(numFrames * 0.9)] || 0.05);

  // 4. Precise Continuous Tempo Estimation (82–176 BPM -> 0.05 BPM refinement!)
  // Uses full-envelope autocorrelation on ~86 Hz drum+flux signal up to 3.0s lag (supports slow & mid-tempo grooves!)
  const ds = 2;
  const oLen = Math.floor(numFrames / ds);
  const oRate = frameRate / ds; // ~86.13 Hz
  const oSignal = new Float32Array(oLen);
  let maxSig = 0.0001;
  for (let i = 0; i < oLen; i++) {
    const f = i * ds;
    const v = drumEnv[f] * 1.4 + flux[f] * 0.5;
    oSignal[i] = v;
    if (v > maxSig) maxSig = v;
  }
  for (let i = 0; i < oLen; i++) oSignal[i] /= maxSig;

  const acStart = Math.min(oLen - 1, Math.floor(oRate * 2));
  const acEnd = Math.min(oLen, Math.floor(oRate * 110));

  const scoreBpmComb = (bpmCand: number): number => {
    const beatFrames = (60 / bpmCand) * oRate;
    const l1 = Math.round(beatFrames);
    const l2 = Math.round(beatFrames * 2);
    const l4 = Math.round(beatFrames * 4);
    const lHalf = Math.round(beatFrames * 0.5);
    if (l4 >= acEnd - acStart) return 0;

    let c1 = 0, c2 = 0, c4 = 0, cH = 0;
    const end = acEnd - l4;
    for (let i = acStart; i < end; i++) {
      const v = oSignal[i];
      if (v < 0.04) continue;
      c1 += v * oSignal[i + l1];
      c2 += v * oSignal[i + l2];
      c4 += v * oSignal[i + l4];
      cH += v * oSignal[i + lHalf];
    }

    const combNorm = Math.max(1, end - acStart);
    // Penalize off-1.5x polyrhythms gently via perceptual tempo preference centered around 120 BPM
    const prior = Math.exp(-0.5 * Math.pow((bpmCand - 122) / 44, 2));
    return ((c1 * 1.15 + c2 * 0.85 + c4 * 0.65 + cH * 0.35) / combNorm) * (0.76 + 0.24 * prior);
  };

  let coarseBestBpm = 124;
  let coarseBestScore = -1;
  for (let b = 82; b <= 176; b += 0.5) {
    const sc = scoreBpmComb(b);
    if (sc > coarseBestScore) {
      coarseBestScore = sc;
      coarseBestBpm = b;
    }
  }

  // Harmonic & 4/4 Meter Disambiguation: check x1, x0.5, x2, x4/3, x3/4 via real On-Beat vs Off-Beat contrast!
  // Eliminates 3/4 polyrhythm traps (e.g. locking 96.5 instead of 129 BPM, or 84 instead of 112 BPM)!
  const rawCands = [
    coarseBestBpm,
    coarseBestBpm * 0.5,
    coarseBestBpm * 2,
    (coarseBestBpm * 4) / 3,
    (coarseBestBpm * 3) / 4,
  ];
  const octaveCandidates: number[] = [];
  for (const c of rawCands) {
    if (c >= 82 && c <= 176 && !octaveCandidates.some((x) => Math.abs(x - c) < 1.5)) {
      octaveCandidates.push(c);
    }
  }
  if (octaveCandidates.length === 0) octaveCandidates.push(coarseBestBpm);

  const meterStartMs = Math.min(20000, buffer.duration * 250);
  const meterEndMs = Math.min(buffer.duration * 1000 - 2000, meterStartMs + 42000);
  const candMetrics: { cand: number; comb: number; linContrast: number }[] = [];
  for (const baseCand of octaveCandidates) {
    let bestSubBpm = baseCand;
    let bestSubContrast = -1e9;
    // Test ±0.4 BPM micro-steps over a 42s window so slight rounding drift cannot ruin grid contrast!
    for (let db = -0.4; db <= 0.41; db += 0.4) {
      const cand = baseCand + db;
      const bMs = 60000 / cand;
      for (let p = 0; p < 16; p++) {
        const phi = (p / 16) * bMs;
        let onSum = 0;
        let offSum = 0;
        let kickEven = 0;
        let kickOdd = 0;
        let cnt = 0;
        let beatIdx = 0;
        for (let t = meterStartMs + phi; t < meterEndMs; t += bMs) {
          const fOn = Math.round(((t - windowCenterOffsetMs) / 1000) * frameRate);
          const fHalf = Math.round(((t + bMs * 0.5 - windowCenterOffsetMs) / 1000) * frameRate);
          const fQ1 = Math.round(((t + bMs * 0.25 - windowCenterOffsetMs) / 1000) * frameRate);
          const fQ3 = Math.round(((t + bMs * 0.75 - windowCenterOffsetMs) / 1000) * frameRate);
          if (fOn < 3 || fQ3 >= numFrames - 3) break;

          const rOn = Math.max(
            Math.max(0, frameRms[fOn] - frameRms[fOn - 2]),
            Math.max(0, frameRms[fOn + 1] - frameRms[fOn - 1])
          );
          const rHalf = Math.max(
            Math.max(0, frameRms[fHalf] - frameRms[fHalf - 2]),
            Math.max(0, frameRms[fHalf + 1] - frameRms[fHalf - 1])
          );
          const r16 = Math.max(
            Math.max(0, frameRms[fQ1] - frameRms[fQ1 - 2]),
            Math.max(0, frameRms[fQ3] - frameRms[fQ3 - 2])
          );
          const pOn = rOn / p90Rms;
          const pOff = (rHalf / p90Rms) * 0.65 + (r16 / p90Rms) * 0.35;

          onSum += pOn;
          offSum += pOff;
          const kHit = Math.max(kickFluxArr[fOn - 1], kickFluxArr[fOn], kickFluxArr[fOn + 1]);
          if (beatIdx % 2 === 0) kickEven += kHit;
          else kickOdd += kHit;
          cnt++;
          beatIdx++;
        }
        if (cnt < 6) continue;
        const contrast = (onSum - offSum * 0.52) / cnt;
        const kickAlt = 1 + 0.14 * (Math.abs(kickEven - kickOdd) / Math.max(0.01, kickEven + kickOdd));
        const playability = Math.exp(-0.5 * Math.pow((cand - 118) / 36, 2));
        const linC = contrast * kickAlt * (0.78 + 0.22 * playability);
        if (linC > bestSubContrast) {
          bestSubContrast = linC;
          bestSubBpm = cand;
        }
      }
    }
    candMetrics.push({ cand: bestSubBpm, comb: scoreBpmComb(bestSubBpm), linContrast: Math.max(0, bestSubContrast) });
  }

  const maxComb = Math.max(1e-6, ...candMetrics.map((m) => m.comb));
  const maxLin = Math.max(1e-6, ...candMetrics.map((m) => m.linContrast));
  let winnerCoarse = coarseBestBpm;
  let winnerVal = -1;
  for (const m of candMetrics) {
    const score = (m.comb / maxComb) * 0.35 + (m.linContrast / maxLin) * 0.65;
    if (score > winnerVal) {
      winnerVal = score;
      winnerCoarse = m.cand;
    }
  }

  // Fine 0.05 BPM search + 0.02 BPM micro-pass using UNBIASED mean beat alignment (prevents +0.4 BPM drift!)
  let exactBpm = winnerCoarse;
  let bestPhaseMs = 0;
  let fineBestScore = -1;
  const maxTrackMs = Math.min(buffer.duration * 1000 - 600, 160000);

  for (let b = Math.max(80, winnerCoarse - 1.2); b <= Math.min(180, winnerCoarse + 1.2); b += 0.05) {
    const bMs = 60000 / b;
    for (let p = 0; p < 24; p++) {
      const phi = (p / 24) * bMs;
      let sc = 0;
      let count = 0;
      for (let t = phi; t < maxTrackMs; t += bMs) {
        const f = Math.round(((t - windowCenterOffsetMs) / 1000) * frameRate);
        if (f >= 2 && f < numFrames - 2) {
          const dPeak = Math.max(drumEnv[f - 1], drumEnv[f], drumEnv[f + 1]);
          const fPeak = Math.max(flux[f - 1], flux[f], flux[f + 1]);
          sc += dPeak * 1.45 + fPeak * 0.4;
          count++;
        }
      }
      const avgSc = count > 8 ? sc / count : 0;
      if (avgSc > fineBestScore) {
        fineBestScore = avgSc;
        exactBpm = b;
        bestPhaseMs = phi;
      }
    }
  }

  // Stage-2 micro refinement at 0.02 BPM across up to 240s (eliminates late-song sync drift on 3-4 min tracks!)
  const fullTrackMs = Math.min(buffer.duration * 1000 - 600, 240000);
  const stage1Bpm = exactBpm;
  const stage1Phase = bestPhaseMs;
  let stage2Best = -1;
  for (let b = Math.max(80, stage1Bpm - 0.14); b <= Math.min(180, stage1Bpm + 0.14); b += 0.02) {
    const bMs = 60000 / b;
    for (let dp = -2; dp <= 2; dp++) {
      const phi = Math.max(0, stage1Phase + dp * (bMs / 48));
      let sc = 0;
      let count = 0;
      for (let t = phi; t < fullTrackMs; t += bMs) {
        const f = Math.round(((t - windowCenterOffsetMs) / 1000) * frameRate);
        if (f >= 2 && f < numFrames - 2) {
          const dPeak = Math.max(drumEnv[f - 1], drumEnv[f], drumEnv[f + 1]);
          const fPeak = Math.max(flux[f - 1], flux[f], flux[f + 1]);
          sc += dPeak * 1.45 + fPeak * 0.4;
          count++;
        }
      }
      const avgSc = count > 8 ? sc / count : 0;
      if (avgSc > stage2Best) {
        stage2Best = avgSc;
        exactBpm = b;
        bestPhaseMs = phi;
      }
    }
  }

  // Final micro-phase refinement (60 steps) at exact winning BPM
  const estimatedBpm = Math.round(exactBpm * 10) / 10;
  const beatMs = 60000 / exactBpm;
  const songDurMs = buffer.duration * 1000;

  let bestFinePhaseScore = -1;
  const phaseStartRefine = Math.max(0, bestPhaseMs - beatMs / 16);
  const phaseEndRefine = bestPhaseMs + beatMs / 16;
  for (let p = 0; p <= 20; p++) {
    const phi = ((phaseStartRefine + ((phaseEndRefine - phaseStartRefine) * p) / 20) + beatMs) % beatMs;
    let sc = 0;
    for (let t = phi; t < songDurMs - 600; t += beatMs) {
      const f = Math.round(((t - windowCenterOffsetMs) / 1000) * frameRate);
      if (f >= 2 && f < numFrames - 2) {
        const dPeak = Math.max(drumEnv[f - 1], drumEnv[f], drumEnv[f + 1]);
        const fPeak = Math.max(flux[f - 1], flux[f], flux[f + 1]);
        sc += dPeak * 1.45 + fPeak * 0.4;
      }
    }
    if (sc > bestFinePhaseScore) {
      bestFinePhaseScore = sc;
      bestPhaseMs = phi;
    }
  }

  // Generate beat timestamps, micro-aligning each beat up to ±12ms if a crisp drum hit sits right beside it
  const beatGridMs: number[] = [];
  const microRadF = Math.max(1, Math.round(0.012 * frameRate));
  for (let t = bestPhaseMs; t < songDurMs - 600; t += beatMs) {
    if (t < 400) continue;
    const baseF = Math.round(((t - windowCenterOffsetMs) / 1000) * frameRate);
    let bestF = baseF;
    let bestD = -1;
    for (let f = Math.max(2, baseF - microRadF); f <= Math.min(numFrames - 3, baseF + microRadF); f++) {
      if (drumEnv[f] > bestD) {
        bestD = drumEnv[f];
        bestF = f;
      }
    }
    const alignedMs =
      bestD > p90Flux * 0.35
        ? ((bestF / frameRate) * 1000 + windowCenterOffsetMs) * 0.2 + t * 0.8
        : t;
    beatGridMs.push(alignedMs);
  }

  // Identify 4/4 Bar Downbeat Phase (Kick on 0 & 2, Snare on 1 & 3)
  const downbeatPhaseScores = [0, 0, 0, 0];
  for (let b = 0; b < beatGridMs.length; b++) {
    const f = Math.min(numFrames - 2, Math.max(1, Math.round(((beatGridMs[b] - windowCenterOffsetMs) / 1000) * frameRate)));
    const k = Math.max(kickFluxArr[f - 1], kickFluxArr[f], kickFluxArr[f + 1]);
    const s = Math.max(snareFluxArr[f - 1], snareFluxArr[f], snareFluxArr[f + 1]);
    downbeatPhaseScores[b % 4] += k * 1.6;
    downbeatPhaseScores[(b + 3) % 4] += s * 1.2; // snare on beat 2 boosts phase 0
  }
  let barPhase = 0;
  for (let p = 1; p < 4; p++) {
    if (downbeatPhaseScores[p] > downbeatPhaseScores[barPhase]) barPhase = p;
  }

  // Measure 4-beat bar energy, drum & low-kick curve (distinguishes bird-chirp/SFX intros & fadeouts cleanly!)
  const numBars = Math.max(2, Math.ceil((beatGridMs.length + 4) / 4) + 2);
  const barEnergyArr = new Float32Array(numBars);
  const barDrumArr = new Float32Array(numBars);
  const barKickArr = new Float32Array(numBars);
  const barCounts = new Uint16Array(numBars);
  for (let b = 0; b < beatGridMs.length; b++) {
    const barIdx = Math.max(0, Math.min(numBars - 1, Math.floor((b - barPhase) / 4) + 1));
    const f0 = Math.max(
      0,
      Math.min(numFrames - 1, Math.round(((beatGridMs[b] - windowCenterOffsetMs) / 1000) * frameRate))
    );
    const f1 = Math.min(numFrames, f0 + Math.max(4, Math.round((beatMs / 1000) * frameRate)));
    let rmsSum = 0;
    let drumSum = 0;
    let maxKickInBeat = 0;
    let maxFl = 0;
    for (let f = f0; f < f1; f++) {
      rmsSum += frameRms[f] / p90Rms;
      drumSum += drumEnv[f] / p96Flux;
      if (kickFluxArr[f] > maxKickInBeat) maxKickInBeat = kickFluxArr[f];
      if (flux[f] > maxFl) maxFl = flux[f] / p90Flux;
    }
    const lenF = Math.max(1, f1 - f0);
    const meanBeatRms = rmsSum / lenF;
    barEnergyArr[barIdx] += Math.min(1.4, meanBeatRms * 0.65 + maxFl * 0.35);
    barDrumArr[barIdx] += drumSum / lenF;
    if (maxKickInBeat > barKickArr[barIdx]) barKickArr[barIdx] = maxKickInBeat;
    barCounts[barIdx]++;
  }
  const activeBarE: number[] = [];
  const activeBarD: number[] = [];
  const activeBarK: number[] = [];
  for (let i = 0; i < numBars; i++) {
    if (barCounts[i] > 0) {
      barEnergyArr[i] /= barCounts[i];
      barDrumArr[i] /= barCounts[i];
      if (barEnergyArr[i] > 0.1) {
        activeBarE.push(barEnergyArr[i]);
        activeBarD.push(barDrumArr[i]);
        activeBarK.push(barKickArr[i]);
      }
    } else {
      barEnergyArr[i] = 0.5;
    }
  }
  activeBarE.sort((a, b) => a - b);
  activeBarD.sort((a, b) => a - b);
  activeBarK.sort((a, b) => a - b);
  const p80BarEnergy =
    activeBarE.length > 0 ? activeBarE[Math.floor(activeBarE.length * 0.8)] : 0.7;
  const p80BarDrum =
    activeBarD.length > 0 ? activeBarD[Math.floor(activeBarD.length * 0.8)] : 0.0;
  const p80BarKick =
    activeBarK.length > 0 ? activeBarK[Math.floor(activeBarK.length * 0.8)] : 0.0;

  // Detect first bar where real kick/bass groove or main hook engages (ignores high-frequency SFX/bird intros!)
  const songHasDrums = p80BarDrum > 0.045;
  const songHasKick = p80BarKick > 0.12;
  let firstActiveBar = 0;
  const maxIntroScanBar = Math.min(numBars - 1, 20);
  for (let i = 0; i <= maxIntroScanBar; i++) {
    if (barCounts[i] === 0) continue;
    const kickOk = !songHasKick || barKickArr[i] >= p80BarKick * 0.3;
    const drumEngaged =
      songHasDrums &&
      kickOk &&
      barDrumArr[i] >= p80BarDrum * 0.3 &&
      barEnergyArr[i] >= p80BarEnergy * 0.42;
    const hookEngaged = !songHasDrums
      ? barEnergyArr[i] >= p80BarEnergy * 0.45
      : kickOk && barEnergyArr[i] >= p80BarEnergy * 0.78 && barDrumArr[i] >= p80BarDrum * 0.14;
    if (drumEngaged || hookEngaged) {
      firstActiveBar = i;
      break;
    }
  }

  // Detect last bar before trailing outro silence / fadeout
  let lastActiveBar = numBars - 1;
  while (lastActiveBar > firstActiveBar) {
    if (
      barCounts[lastActiveBar] > 0 &&
      (barEnergyArr[lastActiveBar] >= p80BarEnergy * 0.25 ||
        (songHasDrums && barDrumArr[lastActiveBar] >= p80BarDrum * 0.2))
    ) {
      break;
    }
    lastActiveBar--;
  }

  // Helper: evaluate genuine transient prominence inside ±radiusMs of a grid slot!
  const localWinRad = Math.max(10, Math.round(frameRate * 0.65));
  const evaluateSlot = (
    slotMs: number,
    radiusMs: number,
    subIndex: number,
    beatInBar: number,
    barIndex: number
  ): GridSlot | null => {
    if (slotMs < 750 || slotMs > songDurMs - 750) return null;

    const targetF = Math.round(((slotMs - windowCenterOffsetMs) / 1000) * frameRate);
    const radF = Math.max(2, Math.round((radiusMs / 1000) * frameRate));
    const fStart = Math.max(4, targetF - radF);
    const fEnd = Math.min(numFrames - 5, targetF + radF);
    if (fStart >= fEnd) return null;

    // Require genuine local peak (strictly above at least one neighbor) across total, drum, or melodic envelope
    let peakF = -1;
    let peakVal = -1;
    for (let f = fStart; f <= fEnd; f++) {
      const isTotalPeak =
        flux[f] >= flux[f - 1] &&
        flux[f] >= flux[f + 1] &&
        (flux[f] > flux[f - 1] || flux[f] > flux[f + 1]);
      const isDrumPeak =
        drumEnv[f] >= drumEnv[f - 1] &&
        drumEnv[f] >= drumEnv[f + 1] &&
        (drumEnv[f] > drumEnv[f - 1] || drumEnv[f] > drumEnv[f + 1]) &&
        drumEnv[f] > p90Flux * 0.16;
      const isMelPeak =
        melEnv[f] >= melEnv[f - 1] &&
        melEnv[f] >= melEnv[f + 1] &&
        (melEnv[f] > melEnv[f - 1] || melEnv[f] > melEnv[f + 1]) &&
        melEnv[f] > p90Flux * 0.14;
      if ((isTotalPeak || isDrumPeak || isMelPeak) && flux[f] > peakVal) {
        peakVal = flux[f];
        peakF = f;
      }
    }

    // Never place fast subdivisions (1/8, 1/16, triplet) without an actual transient peak!
    // On quarter beats (subIndex === 0), allow fallback ONLY on a crisp step-onset above preceding valley.
    if (peakF < 0) {
      if (subIndex !== 0) return null;
      let maxF = fStart;
      for (let f = fStart + 1; f <= fEnd; f++) {
        if (flux[f] > flux[maxF]) maxF = f;
      }
      const preMin = Math.min(flux[maxF - 2], flux[maxF - 3], flux[maxF - 4]);
      if (flux[maxF] < preMin * 1.65 || flux[maxF] < p90Flux * 0.35) return null;
      peakF = maxF;
      peakVal = flux[maxF];
    }

    const rmsHere = frameRms[peakF];
    const rmsRatio = rmsHere / p90Rms;
    // Reject silent rests and flat sustained pads with no real transient attack!
    if (peakVal < p96Flux * 0.085) return null;
    if (rmsRatio < 0.09 && peakVal < p96Flux * 0.14) return null;

    // Local mean flux (±0.65s) + Valley floor (±23..70ms) -> true peak prominence!
    const w0 = Math.max(0, peakF - localWinRad);
    const w1 = Math.min(numFrames, peakF + localWinRad + 1);
    const cnt = w1 - w0;
    const localMeanFlux = (prefFlux[w1] - prefFlux[w0]) / cnt;
    const localMeanDrum = (prefDrum[w1] - prefDrum[w0]) / cnt;
    const localMeanMel = (prefMel[w1] - prefMel[w0]) / cnt;

    let preValley = peakVal;
    let postValley = peakVal;
    for (let d = 2; d <= 5; d++) {
      if (peakF - d >= 0 && flux[peakF - d] < preValley) preValley = flux[peakF - d];
      if (peakF + d < numFrames && flux[peakF + d] < postValley) postValley = flux[peakF + d];
    }
    const localMin = (preValley + postValley) * 0.5;
    const rawProminence = Math.max(0, peakVal - localMin * 0.7);
    const prominence =
      rawProminence / Math.max(p90Flux * 0.14, localMeanFlux * 0.78 + p90Flux * 0.08);

    const energySalience =
      peakVal / Math.max(p90Flux * 0.18, localMeanFlux * 0.88 + p90Flux * 0.1);
    const salience = prominence * 0.78 + energySalience * 0.34;

    const dPeak = Math.max(drumEnv[peakF - 1], drumEnv[peakF], drumEnv[peakF + 1]);
    const mPeak = Math.max(melEnv[peakF - 1], melEnv[peakF], melEnv[peakF + 1]);
    const drumSalience = dPeak / Math.max(p90Flux * 0.14, localMeanDrum * 0.85 + p90Flux * 0.08);
    const melSalience = mPeak / Math.max(p90Flux * 0.1, localMeanMel * 0.85 + p90Flux * 0.06);

    // Lock strongly to musical grid (82% grid + 18% onset peak) so 8th/16th spacing stays crisp!
    const left = flux[peakF - 1];
    const right = flux[peakF + 1];
    const denom = left - 2 * peakVal + right;
    const delta =
      Math.abs(denom) > 1e-6 ? Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denom)) : 0;
    const exactPeakMs = ((peakF + delta) / frameRate) * 1000 + windowCenterOffsetMs;
    const snappedMs = Math.round(slotMs * 0.82 + exactPeakMs * 0.18);

    const kVal = Math.max(kickFluxArr[peakF - 1], kickFluxArr[peakF], kickFluxArr[peakF + 1]) * 2.0;
    const sVal = Math.max(snareFluxArr[peakF - 1], snareFluxArr[peakF], snareFluxArr[peakF + 1]) * 1.45;
    const mVal = melEnv[peakF];
    let role: OnsetRole = 'melody';
    if (kVal >= sVal && kVal >= mVal * 0.72 && kVal > 0.2) role = 'kick';
    else if (sVal >= mVal * 0.75 && sVal > 0.22) role = 'snare';

    // Smooth 3-frame weighted pitch to avoid per-frame harmonic jitter
    const mw0 = melEnv[peakF - 1] + 0.01;
    const mw1 = melEnv[peakF] * 2.0 + 0.02;
    const mw2 = melEnv[peakF + 1] + 0.01;
    const smoothPitch =
      (melPitchArr[peakF - 1] * mw0 + melPitchArr[peakF] * mw1 + melPitchArr[peakF + 1] * mw2) /
      (mw0 + mw1 + mw2);

    const barEnergy =
      barIndex >= 0 && barIndex < barEnergyArr.length ? barEnergyArr[barIndex] : 0.5;

    return {
      timeMs: snappedMs,
      frameIdx: peakF,
      subIndex,
      isDownbeat: beatInBar === 0 && subIndex === 0,
      beatInBar,
      barIndex,
      role,
      salience,
      prominence,
      drumSalience,
      melSalience,
      melodyPitch: Math.min(1, Math.max(0, smoothPitch)),
      rmsRatio,
      barEnergy,
    };
  };

  // Detect per-beat whether straight 16ths (0.25, 0.75) or triplet swing (0.333, 0.667) matches better
  const canSustainHold = (startFrame: number, durMs: number): boolean => {
    const spanFrames = Math.round((durMs / 1000) * frameRate);
    if (spanFrames < 14 || startFrame + spanFrames >= numFrames) return false;
    const baseRms = Math.max(frameRms[startFrame], frameRms[Math.min(numFrames - 1, startFrame + 4)]);
    const baseHarm = Math.max(harmonicSustain[startFrame], harmonicSustain[Math.min(numFrames - 1, startFrame + 4)]);
    if (baseRms < p90Rms * 0.22) return false;
    for (let k = 5; k < spanFrames; k += 4) {
      if (frameRms[startFrame + k] < baseRms * 0.44 && harmonicSustain[startFrame + k] < baseHarm * 0.5) {
        return false;
      }
    }
    return true;
  };

  // 6. Build Musical Charts with Top-K Dynamic Bar Budgeting + Phrase Wave Choreography!
  const slotPosInBar = (s: GridSlot): number =>
    s.beatInBar * 4 + (s.subIndex <= 3 ? s.subIndex : s.subIndex === 4 ? 1 : 3);

  const buildDifficultyChart = (diff: Difficulty): BeatNote[] => {
    interface BeatBundle {
      barIndex: number;
      beatInBar: number;
      barEnergy: number;
      sQuarter: GridSlot | null;
      sEighth: GridSlot | null;
      s16a: GridSlot | null;
      s16b: GridSlot | null;
      sTripA: GridSlot | null;
      sTripB: GridSlot | null;
      useTriplet: boolean;
      allSlots: (GridSlot | null)[];
    }
    const bundles: BeatBundle[] = [];
    const secPosSums = new Map<number, Float32Array>();
    const secPosCounts = new Map<number, Uint16Array>();
    const barSlotList = new Map<number, GridSlot[]>();
    const allProms: number[] = [];

    for (let b = 0; b < beatGridMs.length - 1; b++) {
      const b0 = beatGridMs[b];
      const b1 = beatGridMs[b + 1];
      const span = b1 - b0;
      if (span < 220 || span > 900) continue;

      const beatInBar = (b - barPhase + 4000) % 4;
      const barIndex = Math.max(0, Math.min(numBars - 1, Math.floor((b - barPhase) / 4) + 1));
      if (barIndex < firstActiveBar || barIndex > lastActiveBar) continue;

      const sQuarter = evaluateSlot(b0, 24, 0, beatInBar, barIndex);
      const sEighth = evaluateSlot(b0 + span * 0.5, 20, 2, beatInBar, barIndex);
      const s16a = diff === 'merciless' ? evaluateSlot(b0 + span * 0.25, 14, 1, beatInBar, barIndex) : null;
      const s16b = diff === 'merciless' ? evaluateSlot(b0 + span * 0.75, 14, 3, beatInBar, barIndex) : null;
      const sTripA = diff === 'merciless' ? evaluateSlot(b0 + span / 3, 14, 4, beatInBar, barIndex) : null;
      const sTripB = diff === 'merciless' ? evaluateSlot(b0 + (2 * span) / 3, 14, 5, beatInBar, barIndex) : null;

      const straightScore = (s16a?.prominence ?? 0) + (s16b?.prominence ?? 0);
      const tripletScore = (sTripA?.prominence ?? 0) + (sTripB?.prominence ?? 0);
      const useTriplet = tripletScore > straightScore * 1.28 && tripletScore > 2.2;

      const allSlots: (GridSlot | null)[] =
        diff === 'normal'
          ? [sQuarter, sEighth]
          : useTriplet
          ? [sQuarter, sTripA, sTripB]
          : [sQuarter, s16a, sEighth, s16b];

      const barEnergy = barIndex < barEnergyArr.length ? barEnergyArr[barIndex] : 0.5;
      bundles.push({
        barIndex,
        beatInBar,
        barEnergy,
        sQuarter,
        sEighth,
        s16a,
        s16b,
        sTripA,
        sTripB,
        useTriplet,
        allSlots,
      });

      const secIdx = Math.floor(barIndex / 4);
      let sums = secPosSums.get(secIdx);
      let cnts = secPosCounts.get(secIdx);
      if (!sums) {
        sums = new Float32Array(16);
        cnts = new Uint16Array(16);
        secPosSums.set(secIdx, sums);
        secPosCounts.set(secIdx, cnts);
      }
      for (const s of allSlots) {
        if (!s) continue;
        const p = slotPosInBar(s);
        sums[p] += s.prominence;
        cnts![p]++;
        allProms.push(s.prominence);
      }
    }

    allProms.sort((a, b) => a - b);
    const p50Prom = allProms.length > 0 ? allProms[Math.floor(allProms.length * 0.5)] : 0.6;
    const p75Prom = allProms.length > 0 ? allProms[Math.floor(allProms.length * 0.75)] : 0.9;

    // Score every slot per bar and apply anti-orphan-16th + Top-K musical density cap per bar!
    let grooveEntered = firstActiveBar === 0 && !songHasDrums;
    const minGapMs =
      diff === 'normal'
        ? Math.max(230, beatMs * 0.44)
        : diff === 'hard'
        ? Math.max(165, beatMs * 0.36) // keeps Hard cleanly in 1/4 + 1/8 groove (no erratic 3/16 stumbles!)
        : Math.max(92, beatMs * 0.21);

    for (const bun of bundles) {
      for (const slot of bun.allSlots) {
        if (!slot) continue;
        if (slot.timeMs > songDurMs - 4000 && slot.rmsRatio < 0.22 && slot.drumSalience < 0.7) continue;

        if (!grooveEntered) {
          if (
            (!songHasKick || slot.role === 'kick' || kickFluxArr[slot.frameIdx] > p80BarKick * 0.28) &&
            (slot.drumSalience >= 0.72 || (slot.prominence >= 0.6 && slot.rmsRatio >= 0.34))
          ) {
            grooveEntered = true;
          } else {
            continue;
          }
        }

        // Prevent orphaned 16th-notes without an anchoring quarter/8th neighbor (stops 381ms offbeat stumbles!)
        if (slot.subIndex === 1 && !(bun.sQuarter && bun.sEighth)) continue;
        if (slot.subIndex === 3 && !bun.sEighth) continue;

        const secIdx = Math.floor(slot.barIndex / 4);
        const p = slotPosInBar(slot);
        const pSum = secPosSums.get(secIdx)?.[p] ?? slot.prominence;
        const pCnt = secPosCounts.get(secIdx)?.[p] ?? 1;
        const secProm = pCnt > 0 ? pSum / pCnt : slot.prominence;
        const blendedProm = slot.prominence * 0.7 + secProm * 0.3;

        let keep = false;
        if (slot.subIndex === 0) {
          keep = blendedProm >= p50Prom * 0.45 || slot.drumSalience >= 0.85;
        } else if (slot.subIndex === 2) {
          if (diff === 'normal') {
            keep = blendedProm >= Math.max(p75Prom * 1.15, 0.95) && slot.barEnergy >= p80BarEnergy * 0.78;
          } else if (diff === 'hard') {
            keep = blendedProm >= Math.max(p50Prom * 0.92, 0.58) || slot.melSalience >= 1.15;
          } else {
            keep = blendedProm >= Math.max(p50Prom * 0.72, 0.44) || slot.melSalience >= 0.95;
          }
        } else {
          // 1/16 or triplet burst (Merciless only!) — require crisp standout spike
          keep = blendedProm >= Math.max(p50Prom * 1.18, 0.72) && slot.rmsRatio >= 0.3;
        }

        if (keep) {
          let list = barSlotList.get(slot.barIndex);
          if (!list) {
            list = [];
            barSlotList.set(slot.barIndex, list);
          }
          list.push(slot);
        }
      }
    }

    // Apply per-bar density budget so brickwalled mastered MP3s keep clear Verse -> Chorus contrast!
    const chosen: GridSlot[] = [];
    let lastTimeMs = 600;
    const sortedBarNums = Array.from(barSlotList.keys()).sort((a, b) => a - b);
    for (const barIdx of sortedBarNums) {
      const list = barSlotList.get(barIdx)!;
      const eNorm = (barEnergyArr[barIdx] ?? 0.5) / Math.max(0.25, p80BarEnergy);
      const isQuiet = eNorm < 0.62;
      const isPeak = eNorm >= 0.9;

      // Max notes allowed in this 4-beat bar (scales smoothly with song intensity & beatMs!)
      let budget = 4;
      if (diff === 'normal') {
        budget = isQuiet ? 3 : isPeak ? 5 : 4;
      } else if (diff === 'hard') {
        budget = isQuiet ? 4 : isPeak ? 7 : 5;
      } else {
        budget = isQuiet ? 6 : isPeak ? 12 : 8;
      }

      // Rank candidates by musical clarity (Quarter beat anchor + Prominence + Drum impact)
      const ranked = [...list].sort((a, b) => {
        const scA = a.prominence + (a.subIndex === 0 ? 0.35 : a.subIndex === 2 ? 0.1 : -0.15) + a.drumSalience * 0.25;
        const scB = b.prominence + (b.subIndex === 0 ? 0.35 : b.subIndex === 2 ? 0.1 : -0.15) + b.drumSalience * 0.25;
        return scB - scA;
      });

      const picked = ranked.slice(0, budget).sort((a, b) => a.timeMs - b.timeMs);
      for (const s of picked) {
        if (s.timeMs - lastTimeMs >= minGapMs) {
          chosen.push(s);
          lastTimeMs = s.timeMs;
        }
      }
    }

    // ==================== MUSICAL PHRASE-WAVE & POCKET 4K CHOREOGRAPHER ====================
    // Uses coherent rhythmic waveforms, Kick/Snare anchor pockets, and 2-bar Motif Echoes
    // instead of noisy mixed-FFT spectral centroid RNG!
    const notes: BeatNote[] = [];
    let idCounter = 1;
    let prevLane: 0 | 1 | 2 | 3 = 0;
    let prevHand: 0 | 1 = 0;
    let prevRole: OnsetRole = 'kick';
    let sameLaneStreak = 0;
    let lastLeftLane: 0 | 1 = 0;
    let lastRightLane: 2 | 3 = 3;
    let wavePos = 0;
    let waveDir: -1 | 1 = 1;
    const colCounts = [0, 0, 0, 0];
    let lastShiftMs = 6000;
    let lastTheurgyMs = 10000;

    // Consistent motif patterns per bar position (reused cleanly across 2-bar & 4-bar hooks!)
    const barPatterns = new Map<number, Map<number, 0 | 1 | 2 | 3>>();

    for (let idx = 0; idx < chosen.length; idx++) {
      const c = chosen[idx];
      const prevTime = idx > 0 ? chosen[idx - 1].timeMs : 0;
      const nextTime = idx + 1 < chosen.length ? chosen[idx + 1].timeMs : c.timeMs + 2000;
      const dtPrev = c.timeMs - prevTime;
      const dtNext = nextTime - c.timeMs;

      const posInBar = slotPosInBar(c);
      const secStyle = Math.floor(c.barIndex / 4) % 3; // 0 = Wave Flow, 1 = L-R Pocket, 2 = Staircase Call-Response
      const barFlip: 0 | 1 = (Math.floor(c.barIndex / 2) % 2) as 0 | 1;
      const isTurnaround = c.barIndex % 4 === 3;
      const canDoubleTap = dtPrev >= 235 && sameLaneStreak < 2;

      let lane: 0 | 1 | 2 | 3;

      // 1. Motif Echo: repeat recognizable phrase geometry from 2 or 4 bars back (mirror on Bar 4 turnaround!)
      const echo = barPatterns.get(c.barIndex - 2)?.get(posInBar) ?? barPatterns.get(c.barIndex - 4)?.get(posInBar);
      if (echo !== undefined && dtPrev >= 195 && !isTurnaround) {
        lane = barFlip === 1 ? ((3 - echo) as 0 | 1 | 2 | 3) : echo;
      } else if (echo !== undefined && isTurnaround && dtPrev >= 195) {
        lane = (3 - echo) as 0 | 1 | 2 | 3;
      } else if (dtPrev < 185) {
        // 2. Rapid burst / 16th-note stream: smooth continuous staircase wave (0->1->2->3->2->1->0)
        wavePos = prevLane + waveDir;
        if (wavePos > 3) {
          waveDir = -1;
          wavePos = 2;
        } else if (wavePos < 0) {
          waveDir = 1;
          wavePos = 1;
        }
        lane = wavePos as 0 | 1 | 2 | 3;
      } else if (c.isDownbeat) {
        // 3. Strong Bar Downbeat anchor resets cleanly Left / Right
        lane = barFlip === 0 ? 0 : 3;
        waveDir = lane === 0 ? 1 : -1;
      } else if (secStyle === 0 || c.subIndex !== 0) {
        // 4. Musical Wave / Stepwise Contour across beats & 8th-notes (never teleports blindly!)
        if (c.role === prevRole && dtPrev >= 245 && dtPrev <= 420 && sameLaneStreak < 2 && c.subIndex === 0) {
          lane = prevLane; // natural repeated quarter beat (boom-boom or clap-clap!)
        } else {
          let nextPos = prevLane + waveDir;
          if (nextPos > 3) {
            waveDir = -1;
            nextPos = 2;
          } else if (nextPos < 0) {
            waveDir = 1;
            nextPos = 1;
          }
          lane = nextPos as 0 | 1 | 2 | 3;
        }
      } else if (c.role === 'kick') {
        // 5. L-R Groove Pocket: kicks anchor outer columns (0 / 3)
        lane = c.beatInBar === 2 ? (barFlip === 0 ? 3 : 0) : barFlip === 0 ? 0 : 3;
        waveDir = lane === 0 ? 1 : -1;
      } else if (c.role === 'snare') {
        // Snare sits crisply on inner opposite hand (2 opposite 0/1; 1 opposite 2/3)
        lane = prevLane < 2 ? 2 : 1;
      } else {
        // Alternating readable cross-hand groove (0->2->1->3)
        const crossMap: Record<0 | 1 | 2 | 3, 0 | 1 | 2 | 3> = { 0: 2, 2: 1, 1: 3, 3: 0 };
        lane = crossMap[prevLane];
      }

      // Guard fast/triple jacks cleanly without destroying intentional 2-beat repeats
      if (lane === prevLane && (!canDoubleTap || dtPrev < 215 || sameLaneStreak >= 2)) {
        lane = prevHand === 0 ? (lastRightLane === 2 ? 3 : 2) : lastLeftLane === 1 ? 0 : 1;
      }

      const hand: 0 | 1 = lane < 2 ? 0 : 1;
      sameLaneStreak = lane === prevLane ? sameLaneStreak + 1 : 1;
      prevHand = hand;
      prevLane = lane;
      prevRole = c.role;
      colCounts[lane]++;
      if (hand === 0) lastLeftLane = lane as 0 | 1;
      else lastRightLane = lane as 2 | 3;

      let bMap = barPatterns.get(c.barIndex);
      if (!bMap) {
        bMap = new Map();
        barPatterns.set(c.barIndex, bMap);
      }
      bMap.set(posInBar, lane);

      // Special THEURGY energy charge note on strong chorus downbeats
      if (c.isDownbeat && c.salience >= 1.35 && c.timeMs - lastTheurgyMs >= 30000 && dtNext >= 220) {
        notes.push({ id: `${songId}-${diff}-${idCounter++}`, timeMs: c.timeMs, lane, type: 'theurgy' });
        lastTheurgyMs = c.timeMs;
        continue;
      }

      // Special SHIFT (1 MORE!) note on phrase boundaries
      if (c.isDownbeat && c.barIndex > 0 && c.barIndex % 8 === 0 && c.timeMs - lastShiftMs >= 18000 && dtNext >= 190) {
        notes.push({ id: `${songId}-${diff}-${idCounter++}`, timeMs: c.timeMs, lane, type: 'shift' });
        lastShiftMs = c.timeMs;
        continue;
      }

      // Real Musical HOLD Note (only when energy actually sustains cleanly through the gap!)
      if (dtNext >= Math.max(400, beatMs * 0.85) && dtPrev >= 170) {
        const maxHold = dtNext - 160;
        const halfBeats = Math.min(3, Math.max(1, Math.floor(maxHold / (beatMs * 0.48))));
        const holdDur = Math.min(maxHold, Math.round(halfBeats * beatMs * 0.5));
        if (holdDur >= 240 && canSustainHold(c.frameIdx, holdDur)) {
          notes.push({
            id: `${songId}-${diff}-${idCounter++}`,
            timeMs: c.timeMs,
            lane,
            type: 'hold',
            durationMs: holdDur,
          });
          continue;
        }
      }

      notes.push({ id: `${songId}-${diff}-${idCounter++}`, timeMs: c.timeMs, lane, type: 'tap' });

      // Crisp 2-hand Chord only on genuine heavy chorus downbeats/backbeats (not random spam)
      const bigChorusHit =
        c.subIndex === 0 &&
        c.barEnergy >= 0.64 &&
        (diff === 'merciless' ? c.isDownbeat || c.role === 'snare' : c.isDownbeat) &&
        c.salience >= (diff === 'hard' ? 1.52 : 1.3) &&
        c.rmsRatio >= 0.52;

      if (diff !== 'normal' && bigChorusHit && dtPrev >= 230 && dtNext >= 220) {
        const partnerMap: Record<0 | 1 | 2 | 3, 0 | 1 | 2 | 3> = { 0: 3, 1: 2, 2: 1, 3: 0 };
        const pLane = partnerMap[lane];
        colCounts[pLane]++;
        notes.push({ id: `${songId}-${diff}-${idCounter++}`, timeMs: c.timeMs, lane: pLane, type: 'tap' });
      }
    }

    return notes.sort((a, b) => a.timeMs - b.timeMs);
  };

  return {
    bpm: estimatedBpm,
    previewStartSec,
    charts: {
      normal: buildDifficultyChart('normal'),
      hard: buildDifficultyChart('hard'),
      merciless: buildDifficultyChart('merciless'),
    },
  };
}
