import type { BeatNote, Difficulty } from '../types.ts';

export const CURRENT_CHART_VERSION = 14;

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
 * Auto-Beatmap v12 ("Dead As Disco Groove Discipline — Musical Precision Over Overcharting"):
 * 1. Focuses strictly on audible foreground hits (adaptive Peak-First + normalized drum/melody bands).
 * 2. Eliminates Merciless overcharting (excess 1/16 spam & beats 2/4 chord walls), capping density
 *    around the true rhythmic pulse (~1.8–2.4 NPS Normal, ~2.8–3.8 NPS Hard, ~3.6–5.0 NPS Merciless).
 * 3. Polyrhythm-proof BPM + intro SFX/bird-chirp skip + trailing outro cutoff.
 * 4. Keeps holds strictly on genuine sustained vocal/melodic phrases (>= 340ms) instead of short drum tails.
 * 5. Choreographs 4 columns with Drum anchors, vocal contours, and repeatable 2-bar hook motifs.
 */
export interface AnalyzeChartOptions {
  forcedBpm?: number;
  shiftHalfBeat?: boolean;
}

export function analyzeAudioAndGenerateCharts(
  buffer: AudioBuffer,
  songId: string,
  options?: AnalyzeChartOptions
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
      // Gentle compression (6x instead of 24x) prevents quiet -25dB hi-hat hiss from inflating like loud drums
      curBands[b] = Math.log1p(6 * (magSum / (kEnd - kStart)));
      if (b >= 4 && b <= 14) midHarmonic += curBands[b];
    }
    harmonicSustain[f] = midHarmonic / 11;

    if (f >= 3) {
      let kFlux = 0;
      let mFlux = 0;
      let sibilantFlux = 0;
      let melWeightedBand = 0;
      let melWeightSum = 0.0001;
      let broadbandActive = 0;
      let snareBodySum = 0;

      for (let b = 0; b < NUM_BANDS; b++) {
        if (b <= 2) {
          const diff = curBands[b] - Math.max(hist1[b], hist2[b]);
          if (diff > 0) kFlux += diff;
        } else if (b <= 15) {
          const ref = Math.max(hist1[b - 1], hist1[b], hist1[Math.min(NUM_BANDS - 1, b + 1)]);
          const diff = curBands[b] - ref;
          if (diff > 0) {
            if (b <= 13) mFlux += diff;
            if (b >= 4 && b <= 13) {
              melWeightedBand += ((b - 4) / 9) * diff;
              melWeightSum += diff;
            }
            if (diff > 0.14) broadbandActive++;
            // True snare punch lives in 250–2500 Hz body bands (4..14), not thin high hi-hat fizz!
            if (b >= 4 && b <= 14) snareBodySum += diff;
          }
        } else {
          const diff = curBands[b] - Math.max(hist1[b - 1], hist1[b]);
          if (diff > 0) {
            sibilantFlux += diff;
            if (diff > 0.16) broadbandActive++;
          }
        }
      }

      // Normalize by band counts so 11 mid bands of quiet white-noise hi-hat NEVER outweigh 3 kick bands!
      const kNorm = kFlux / 3;
      const mNorm = mFlux / 11;
      const snBodyNorm = snareBodySum / 11;
      const sibNorm = sibilantFlux / 8;

      const broadbandFactor = Math.min(1.5, Math.max(0, (broadbandActive - 4) / 5));
      // White-noise hi-hats have flat sibNorm/mNorm >= 0.82 with negligible low kick & low RMS
      const isThinHiHat = sibNorm > mNorm * 0.82 && kNorm < 0.08 && frameRms[f] < frameRms[Math.max(0, f - 1)] + 0.14;
      const hiHatDominance = isThinHiHat && snBodyNorm < 0.45 ? 0.16 : 1.0;
      const snFlux = snBodyNorm * broadbandFactor * hiHatDominance;
      const cleanMelFlux = mNorm * (sibNorm > mNorm * 0.9 && kNorm < 0.06 ? 0.35 : 1.0);
      const coreSupport = kNorm * 2.4 + cleanMelFlux * 1.4;
      const gatedHigh = coreSupport > 0.22 ? sibNorm * 0.06 : 0;

      kickFluxArr[f] = kNorm;
      snareFluxArr[f] = snFlux;
      melFluxArr[f] = cleanMelFlux;
      melPitchArr[f] = melWeightedBand / melWeightSum;
      rawFlux[f] = kNorm * 2.4 + snFlux * 1.8 + cleanMelFlux * 1.5 + gatedHigh;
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
  const p99Flux = Math.max(p96Flux, sortedFlux[Math.floor(numFrames * 0.988)] || p96Flux);
  const sortedKick = Float32Array.from(kickFluxArr).sort();
  const p96Kick = Math.max(0.01, sortedKick[Math.floor(numFrames * 0.97)] || 0.05);
  const sortedSnare = Float32Array.from(snareFluxArr).sort();
  const p96Snare = Math.max(0.01, sortedSnare[Math.floor(numFrames * 0.97)] || 0.05);
  const sortedMel = Float32Array.from(melEnv).sort();
  const p96Mel = Math.max(0.01, sortedMel[Math.floor(numFrames * 0.96)] || 0.05);
  const p99Mel = Math.max(p96Mel, sortedMel[Math.floor(numFrames * 0.99)] || p96Mel);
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
    coarseBestBpm * 1.5,
    (coarseBestBpm * 2) / 3,
  ];
  const octaveCandidates: number[] = [];
  for (const c of rawCands) {
    if (c >= 82 && c <= 176 && !octaveCandidates.some((x) => Math.abs(x - c) < 1.5)) {
      octaveCandidates.push(c);
    }
  }
  if (octaveCandidates.length === 0) octaveCandidates.push(coarseBestBpm);

  const meterStartMs = Math.min(18000, buffer.duration * 250);
  const meterEndMs = Math.min(buffer.duration * 1000 - 2000, meterStartMs + 16000);
  const candMetrics: { cand: number; comb: number; linContrast: number }[] = [];
  for (const baseCand of octaveCandidates) {
    let bestSubBpm = baseCand;
    let bestSubContrast = -1e9;
    // Test ±0.35 BPM micro-steps over a tight 16s window using clean Kick+Snare (immune to 16th hi-hats!)
    for (let db = -0.35; db <= 0.36; db += 0.35) {
      const cand = baseCand + db;
      const bMs = 60000 / cand;
      for (let p = 0; p < 16; p++) {
        const phi = (p / 16) * bMs;
        const onArr: number[] = [];
        let onSum = 0;
        let offSum = 0;
        let hitBeats = 0;
        let kickEven = 0;
        let kickOdd = 0;
        let cnt = 0;
        let beatIdx = 0;
        for (let t = meterStartMs + phi; t < meterEndMs; t += bMs) {
          const fOn = Math.round(((t - windowCenterOffsetMs) / 1000) * frameRate);
          const fHalf = Math.round(((t + bMs * 0.5 - windowCenterOffsetMs) / 1000) * frameRate);
          if (fOn < 3 || fHalf >= numFrames - 3) break;

          const rawDrumOn = Math.max(
            drumEnv[fOn - 2],
            drumEnv[fOn - 1],
            drumEnv[fOn],
            drumEnv[fOn + 1],
            drumEnv[fOn + 2]
          );
          const rmsHere = Math.max(frameRms[fOn], frameRms[fOn + 1]);
          const rmsWeight = 0.25 + Math.min(1.0, rmsHere / p90Rms);
          const sOn = rawDrumOn * rmsWeight;
          const pOn = sOn / p99Flux;

          onArr.push(pOn);
          onSum += pOn;
          if (pOn >= 0.25) hitBeats++;
          const kHit = Math.max(
            kickFluxArr[fOn - 2],
            kickFluxArr[fOn - 1],
            kickFluxArr[fOn],
            kickFluxArr[fOn + 1],
            kickFluxArr[fOn + 2]
          );
          if (beatIdx % 2 === 0) kickEven += kHit;
          else kickOdd += kHit;
          cnt++;
          beatIdx++;
        }
        if (cnt < 6) continue;
        onArr.sort((a, b) => a - b);
        const p50On = onArr[Math.floor(onArr.length * 0.5)];
        const p40On = onArr[Math.floor(onArr.length * 0.4)];
        const hitRate = hitBeats / cnt;
        const kickAlt = Math.abs(kickEven - kickOdd) / Math.max(0.01, kickEven + kickOdd);
        const playability = Math.exp(-0.5 * Math.pow((cand - 118) / 36, 2));
        // Never subtract offSum (syncopated 3& hits are musical!) — judge solely by quarter-beat hitRate^2 & median drum energy!
        const netOn = Math.max(0, p50On * 0.55 + p40On * 0.25 + (onSum / cnt) * 0.2);
        const linC = netOn * (hitRate * hitRate) * (1 + 0.16 * kickAlt) * (0.78 + 0.22 * playability);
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
  if (options?.forcedBpm && options.forcedBpm >= 50 && options.forcedBpm <= 240) {
    winnerCoarse = options.forcedBpm;
  } else {
    for (const m of candMetrics) {
      // Polyrhythms (4/3, 3/4, 1.5, 2/3) carry a gentle prior so only a decisive meter contrast wins over 1x comb
      const ratio = m.cand / Math.max(1, coarseBestBpm);
      const isOctaveOrBase = Math.abs(ratio - 1) < 0.04 || Math.abs(ratio - 0.5) < 0.04 || Math.abs(ratio - 2) < 0.04;
      const polyPenalty = isOctaveOrBase ? 1.0 : 0.86;
      const score = ((m.comb / maxComb) * 0.35 + (m.linContrast / maxLin) * 0.65) * polyPenalty;
      if (score > winnerVal) {
        winnerVal = score;
        winnerCoarse = m.cand;
      }
    }
  }

  // Fine 0.05 BPM search + 0.02 BPM micro-pass using UNBIASED mean beat alignment (prevents +0.4 BPM drift!)
  let exactBpm = winnerCoarse;
  let bestPhaseMs = 0;
  let fineBestScore = -1;
  const maxTrackMs = Math.min(buffer.duration * 1000 - 600, 160000);
  const searchMinBpm = options?.forcedBpm ? Math.max(50, winnerCoarse - 0.3) : Math.max(80, winnerCoarse - 1.2);
  const searchMaxBpm = options?.forcedBpm ? Math.min(240, winnerCoarse + 0.3) : Math.min(180, winnerCoarse + 1.2);

  for (let b = searchMinBpm; b <= searchMaxBpm; b += 0.05) {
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
  const stage1Bpm = options?.forcedBpm ? options.forcedBpm : exactBpm;
  const stage1Phase = bestPhaseMs;
  let stage2Best = -1;
  const s2Start = options?.forcedBpm ? stage1Bpm : Math.max(80, stage1Bpm - 0.14);
  const s2End = options?.forcedBpm ? stage1Bpm : Math.min(180, stage1Bpm + 0.14);
  for (let b = s2Start; b <= s2End + 0.001; b += 0.02) {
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

  if (options?.shiftHalfBeat) {
    bestPhaseMs = (bestPhaseMs + beatMs * 0.5) % beatMs;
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

  // Measure 4-beat bar energy, vocal/melody, drum & low-kick curve (distinguishes Intro, Verse, Chorus & Outro!)
  const numBars = Math.max(2, Math.ceil((beatGridMs.length + 4) / 4) + 2);
  const barEnergyArr = new Float32Array(numBars);
  const barDrumArr = new Float32Array(numBars);
  const barKickArr = new Float32Array(numBars);
  const barMelArr = new Float32Array(numBars);
  const barCounts = new Uint16Array(numBars);
  for (let b = 0; b < beatGridMs.length; b++) {
    const barIdx = Math.max(0, Math.min(numBars - 1, Math.floor((b - barPhase) / 4) + 1));
    const f0 = Math.max(
      0,
      Math.min(numFrames - 1, Math.round(((beatGridMs[b] - windowCenterOffsetMs) / 1000) * frameRate))
    );
    const f1 = Math.min(numFrames, f0 + Math.max(4, Math.round((beatMs / 1000) * frameRate)));
    let rmsSqSum = 0;
    let drumSum = 0;
    let melSum = 0;
    let maxKickInBeat = 0;
    let maxFl = 0;
    for (let f = f0; f < f1; f++) {
      const rNorm = frameRms[f] / p90Rms;
      rmsSqSum += rNorm * rNorm;
      drumSum += drumEnv[f] / p96Flux;
      melSum += melEnv[f] / p96Mel;
      if (kickFluxArr[f] > maxKickInBeat) maxKickInBeat = kickFluxArr[f];
      if (flux[f] > maxFl) maxFl = flux[f] / p90Flux;
    }
    const lenF = Math.max(1, f1 - f0);
    const meanPower = Math.min(1.5, rmsSqSum / lenF);
    const meanMel = Math.min(1.5, melSum / lenF);
    barEnergyArr[barIdx] += meanPower * 0.55 + meanMel * 0.3 + Math.min(1.4, maxFl) * 0.15;
    barDrumArr[barIdx] += drumSum / lenF;
    barMelArr[barIdx] += meanMel;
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
      barMelArr[i] /= barCounts[i];
      if (barEnergyArr[i] > 0.08) {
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
  const p38BarEnergy =
    activeBarE.length > 0 ? activeBarE[Math.floor(activeBarE.length * 0.38)] : 0.42;
  const p65BarEnergy =
    activeBarE.length > 0 ? activeBarE[Math.floor(activeBarE.length * 0.65)] : 0.65;
  const p80BarEnergy =
    activeBarE.length > 0 ? activeBarE[Math.floor(activeBarE.length * 0.8)] : 0.7;
  const p80BarDrum =
    activeBarD.length > 0 ? activeBarD[Math.floor(activeBarD.length * 0.8)] : 0.0;
  const p80BarKick =
    activeBarK.length > 0 ? activeBarK[Math.floor(activeBarK.length * 0.8)] : 0.0;

  // Detect first bar where real kick/bass groove or main hook engages (ignores high-frequency SFX/bird intros without skipping soft drum verses!)
  const songHasDrums = p80BarDrum > 0.04;
  const songHasKick = p80BarKick > 0.03;
  let firstActiveBar = 0;
  const maxIntroScanBar = Math.min(numBars - 1, 9);
  for (let i = 0; i <= maxIntroScanBar; i++) {
    if (barCounts[i] === 0) continue;
    const kickOk = !songHasKick || barKickArr[i] >= p80BarKick * 0.2;
    const drumEngaged =
      songHasDrums &&
      kickOk &&
      barDrumArr[i] >= p80BarDrum * 0.2 &&
      barEnergyArr[i] >= p80BarEnergy * 0.22;
    const hookEngaged = !songHasDrums
      ? barEnergyArr[i] >= p80BarEnergy * 0.35
      : kickOk && barEnergyArr[i] >= p80BarEnergy * 0.65 && barDrumArr[i] >= p80BarDrum * 0.14;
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

  // Adaptive Peak-First Novelty Detector (±22ms local max + valley contrast + adaptive mean gate)
  const peakWinRad = Math.max(3, Math.round(0.02 * frameRate));
  const peakMeanRad = Math.max(12, Math.round(0.45 * frameRate));
  const isPeakFrame = new Uint8Array(numFrames);
  for (let f = peakWinRad + 2; f < numFrames - peakWinRad - 2; f++) {
    const val = flux[f];
    if (val < p99Flux * 0.06) continue;
    let isMax = true;
    for (let d = 1; d <= peakWinRad; d++) {
      if (flux[f - d] > val || flux[f + d] >= val) {
        isMax = false;
        break;
      }
    }
    const melMax =
      melEnv[f] >= p96Mel * 0.14 &&
      melEnv[f] >= melEnv[f - 1] &&
      melEnv[f] >= melEnv[f + 1] &&
      melEnv[f] > melEnv[f - 2] &&
      melEnv[f] > melEnv[f + 2];
    if (!isMax && !melMax) continue;

    let minNeigh = val;
    for (let d = 2; d <= 4; d++) {
      if (flux[f - d] < minNeigh) minNeigh = flux[f - d];
      if (flux[f + d] < minNeigh) minNeigh = flux[f + d];
    }
    const w0 = Math.max(0, f - peakMeanRad);
    const w1 = Math.min(numFrames, f + peakMeanRad + 1);
    const meanHere = (prefFlux[w1] - prefFlux[w0]) / (w1 - w0);
    if (
      (val >= meanHere * 0.84 && val >= minNeigh * 1.32) ||
      (melMax && melEnv[f] >= ((prefMel[w1] - prefMel[w0]) / (w1 - w0)) * 1.15)
    ) {
      isPeakFrame[f] = 1;
    }
  }

  // Helper: evaluate genuine Peak-First transient prominence inside ±radiusMs of a musical slot!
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

    // Require an actual Adaptive Peak-Picker onset inside [fStart..fEnd] (no blind grid-polling filler!)
    let peakF = -1;
    let peakVal = -1;
    for (let f = fStart; f <= fEnd; f++) {
      if (isPeakFrame[f] && flux[f] > peakVal) {
        peakVal = flux[f];
        peakF = f;
      }
    }

    // Fallback ONLY on quarter downbeats if a massive brickwalled step-onset bridged two adjacent frames
    if (peakF < 0) {
      if (subIndex !== 0) return null;
      let maxF = fStart;
      for (let f = fStart + 1; f <= fEnd; f++) {
        if (flux[f] > flux[maxF]) maxF = f;
      }
      const preMin = Math.min(flux[maxF - 2], flux[maxF - 3], flux[maxF - 4]);
      if (flux[maxF] < preMin * 1.75 || flux[maxF] < p96Flux * 0.38) return null;
      peakF = maxF;
      peakVal = flux[maxF];
    }

    const rmsHere = frameRms[peakF];
    const rmsRatio = rmsHere / p90Rms;

    // Local mean flux (±0.65s) + Valley floor (±23..70ms) -> adaptive attack gate (recognizes soft verses AND loud choruses!)
    const w0 = Math.max(0, peakF - localWinRad);
    const w1 = Math.min(numFrames, peakF + localWinRad + 1);
    const cnt = w1 - w0;
    const localMeanFlux = (prefFlux[w1] - prefFlux[w0]) / cnt;
    const localMeanDrum = (prefDrum[w1] - prefDrum[w0]) / cnt;
    const localMeanMel = (prefMel[w1] - prefMel[w0]) / cnt;

    const adaptiveGate = Math.max(
      p99Flux * 0.09,
      Math.min(p99Flux * 0.22, localMeanFlux * 1.35 + p99Flux * 0.05)
    );
    const hasRealAttack =
      peakVal >= adaptiveGate || (melEnv[peakF] >= p99Mel * 0.28 && melEnv[peakF] * 1.5 >= adaptiveGate);
    if (!hasRealAttack) return null;
    if (subIndex !== 0 && rmsRatio < 0.25 && peakVal < p99Flux * 0.28) return null;
    if (rmsRatio < 0.1 && peakVal < p99Flux * 0.26) return null;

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

    const kNormRole = Math.max(kickFluxArr[peakF - 1], kickFluxArr[peakF], kickFluxArr[peakF + 1]) / p96Kick;
    const sNormRole = Math.max(snareFluxArr[peakF - 1], snareFluxArr[peakF], snareFluxArr[peakF + 1]) / p96Snare;
    const mNormRole = Math.max(melEnv[peakF - 1], melEnv[peakF], melEnv[peakF + 1]) / p96Mel;
    let role: OnsetRole = 'melody';
    if (kNormRole >= sNormRole * 1.05 && kNormRole >= mNormRole * 0.85 && kNormRole > 0.25) role = 'kick';
    else if (sNormRole >= mNormRole * 0.88 && sNormRole > 0.28) role = 'snare';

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

    const secPitchBounds = new Map<number, { min: number; max: number }>();
    const secPitches = new Map<number, number[]>();
    for (const bun of bundles) {
      const secIdx = Math.floor(bun.barIndex / 4);
      let pa = secPitches.get(secIdx);
      if (!pa) {
        pa = [];
        secPitches.set(secIdx, pa);
      }
      for (const s of bun.allSlots) {
        if (s && s.melSalience >= s.drumSalience * 0.85) pa.push(s.melodyPitch);
      }
    }
    for (const [secIdx, arr] of secPitches.entries()) {
      if (arr.length < 4) {
        secPitchBounds.set(secIdx, { min: 0.25, max: 0.75 });
      } else {
        arr.sort((a, b) => a - b);
        const lo = arr[Math.floor(arr.length * 0.15)];
        const hi = Math.max(lo + 0.08, arr[Math.floor(arr.length * 0.85)]);
        secPitchBounds.set(secIdx, { min: lo, max: hi });
      }
    }

    // Consistent 4-bar groove acceptance WITHOUT Top-K truncation (keeps repeating beats unbroken!)
    const chosen: GridSlot[] = [];
    let grooveEntered = firstActiveBar === 0 && !songHasDrums;
    const minGapMs =
      diff === 'normal'
        ? Math.max(240, beatMs * 0.45)
        : diff === 'hard'
        ? Math.max(150, beatMs * 0.28)
        : Math.max(115, beatMs * 0.22);
    let lastTimeMs = 600;

    for (const bun of bundles) {
      const hasEighthHit = (bun.sEighth?.prominence ?? 0) >= 0.62;
      const barE = bun.barEnergy;
      // Percentile split adapts automatically to any song's mastering dynamic range (bottom 38% verse vs top 35% chorus!)
      const isQuietSection = barE < p38BarEnergy;
      const isChorusSection = barE >= p65BarEnergy;
      const secBias = isQuietSection ? 0.16 : isChorusSection ? -0.05 : 0.04;

      for (const slot of bun.allSlots) {
        if (!slot) continue;
        if (slot.timeMs - lastTimeMs < minGapMs) continue;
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

        // Prevent lonely orphaned 16th notes without an anchoring quarter/8th neighbor
        if (slot.subIndex === 1 && !(bun.sQuarter && bun.sEighth)) continue;
        if (slot.subIndex === 3 && !bun.sEighth) continue;

        const secIdx = Math.floor(slot.barIndex / 4);
        const p = slotPosInBar(slot);
        const pSum = secPosSums.get(secIdx)?.[p] ?? slot.prominence;
        const pCnt = secPosCounts.get(secIdx)?.[p] ?? 1;
        const secProm = pCnt > 0 ? pSum / pCnt : slot.prominence;
        const blendedProm = slot.prominence * 0.68 + secProm * 0.32;

        let keep = false;
        if (slot.subIndex === 0) {
          if (diff === 'normal') {
            keep =
              slot.beatInBar === 0 || slot.beatInBar === 2
                ? blendedProm >= 0.44 + secBias || slot.drumSalience >= 0.9
                : !isQuietSection && (blendedProm >= 0.58 + secBias || slot.drumSalience >= 1.0);
          } else if (diff === 'hard') {
            keep = blendedProm >= 0.36 + secBias || slot.drumSalience >= 0.88;
          } else {
            keep = blendedProm >= 0.3 + secBias * 0.7 || slot.drumSalience >= 0.8;
          }
        } else if (slot.subIndex === 2) {
          if (diff === 'normal') {
            // Normal: pure quarter-beat groove, plus ONLY unmistakable huge vocal hook syncopations
            keep =
              isChorusSection &&
              flux[slot.frameIdx] >= p99Flux * 0.6 &&
              slot.rmsRatio >= 0.46 &&
              blendedProm >= Math.max(p75Prom * 1.2, 1.15);
          } else if (diff === 'hard') {
            // Hard: sparse verses (quarter groove + standout hooks), chorus unlocks 8th vocal/snare drive (no bassline treadmill!)
            if (isChorusSection) {
              keep =
                blendedProm >= 0.74 ||
                (slot.melSalience >= 1.32 && slot.prominence >= 0.58) ||
                (slot.drumSalience >= 1.35 && slot.prominence >= 0.58);
            } else {
              keep =
                !isQuietSection &&
                slot.prominence >= 0.96 &&
                (slot.melSalience >= 1.38 || slot.drumSalience >= 1.42);
            }
          } else {
            // Merciless: tighter syncopations in verse, full 8th chorus drive!
            if (isChorusSection) {
              keep =
                blendedProm >= 0.54 ||
                (slot.melSalience >= 1.12 && slot.prominence >= 0.46) ||
                (slot.drumSalience >= 1.16 && slot.prominence >= 0.46);
            } else {
              keep =
                !isQuietSection
                  ? slot.prominence >= 0.82 && (slot.melSalience >= 1.22 || slot.drumSalience >= 1.24)
                  : slot.prominence >= 1.02 && slot.melSalience >= 1.32;
            }
          }
        } else {
          // 1/16 or triplet bursts (Merciless only): strictly standout chorus drum fills or fast vocal runs!
          keep =
            (hasEighthHit || slot.subIndex === 3) &&
            isChorusSection &&
            slot.prominence >= 0.84 &&
            blendedProm >= 0.8 &&
            slot.rmsRatio >= 0.34;
        }

        if (keep) {
          chosen.push(slot);
          lastTimeMs = slot.timeMs;
        }
      }
    }

    // ==================== UNIFIED DRUM + MELODY GRAMMAR & 2-BAR HOOK ECHO ====================
    const barGroups: { barIndex: number; slots: GridSlot[]; mask: number }[] = [];
    for (const s of chosen) {
      let grp = barGroups.length > 0 && barGroups[barGroups.length - 1].barIndex === s.barIndex
        ? barGroups[barGroups.length - 1]
        : null;
      if (!grp) {
        grp = { barIndex: s.barIndex, slots: [], mask: 0 };
        barGroups.push(grp);
      }
      grp.slots.push(s);
      grp.mask |= 1 << slotPosInBar(s);
    }

    const notes: BeatNote[] = [];
    let idCounter = 1;
    let prevLane: 0 | 1 | 2 | 3 = 0;
    let prevHand: 0 | 1 = 0;
    let prevRole: OnsetRole = 'kick';
    let sameLaneStreak = 0;
    let lastLeftLane: 0 | 1 = 0;
    let lastRightLane: 2 | 3 = 3;
    let melDir: -1 | 1 = 1;
    const colCounts = [0, 0, 0, 0];
    let lastShiftMs = 6000;
    let lastTheurgyMs = 10000;

    const barAssignments = new Map<number, { mask: number; lanesByPos: Map<number, 0 | 1 | 2 | 3> }>();
    const popCount16 = (x: number): number => {
      let c = 0;
      for (let i = 0; i < 16; i++) if ((x >> i) & 1) c++;
      return c;
    };

    for (let gIdx = 0; gIdx < barGroups.length; gIdx++) {
      const grp = barGroups[gIdx];
      const barIdx = grp.barIndex;
      const phraseSide: 0 | 1 = (Math.floor(barIdx / 2) % 2) as 0 | 1; // 2-bar Left / Right phrase alternation
      const isTurnaround = barIdx % 4 === 3;

      // Check 2-bar or 4-bar rhythmic skeleton match (>= 70% overlap -> exact repeating hook motif!)
      let echoLanes: Map<number, 0 | 1 | 2 | 3> | null = null;
      for (const lookback of [2, 4, 1]) {
        const prevBar = barAssignments.get(barIdx - lookback);
        if (!prevBar) continue;
        const inter = popCount16(grp.mask & prevBar.mask);
        const uni = popCount16(grp.mask | prevBar.mask) || 1;
        if (inter / uni >= 0.7) {
          echoLanes = prevBar.lanesByPos;
          break;
        }
      }

      const curPosMap = new Map<number, 0 | 1 | 2 | 3>();

      for (let i = 0; i < grp.slots.length; i++) {
        const c = grp.slots[i];
        const globalIdx = chosen.indexOf(c);
        const prevTime = globalIdx > 0 ? chosen[globalIdx - 1].timeMs : 0;
        const nextTime = globalIdx + 1 < chosen.length ? chosen[globalIdx + 1].timeMs : c.timeMs + 2000;
        const dtPrev = c.timeMs - prevTime;
        const dtNext = nextTime - c.timeMs;
        const pos = slotPosInBar(c);
        const canDoubleTap = dtPrev >= 235 && sameLaneStreak < 2;

        const secIdx = Math.floor(barIdx / 4);
        const pBounds = secPitchBounds.get(secIdx) || { min: 0.25, max: 0.75 };
        const relPitch = Math.min(1, Math.max(0, (c.melodyPitch - pBounds.min) / (pBounds.max - pBounds.min)));
        const targetMelLane = Math.min(3, Math.max(0, Math.floor(relPitch * 3.99))) as 0 | 1 | 2 | 3;

        let lane: 0 | 1 | 2 | 3;

        if (dtPrev < 185) {
          // 1. Rapid burst / 16th-note stream: crisp staircase or alternating trill
          if (c.role === 'melody') {
            let nextL = prevLane + melDir;
            if (nextL > 3) {
              melDir = -1;
              nextL = 2;
            } else if (nextL < 0) {
              melDir = 1;
              nextL = 1;
            }
            lane = nextL as 0 | 1 | 2 | 3;
          } else {
            lane = prevHand === 0 ? (lastRightLane === 2 ? 3 : 2) : lastLeftLane === 1 ? 0 : 1;
          }
        } else if (echoLanes && echoLanes.has(pos)) {
          // 2. Echo repeating hook motif (cleanly mirrored on Bar 4 turnaround!)
          const rawEcho = echoLanes.get(pos)!;
          lane = isTurnaround ? ((3 - rawEcho) as 0 | 1 | 2 | 3) : rawEcho;
        } else if (c.isDownbeat) {
          // 3. Natural ergonomic Downbeat: 0 on even 2-bar phrases, 3 on odd answer phrases
          lane = phraseSide === 0 ? 0 : 3;
          melDir = lane === 0 ? 1 : -1;
        } else if (c.subIndex === 0) {
          // 4. Quarter-beat Drum-Kit Ergonomic Flow: 0 -> 2 -> 1 -> 3 (mirror: 3 -> 1 -> 2 -> 0)
          const grooveSeq: (0 | 1 | 2 | 3)[] =
            phraseSide === 0 ? [0, 2, 1, 3] : [3, 1, 2, 0];
          lane = grooveSeq[c.beatInBar % 4];
        } else if (c.role === 'kick') {
          lane = prevHand === 0 ? (lastRightLane === 3 ? 2 : 3) : lastLeftLane === 0 ? 1 : 0;
        } else if (c.role === 'snare') {
          lane = prevHand === 0 ? (lastRightLane === 2 ? 3 : 2) : lastLeftLane === 1 ? 0 : 1;
        } else {
          // 5. Syncopated Melodic vocal / synth note: smooth 4-lane step toward pitch register
          if (targetMelLane > prevLane) {
            melDir = 1;
            lane = Math.min(3, prevLane + 1) as 0 | 1 | 2 | 3;
          } else if (targetMelLane < prevLane) {
            melDir = -1;
            lane = Math.max(0, prevLane - 1) as 0 | 1 | 2 | 3;
          } else {
            lane = prevHand === 0 ? (lastRightLane === 2 ? 3 : 2) : lastLeftLane === 1 ? 0 : 1;
          }
        }

        // Block consecutive same-lane hits on quarter beats / fast transitions so patterns keep crisp flow
        if (lane === prevLane && (c.subIndex === 0 || dtPrev < 360 || sameLaneStreak >= 1)) {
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
        curPosMap.set(pos, lane);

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

      // Real Musical HOLD Note (only on sustained vocal/melodic tones over wide gaps >= 340ms!)
      const isSustainedTone = c.role === 'melody' || c.melSalience >= c.drumSalience * 0.85;
      if (isSustainedTone && dtNext >= Math.max(540, beatMs * 1.1) && dtPrev >= 190) {
        const maxHold = dtNext - 180;
        const halfBeats = Math.min(3, Math.max(1, Math.floor(maxHold / (beatMs * 0.48))));
        const holdDur = Math.min(maxHold, Math.round(halfBeats * beatMs * 0.5));
        if (holdDur >= 340 && canSustainHold(c.frameIdx, holdDur)) {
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

      // Crisp 2-hand Chord ONLY on heavy Beat 1 crashes (and Beat 3 kick drops in Merciless — never chord spam!)
      const bigChorusHit =
        c.subIndex === 0 &&
        c.barEnergy >= p80BarEnergy * 0.88 &&
        (diff === 'merciless' ? c.isDownbeat || (c.beatInBar === 2 && c.role === 'kick') : c.isDownbeat) &&
        c.prominence >= (diff === 'hard' ? 1.08 : 0.88) &&
        c.rmsRatio >= 0.48;

        if (diff !== 'normal' && bigChorusHit && dtPrev >= 230 && dtNext >= 220) {
          const partnerMap: Record<0 | 1 | 2 | 3, 0 | 1 | 2 | 3> = { 0: 3, 1: 2, 2: 1, 3: 0 };
          const pLane = partnerMap[lane];
          colCounts[pLane]++;
          notes.push({ id: `${songId}-${diff}-${idCounter++}`, timeMs: c.timeMs, lane: pLane, type: 'tap' });
        }
      }
      barAssignments.set(barIdx, { mask: grp.mask, lanesByPos: curPosMap });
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
