import type { BeatNote, Difficulty } from '../types.ts';
import { shapeDensity, type OffbeatBudgets } from './densityShape.ts';

export const CURRENT_CHART_VERSION = 24;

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

const BAND_HZ_EDGES: [number, number][] = [
  [43, 86],     // 0: Sub Kick
  [86, 129],    // 1: Kick Punch
  [129, 172],   // 2: Upper Kick / Bass
  [172, 258],   // 3: Bass / Snare Body
  [258, 344],   // 4: Low Melodic
  [344, 430],   // 5
  [430, 560],   // 6
  [560, 689],   // 7
  [689, 861],   // 8
  [861, 1033],  // 9
  [1033, 1249], // 10
  [1249, 1507], // 11
  [1507, 1809], // 12
  [1809, 2153], // 13
  [2153, 2541], // 14
  [2541, 3015], // 15
  [3015, 3531], // 16
  [3531, 4134], // 17
  [4134, 4823], // 18
  [4823, 5599], // 19
  [5599, 6460], // 20
  [6460, 7407], // 21
  [7407, 8441], // 22
  [8441, 9647], // 23
];
const NUM_BANDS = BAND_HZ_EDGES.length;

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
  atkRel: number;
  fluxRel: number;
  isDynamicSection: boolean;
  /** True when the note sits on a detected attack (slow, hand-played figuration), not on the grid. */
  isOnset?: boolean;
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

export interface MonoPcm {
  samples: Float32Array;
  sampleRate: number;
}

/**
 * Downmixes to mono and anti-alias decimates to ~22 kHz.
 * Kept cheap so it can run on the UI thread before handing the samples to the worker.
 */
export function prepareMonoPcm(buffer: AudioBuffer): MonoPcm {
  const origSr = buffer.sampleRate;
  const ch0 = buffer.getChannelData(0);
  const ch1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : ch0;

  const decim = origSr >= 38000 ? 2 : 1;
  const sampleRate = origSr / decim;
  const monoLen = Math.floor(ch0.length / decim);
  const samples = new Float32Array(monoLen);

  if (decim === 2) {
    for (let i = 0; i < monoLen; i++) {
      const idx = i * 2;
      const s0 = (ch0[idx] + ch1[idx]) * 0.5;
      const s1 = idx + 1 < ch0.length ? (ch0[idx + 1] + ch1[idx + 1]) * 0.5 : s0;
      samples[i] = (s0 + s1) * 0.5;
    }
  } else {
    for (let i = 0; i < monoLen; i++) {
      samples[i] = (ch0[i] + ch1[i]) * 0.5;
    }
  }

  return { samples, sampleRate };
}

export function analyzeAudioAndGenerateCharts(
  buffer: AudioBuffer,
  songId: string,
  options?: AnalyzeChartOptions
): AnalyzedAudioResult {
  const { samples, sampleRate } = prepareMonoPcm(buffer);
  return analyzeMonoPcm(samples, sampleRate, buffer.duration, songId, options);
}

/** Core analysis over pre-downmixed mono PCM (shared by the main thread and the worker). */
export function analyzeMonoPcm(
  mono: Float32Array,
  sr: number,
  durationSec: number,
  songId: string,
  options?: AnalyzeChartOptions
): AnalyzedAudioResult {
  const monoLen = mono.length;

  // Map Hz band boundaries to exact FFT bins for ANY hardware sample rate (44.1 kHz, 48 kHz, 96 kHz...)
  const hzPerBin = sr / FFT_SIZE;
  const bandEdges: [number, number][] = BAND_HZ_EDGES.map(([fLo, fHi]) => {
    const k0 = Math.max(1, Math.min(HALF_FFT - 2, Math.round(fLo / hzPerBin)));
    const k1 = Math.max(k0 + 1, Math.min(HALF_FFT - 1, Math.round(fHi / hzPerBin)));
    return [k0, k1];
  });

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
  const lowMidEnergy = new Float32Array(numFrames);
  const highWhistleEnergy = new Float32Array(numFrames);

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
    let lowMidSum = 0;
    let highWhistleSum = 0;
    for (let b = 0; b < NUM_BANDS; b++) {
      const [kStart, kEnd] = bandEdges[b];
      let magSum = 0;
      for (let k = kStart; k < kEnd; k++) {
        magSum += Math.hypot(re[k], im[k]);
      }
      // Gentle compression (6x instead of 24x) prevents quiet -25dB hi-hat hiss from inflating like loud drums
      curBands[b] = Math.log1p(6 * (magSum / (kEnd - kStart)));
      if (b >= 4 && b <= 14) midHarmonic += curBands[b];
      if (b >= 1 && b <= 10) lowMidSum += curBands[b];
      if (b >= 15 && b <= 22) highWhistleSum += curBands[b];
    }
    harmonicSustain[f] = midHarmonic / 11;
    lowMidEnergy[f] = lowMidSum / 10;
    highWhistleEnergy[f] = highWhistleSum / 8;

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

  // Smooth onset streams lightly (3-tap Hann) + sharp waveform envelope attack
  const flux = new Float32Array(numFrames);
  const drumEnv = new Float32Array(numFrames);
  const melEnv = new Float32Array(numFrames);
  const rmsAtk = new Float32Array(numFrames);
  const isHiHatFrame = new Uint8Array(numFrames);
  for (let f = 1; f < numFrames - 1; f++) {
    flux[f] = rawFlux[f - 1] * 0.2 + rawFlux[f] * 0.6 + rawFlux[f + 1] * 0.2;
    const d0 = kickFluxArr[f - 1] * 2.1 + snareFluxArr[f - 1] * 1.6;
    const d1 = kickFluxArr[f] * 2.1 + snareFluxArr[f] * 1.6;
    const d2 = kickFluxArr[f + 1] * 2.1 + snareFluxArr[f + 1] * 1.6;
    drumEnv[f] = d0 * 0.25 + d1 * 0.5 + d2 * 0.25;
    melEnv[f] = melFluxArr[f - 1] * 0.25 + melFluxArr[f] * 0.5 + melFluxArr[f + 1] * 0.25;
    if (f >= 4) {
      const preMin = Math.min(frameRms[f - 1], frameRms[f - 2], frameRms[f - 3], frameRms[f - 4]);
      rmsAtk[f] = Math.max(0, frameRms[f] - preMin);
    }
  }

  // Block-max table (~0.25s blocks) for fast O(16) local ±2s peak foreground envelope/flux lookup
  const blockFrames = Math.max(8, Math.round(frameRate * 0.25));
  const numBlocks = Math.ceil(numFrames / blockFrames);
  const blockMaxAtk = new Float32Array(numBlocks);
  const blockMaxFlux = new Float32Array(numBlocks);
  for (let b = 0; b < numBlocks; b++) {
    const f0 = b * blockFrames;
    const f1 = Math.min(numFrames, f0 + blockFrames);
    let ma = 0, mf = 0;
    for (let f = f0; f < f1; f++) {
      if (rmsAtk[f] > ma) ma = rmsAtk[f];
      if (flux[f] > mf) mf = flux[f];
    }
    blockMaxAtk[b] = ma;
    blockMaxFlux[b] = mf;
  }
  const getLocMaxAtk = (fCenter: number): number => {
    const b0 = Math.max(0, Math.floor(fCenter / blockFrames) - 7);
    const b1 = Math.min(numBlocks - 1, Math.floor(fCenter / blockFrames) + 7);
    let mx = 0;
    for (let b = b0; b <= b1; b++) if (blockMaxAtk[b] > mx) mx = blockMaxAtk[b];
    return mx;
  };
  const getLocMaxFlux = (fCenter: number): number => {
    const b0 = Math.max(0, Math.floor(fCenter / blockFrames) - 7);
    const b1 = Math.min(numBlocks - 1, Math.floor(fCenter / blockFrames) + 7);
    let mx = 0;
    for (let b = b0; b <= b1; b++) if (blockMaxFlux[b] > mx) mx = blockMaxFlux[b];
    return mx;
  };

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

  // Prefix sums for fast local mean, RMS, and timbre normalization
  const prefFlux = new Float64Array(numFrames + 1);
  const prefDrum = new Float64Array(numFrames + 1);
  const prefMel = new Float64Array(numFrames + 1);
  const prefRms = new Float64Array(numFrames + 1);
  const prefLowMid = new Float64Array(numFrames + 1);
  const prefHigh = new Float64Array(numFrames + 1);
  for (let f = 0; f < numFrames; f++) {
    prefFlux[f + 1] = prefFlux[f] + flux[f];
    prefDrum[f + 1] = prefDrum[f] + drumEnv[f];
    prefMel[f + 1] = prefMel[f] + melEnv[f];
    prefRms[f + 1] = prefRms[f] + frameRms[f];
    prefLowMid[f + 1] = prefLowMid[f] + lowMidEnergy[f];
    prefHigh[f + 1] = prefHigh[f] + highWhistleEnergy[f];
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
  const p72Rms = Math.max(0.005, sortedRms[Math.floor(numFrames * 0.72)] || 0.04);
  const p90Rms = Math.max(0.005, sortedRms[Math.floor(numFrames * 0.9)] || 0.05);
  const silenceFloor = Math.max(0.004, p90Rms * 0.048);

  // Bounded 3.6s RMS-based AGC (max 3.2x boost): lifts soft guitar/piano intros & dynamic verses cleanly WITHOUT inflating quiet breaks/hi-hats!
  const normRad = Math.max(24, Math.round(frameRate * 1.8));
  const refGainFloor = Math.max(silenceFloor * 1.5, p72Rms * 0.85);
  const fluxScale = Math.max(0.005, p90Flux * 0.36);
  const melScale = Math.max(0.004, p96Mel * 0.28);
  const normFlux = new Float32Array(numFrames);
  const normDrum = new Float32Array(numFrames);
  const normMel = new Float32Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    if (
      f >= 4 &&
      highWhistleEnergy[f] > lowMidEnergy[f] * 1.2 &&
      kickFluxArr[f] < p96Kick * 0.16 &&
      snareFluxArr[f] < p96Snare * 0.18 &&
      melFluxArr[f] < p96Mel * 0.45 &&
      rmsAtk[f] < getLocMaxAtk(f) * 0.25
    ) {
      isHiHatFrame[f] = 1;
    }
    const rmsHere = Math.max(frameRms[f], frameRms[Math.max(0, f - 1)]);
    if (rmsHere < silenceFloor) continue;
    const w0 = Math.max(0, f - normRad);
    const w1 = Math.min(numFrames, f + normRad + 1);
    const locRms = (prefRms[w1] - prefRms[w0]) / (w1 - w0);
    const agcGain = Math.min(3.2, Math.max(0.75, Math.pow(refGainFloor / Math.max(silenceFloor * 1.35, locRms), 0.75)));
    normFlux[f] = (flux[f] * agcGain) / fluxScale;
    normDrum[f] = (drumEnv[f] * agcGain) / fluxScale;
    normMel[f] = (melEnv[f] * agcGain) / melScale;
  }

  // 4. Full-Range Continuous Tempo Estimation (64–176 BPM -> 0.02 BPM + DP Beat Tracker!)
  // Uses drum-prioritized bounded-AGC onset signal for Comb + DP so quantized drums never slip to 2/3 polyrhythms
  const ds = 2;
  const oLen = Math.floor(numFrames / ds);
  const oRate = frameRate / ds; // ~86.13 Hz
  const oSignal = new Float32Array(oLen);
  const oCombSignal = new Float32Array(oLen);
  for (let i = 0; i < oLen; i++) {
    const f = i * ds;
    oSignal[i] = Math.min(4.0, normDrum[f] * 0.65 + normMel[f] * 0.25 + normFlux[f] * 0.1);
    const cRaw = Math.min(4.0, normDrum[f] * 0.82 + normFlux[f] * 0.18);
    oCombSignal[i] = cRaw > 0.35 ? Math.pow(cRaw, 1.35) : 0;
  }

  const acStart = Math.min(oLen - 1, Math.floor(oRate * 0.5));
  const acEnd = Math.min(oLen, Math.floor(oRate * 235));

  const sampleInterp = (arr: Float32Array, pos: number): number => {
    const k0 = Math.floor(pos);
    const frac = pos - k0;
    const k1 = k0 + 1;
    return k1 < arr.length ? arr[k0] * (1 - frac) + arr[k1] * frac : arr[k0] || 0;
  };

  const scoreBpmComb = (bpmCand: number): number => {
    const beatFrames = (60 / bpmCand) * oRate;
    const l1 = beatFrames;
    const l2 = beatFrames * 2;
    const l4 = beatFrames * 4;
    const lHalf = beatFrames * 0.5;
    if (l4 + 2 >= acEnd - acStart) return 0;

    let c1 = 0, c2 = 0, c4 = 0, cH = 0;
    const end = acEnd - Math.ceil(l4) - 1;
    let cnt = 0;
    const step = end - acStart > 8000 ? 2 : 1;
    for (let i = acStart; i < end; i += step) {
      const v = oCombSignal[i];
      cnt++;
      if (v <= 0) continue;
      c1 += v * sampleInterp(oCombSignal, i + l1);
      c2 += v * sampleInterp(oCombSignal, i + l2);
      c4 += v * sampleInterp(oCombSignal, i + l4);
      cH += v * sampleInterp(oCombSignal, i + lHalf);
    }

    const combNorm = Math.max(1, cnt);
    const prior = Math.exp(-0.5 * Math.pow((bpmCand - 120) / 42, 2));
    return ((c1 * 1.45 + c2 * 0.72 + c4 * 0.38 + cH * 0.16) / combNorm) * (0.72 + 0.28 * prior);
  };

  const combGrid: { bpm: number; sc: number }[] = [];
  let coarseBestBpm = 120;
  let coarseBestScore = -1;
  for (let b = 64; b <= 176; b += 0.5) {
    const sc = scoreBpmComb(b);
    combGrid.push({ bpm: b, sc });
    if (sc > coarseBestScore) {
      coarseBestScore = sc;
      coarseBestBpm = b;
    }
  }

  // Collect top distinct comb peaks; expand polyrhythms (4/3, 3/4, 1.5, 2/3) from #1 peak so weak side ripples don't spawn phantom 98 BPM traps!
  combGrid.sort((a, b) => b.sc - a.sc);
  const peakSeeds: number[] = [];
  for (const g of combGrid) {
    if (!peakSeeds.some((p) => Math.abs(p - g.bpm) < 8)) {
      peakSeeds.push(g.bpm);
      if (peakSeeds.length >= 2) break;
    }
  }

  const octaveCandidates: number[] = [];
  peakSeeds.forEach((seed, sIdx) => {
    const rels =
      sIdx === 0
        ? [seed, seed * 0.5, seed * 2, (seed * 4) / 3, (seed * 3) / 4, seed * 1.5, (seed * 2) / 3]
        : [seed, seed * 0.5, seed * 2];
    for (const c of rels) {
      if (c >= 66 && c <= 176 && !octaveCandidates.some((x) => Math.abs(x - c) < 1.5)) {
        octaveCandidates.push(c);
      }
    }
  });
  if (octaveCandidates.length === 0) octaveCandidates.push(Math.min(176, Math.max(66, coarseBestBpm)));

  // Pick top active chunks (including mid-track active chunk on long tracks > 90s so both verse and climax count!)
  const meterWindows: [number, number][] = [];
  const chunkDurMs = 14000;
  const totalDurMs = durationSec * 1000;
  const chunkScores: { startMs: number; score: number }[] = [];
  for (let sMs = 3000; sMs < totalDurMs - chunkDurMs - 1000; sMs += chunkDurMs) {
    const f0 = Math.floor((sMs / 1000) * frameRate);
    const f1 = Math.min(numFrames, Math.floor(((sMs + chunkDurMs) / 1000) * frameRate));
    if (f1 > f0 + 10) {
      const mDrum = (prefDrum[f1] - prefDrum[f0]) / (f1 - f0);
      const mLow = (prefLowMid[f1] - prefLowMid[f0]) / (f1 - f0);
      chunkScores.push({ startMs: sMs, score: mDrum * 2.5 + mLow * 0.6 });
    }
  }
  if (totalDurMs > 90000 && chunkScores.length >= 4) {
    const midChunks = chunkScores
      .filter((c) => c.startMs >= totalDurMs * 0.25 && c.startMs <= totalDurMs * 0.65)
      .sort((a, b) => b.score - a.score);
    const allSorted = [...chunkScores].sort((a, b) => b.score - a.score);
    if (midChunks.length > 0) meterWindows.push([midChunks[0].startMs, midChunks[0].startMs + chunkDurMs]);
    for (const ch of allSorted) {
      if (meterWindows.length >= 3) break;
      if (!meterWindows.some(([a]) => Math.abs(a - ch.startMs) < 1000)) {
        meterWindows.push([ch.startMs, ch.startMs + chunkDurMs]);
      }
    }
  } else {
    chunkScores.sort((a, b) => b.score - a.score);
    for (const ch of chunkScores.slice(0, 3)) {
      meterWindows.push([ch.startMs, ch.startMs + chunkDurMs]);
    }
  }
  if (meterWindows.length === 0) {
    const ms0 = Math.min(10000, totalDurMs * 0.15);
    meterWindows.push([ms0, Math.min(totalDurMs - 800, ms0 + 14000)]);
  }

  const candMetrics: { cand: number; comb: number; linContrast: number }[] = [];
  for (const baseCand of octaveCandidates) {
    let bestSubBpm = baseCand;
    let bestSubContrast = -1e9;
    for (let db = -0.35; db <= 0.36; db += 0.35) {
      const cand = baseCand + db;
      const bMs = 60000 / cand;
      for (let p = 0; p < 16; p++) {
        const phi = (p / 16) * bMs;
        const evenArr: number[] = [];
        const oddArr: number[] = [];
        const halfArr: number[] = [];
        let onSum = 0;
        let hitBeats = 0;
        let kickEven = 0;
        let kickOdd = 0;
        let cnt = 0;
        let beatIdx = 0;
        const allOn: number[] = [];
        const refStartMs = meterWindows[0][0];
        for (const [wStart, wEnd] of meterWindows) {
          const stepsToStart = Math.max(0, Math.ceil((wStart - refStartMs) / bMs));
          for (let t = refStartMs + stepsToStart * bMs + phi; t < wEnd; t += bMs) {
            const fOn = Math.round(((t - windowCenterOffsetMs) / 1000) * frameRate);
            const fHalf = Math.round(((t + bMs * 0.5 - windowCenterOffsetMs) / 1000) * frameRate);
            if (fOn < 3 || fHalf >= numFrames - 3) break;

            // Use drum-focused metric (Kick+Snare) with light melody support for drumless sections
            const dOn = Math.max(
              normDrum[fOn - 2],
              normDrum[fOn - 1],
              normDrum[fOn],
              normDrum[fOn + 1],
              normDrum[fOn + 2]
            );
            const mOn = Math.max(normMel[fOn - 1], normMel[fOn], normMel[fOn + 1]) * 0.35;
            const nOn = Math.max(dOn, mOn);
            const nHalf = Math.max(
              normDrum[fHalf - 1],
              normDrum[fHalf],
              normDrum[fHalf + 1]
            );

            allOn.push(nOn);
            if (beatIdx % 2 === 0) evenArr.push(dOn);
            else oddArr.push(dOn);
            halfArr.push(nHalf);
            onSum += nOn;
            if (nOn >= 0.72) hitBeats++;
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
        }
        if (cnt < 6 || evenArr.length < 2 || oddArr.length < 2) continue;
        allOn.sort((a, b) => a - b);
        evenArr.sort((a, b) => a - b);
        oddArr.sort((a, b) => a - b);
        halfArr.sort((a, b) => a - b);
        const p25On = allOn[Math.floor(allOn.length * 0.25)];
        const evenMed = evenArr[Math.floor(evenArr.length * 0.5)];
        const oddMed = oddArr[Math.floor(oddArr.length * 0.5)];
        const halfMed = halfArr[Math.floor(halfArr.length * 0.5)];
        const minSide = Math.min(evenMed, oddMed);
        const maxSide = Math.max(0.05, Math.max(evenMed, oddMed));
        const onMed = (evenMed + oddMed) * 0.5;
        // Double-time traps leave weak side < 0.45 * strong side; normal Kick-vs-Snare (0.5..0.95) passes unscathed!
        const minSideRatio = Math.min(1, (minSide / maxSide) / 0.52);
        // True 4/4 beats hit consistently across >=75% of beats; 4/3 or 2/3 polyrhythms fail p25On!
        const p25Consistency = Math.min(1, p25On / Math.max(0.15, onMed));
        // Half-time traps put full snares right on the +1/2 off-beat (`halfMed >= 0.76 * onMed`)!
        const halfBeatRatio = halfMed / Math.max(0.05, onMed);
        const halfPenalty = halfBeatRatio > 0.76 ? Math.max(0.42, 1 - (halfBeatRatio - 0.76) * 1.45) : 1.0;
        const hitRate = hitBeats / cnt;
        const kickAlt = Math.abs(kickEven - kickOdd) / Math.max(0.01, kickEven + kickOdd);
        const playability = Math.exp(-0.5 * Math.pow((cand - 113) / 40, 2));
        const netOn = Math.max(0, onMed * 0.55 + p25On * 0.25 + (onSum / cnt) * 0.2);
        const linC =
          netOn *
          (hitRate * hitRate) *
          (0.4 + 0.6 * minSideRatio) *
          (0.35 + 0.65 * p25Consistency) *
          (1 + 0.14 * kickAlt) *
          (0.74 + 0.26 * playability) *
          halfPenalty;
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
      const ratio = m.cand / Math.max(1, peakSeeds[0]);
      const isOctaveOrBase =
        Math.abs(ratio - 1) < 0.05 || Math.abs(ratio - 0.5) < 0.05 || Math.abs(ratio - 2) < 0.05;
      const polyPenalty = isOctaveOrBase ? 1.0 : 0.88;
      const score = ((m.comb / maxComb) * 0.34 + (m.linContrast / maxLin) * 0.66) * polyPenalty;
      if (score > winnerVal) {
        winnerVal = score;
        winnerCoarse = m.cand;
      }
    }
  }

  // Fine 0.05 BPM search (±3.2 BPM catches real intro+verse modal tempo even when chorus rushes ±3 BPM!)
  let exactBpm = winnerCoarse;
  let bestPhaseMs = 0;
  let fineBestScore = -1;
  const maxTrackMs = Math.min(durationSec * 1000 - 600, 180000);
  const searchMinBpm = options?.forcedBpm ? Math.max(50, winnerCoarse - 0.3) : Math.max(62, winnerCoarse - 3.2);
  const searchMaxBpm = options?.forcedBpm ? Math.min(240, winnerCoarse + 0.3) : Math.min(180, winnerCoarse + 3.2);

  for (let b = searchMinBpm; b <= searchMaxBpm; b += 0.05) {
    const bMs = 60000 / b;
    for (let p = 0; p < 24; p++) {
      const phi = (p / 24) * bMs;
      let sc = 0;
      let count = 0;
      for (let t = phi; t < maxTrackMs; t += bMs) {
        const f = Math.round(((t - windowCenterOffsetMs) / 1000) * frameRate);
        if (f >= 2 && f < numFrames - 2) {
          const dPeak = Math.max(normDrum[f - 1], normDrum[f], normDrum[f + 1]);
          const mPeak = Math.max(normMel[f - 1], normMel[f], normMel[f + 1]);
          sc += dPeak * 0.72 + mPeak * 0.28;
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

  // Stage-2 micro refinement at 0.02 BPM
  const fullTrackMs = Math.min(durationSec * 1000 - 600, 240000);
  const stage1Bpm = options?.forcedBpm ? options.forcedBpm : exactBpm;
  const stage1Phase = bestPhaseMs;
  let stage2Best = -1;
  const s2Start = options?.forcedBpm ? stage1Bpm : Math.max(62, stage1Bpm - 0.14);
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
          const dPeak = Math.max(normDrum[f - 1], normDrum[f], normDrum[f + 1]);
          const mPeak = Math.max(normMel[f - 1], normMel[f], normMel[f + 1]);
          sc += dPeak * 0.72 + mPeak * 0.28;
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

  const estimatedBpm = Math.round(exactBpm * 10) / 10;
  const beatMs = 60000 / exactBpm;
  const songDurMs = durationSec * 1000;

  // Local-tempo-adaptive Dynamic Programming Beat Tracker (Ellis 2007):
  // Measures local tempo in 3 overlapping windows across the song so live tempo shifts (e.g. 78 intro -> 81 climax) are never pulled off-beat!
  const periodO = (60 / exactBpm) * oRate;
  const minDO = Math.max(6, Math.round(periodO * 0.84));
  const maxDO = Math.min(oLen - 1, Math.round(periodO * 1.18));
  const localTempoAtFrame = (frameO: number): number => {
    const winFrames = Math.round(oRate * 14);
    const s0 = Math.max(0, frameO - winFrames);
    const s1 = Math.min(oLen - maxDO - 1, frameO + winFrames);
    if (s1 <= s0 + 20) return periodO;
    let bestLag = Math.round(periodO);
    let bestAc = -1;
    const minL = Math.max(6, Math.round(periodO * 0.92));
    const maxL = Math.min(oLen - 1, Math.round(periodO * 1.09));
    for (let lag = minL; lag <= maxL; lag++) {
      let ac = 0;
      for (let idx = s0; idx < s1; idx += 2) {
        ac += oCombSignal[idx] * oCombSignal[idx + lag];
      }
      if (ac > bestAc) {
        bestAc = ac;
        bestLag = lag;
      }
    }
    return bestLag * 0.55 + periodO * 0.45;
  };
  const anchorFrames = [Math.floor(oLen * 0.16), Math.floor(oLen * 0.5), Math.floor(oLen * 0.84)];
  const anchorPeriods = options?.forcedBpm ? [periodO, periodO, periodO] : anchorFrames.map(localTempoAtFrame);

  const dpScore = new Float64Array(oLen);
  const backPtr = new Int32Array(oLen);
  backPtr.fill(-1);
  const dpStiffness = options?.forcedBpm ? 290 : 210;
  const dCosts = new Float64Array(maxDO + 1);
  for (let d = minDO; d <= maxDO; d++) {
    const lr = Math.log(d / periodO);
    dCosts[d] = dpStiffness * lr * lr;
  }

  for (let i = 0; i < oLen; i++) {
    const act = oSignal[i];
    if (i < minDO) {
      dpScore[i] = act;
      continue;
    }
    // Interpolate smooth target local period for current frame position
    let targetP = periodO;
    if (!options?.forcedBpm) {
      if (i <= anchorFrames[0]) targetP = anchorPeriods[0];
      else if (i >= anchorFrames[2]) targetP = anchorPeriods[2];
      else if (i <= anchorFrames[1]) {
        const u = (i - anchorFrames[0]) / Math.max(1, anchorFrames[1] - anchorFrames[0]);
        targetP = anchorPeriods[0] * (1 - u) + anchorPeriods[1] * u;
      } else {
        const u = (i - anchorFrames[1]) / Math.max(1, anchorFrames[2] - anchorFrames[1]);
        targetP = anchorPeriods[1] * (1 - u) + anchorPeriods[2] * u;
      }
    }
    let bestPrevScore = -1e12;
    let bestPrevIdx = -1;
    const dEnd = Math.min(maxDO, i);
    for (let d = minDO; d <= dEnd; d++) {
      const prevIdx = i - d;
      const lr = Math.log(d / targetP);
      const sc = dpScore[prevIdx] - dpStiffness * lr * lr;
      if (sc > bestPrevScore) {
        bestPrevScore = sc;
        bestPrevIdx = prevIdx;
      }
    }
    dpScore[i] = act + Math.max(0, bestPrevScore);
    backPtr[i] = bestPrevIdx;
  }

  // Find final beat inside last 1.8 beats of active audio
  let endSearchF = oLen - 1;
  while (endSearchF > maxDO && frameRms[endSearchF * ds] < silenceFloor) {
    endSearchF--;
  }
  const endWinStart = Math.max(0, endSearchF - Math.round(periodO * 1.8));
  let bestEndIdx = endSearchF;
  let bestEndVal = -1e12;
  for (let i = endWinStart; i <= endSearchF; i++) {
    if (dpScore[i] > bestEndVal) {
      bestEndVal = dpScore[i];
      bestEndIdx = i;
    }
  }

  const dpFramesO: number[] = [];
  let curO = bestEndIdx;
  while (curO >= 0) {
    dpFramesO.push(curO);
    curO = backPtr[curO];
  }
  dpFramesO.reverse();

  // Extend backwards cleanly to catch opening beats (e.g. clean guitar pluck at ~250ms)
  while (dpFramesO.length > 0 && dpFramesO[0] > minDO) {
    const head = dpFramesO[0];
    let bestPrev = -1;
    let bestVal = -1e12;
    for (let d = minDO; d <= Math.min(maxDO, head); d++) {
      const pIdx = head - d;
      const val = oSignal[pIdx] - dCosts[d];
      if (val > bestVal) {
        bestVal = val;
        bestPrev = pIdx;
      }
    }
    if (bestPrev < 0 || ((bestPrev * ds) / frameRate) * 1000 + windowCenterOffsetMs < 130) break;
    dpFramesO.unshift(bestPrev);
  }

  // Measure whether track is strictly click-quantized vs live expressive tempo
  const intervalErrs: number[] = [];
  for (let i = 1; i < dpFramesO.length; i++) {
    const spanMs = ((dpFramesO[i] - dpFramesO[i - 1]) * ds / frameRate) * 1000;
    intervalErrs.push(Math.abs(spanMs - beatMs));
  }
  intervalErrs.sort((a, b) => a - b);
  const medianBeatErrMs = intervalErrs.length > 4 ? intervalErrs[Math.floor(intervalErrs.length * 0.5)] : 25;
  const isStrictQuantized = medianBeatErrMs <= 9.5;

  // Build final beatGridMs (high-precision fixed grid if quantized, or DP-refined local grid if live!)
  let beatGridMs: number[] = [];
  if (isStrictQuantized) {
    // Polish exact constant phase against normalized envelope across full song
    let bestFinePhaseScore = -1;
    const phaseStartRefine = Math.max(0, bestPhaseMs - beatMs / 12);
    const phaseEndRefine = bestPhaseMs + beatMs / 12;
    for (let p = 0; p <= 24; p++) {
      const phi = ((phaseStartRefine + ((phaseEndRefine - phaseStartRefine) * p) / 24) + beatMs) % beatMs;
      let sc = 0;
      for (let t = phi; t < songDurMs - 500; t += beatMs) {
        const f = Math.round(((t - windowCenterOffsetMs) / 1000) * frameRate);
        if (f >= 2 && f < numFrames - 2) {
          sc += Math.max(normDrum[f - 1], normDrum[f], normDrum[f + 1]) * 0.72 +
                Math.max(normMel[f - 1], normMel[f], normMel[f + 1]) * 0.28;
        }
      }
      if (sc > bestFinePhaseScore) {
        bestFinePhaseScore = sc;
        bestPhaseMs = phi;
      }
    }
    const microRadF = Math.max(1, Math.round(0.014 * frameRate));
    for (let t = bestPhaseMs; t < songDurMs - 450; t += beatMs) {
      if (t < 150) continue;
      const baseF = Math.round(((t - windowCenterOffsetMs) / 1000) * frameRate);
      let bestF = baseF;
      let bestD = -1;
      for (let f = Math.max(2, baseF - microRadF); f <= Math.min(numFrames - 3, baseF + microRadF); f++) {
        if (normFlux[f] > bestD) {
          bestD = normFlux[f];
          bestF = f;
        }
      }
      const alignedMs =
        bestD >= 1.15 ? ((bestF / frameRate) * 1000 + windowCenterOffsetMs) * 0.35 + t * 0.65 : t;
      beatGridMs.push(alignedMs);
    }
  } else {
    const refineRadF = Math.max(2, Math.round(0.022 * frameRate));
    for (let k = 0; k < dpFramesO.length; k++) {
      const baseF = dpFramesO[k] * ds;
      const baseMs = (baseF / frameRate) * 1000 + windowCenterOffsetMs;
      if (baseMs < 150 || baseMs > songDurMs - 450) continue;
      let bestF = baseF;
      let bestV = -1;
      for (let f = Math.max(2, baseF - refineRadF); f <= Math.min(numFrames - 3, baseF + refineRadF); f++) {
        const sc = normDrum[f] * 0.65 + normMel[f] * 0.25 + normFlux[f] * 0.1;
        if (sc > bestV) {
          bestV = sc;
          bestF = f;
        }
      }
      let msHere: number;
      if (bestV >= 1.05) {
        const l = flux[bestF - 1];
        const m = flux[bestF];
        const r = flux[bestF + 1];
        const den = l - 2 * m + r;
        const delta = Math.abs(den) > 1e-6 ? Math.max(-0.5, Math.min(0.5, (0.5 * (l - r)) / den)) : 0;
        const pkMs = ((bestF + delta) / frameRate) * 1000 + windowCenterOffsetMs;
        msHere = Math.round(pkMs * 0.65 + baseMs * 0.35);
      } else {
        msHere = Math.round(baseMs);
      }
      if (beatGridMs.length === 0 || msHere - beatGridMs[beatGridMs.length - 1] >= beatMs * 0.65) {
        beatGridMs.push(msHere);
      }
    }
    // 2-pass Laplacian smoothing on non-quantized DP beat intervals: preserves gradual live tempo drift while eliminating 1-beat ±25ms wobble!
    for (let pass = 0; pass < 2; pass++) {
      const nextGrid = beatGridMs.slice();
      for (let i = 1; i < beatGridMs.length - 1; i++) {
        const dPrev = beatGridMs[i] - beatGridMs[i - 1];
        const dNext = beatGridMs[i + 1] - beatGridMs[i];
        if (dPrev <= beatMs * 1.35 && dNext <= beatMs * 1.35) {
          const mid = (beatGridMs[i - 1] + beatGridMs[i + 1]) * 0.5;
          nextGrid[i] = Math.round(beatGridMs[i] * 0.52 + mid * 0.48);
        }
      }
      beatGridMs = nextGrid;
    }
  }

  if (options?.shiftHalfBeat && beatGridMs.length >= 2) {
    const shifted: number[] = [];
    for (let i = 0; i < beatGridMs.length - 1; i++) {
      shifted.push(Math.round((beatGridMs[i] + beatGridMs[i + 1]) * 0.5));
    }
    beatGridMs = shifted;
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

  // Measure 4-beat bar energy, vocal/melody, drum, RMS & low-mid timbre (distinguishes bird chirps vs real guitar/piano intros & outro fadeouts!)
  const numBars = Math.max(2, Math.ceil((beatGridMs.length + 4) / 4) + 2);
  const barEnergyArr = new Float32Array(numBars);
  const barDrumArr = new Float32Array(numBars);
  const barKickArr = new Float32Array(numBars);
  const barMelArr = new Float32Array(numBars);
  const barRmsArr = new Float32Array(numBars);
  const barLowMidArr = new Float32Array(numBars);
  const barSibRatioArr = new Float32Array(numBars);
  const barCounts = new Uint16Array(numBars);
  for (let b = 0; b < beatGridMs.length; b++) {
    const barIdx = Math.max(0, Math.min(numBars - 1, Math.floor((b - barPhase) / 4) + 1));
    const f0 = Math.max(
      0,
      Math.min(numFrames - 1, Math.round(((beatGridMs[b] - windowCenterOffsetMs) / 1000) * frameRate))
    );
    const f1 = Math.min(numFrames, f0 + Math.max(4, Math.round((beatMs / 1000) * frameRate)));
    let rmsSqSum = 0;
    let rmsLinSum = 0;
    let drumSum = 0;
    let melSum = 0;
    let lowMidSum = 0;
    let highSum = 0;
    let maxKickInBeat = 0;
    let maxFl = 0;
    for (let f = f0; f < f1; f++) {
      const rNorm = frameRms[f] / p90Rms;
      rmsSqSum += rNorm * rNorm;
      rmsLinSum += frameRms[f];
      drumSum += drumEnv[f] / p96Flux;
      melSum += normMel[f];
      lowMidSum += lowMidEnergy[f];
      highSum += highWhistleEnergy[f];
      if (kickFluxArr[f] > maxKickInBeat) maxKickInBeat = kickFluxArr[f];
      if (flux[f] > maxFl) maxFl = flux[f] / p90Flux;
    }
    const lenF = Math.max(1, f1 - f0);
    const meanPower = Math.min(1.5, rmsSqSum / lenF);
    const meanMel = Math.min(1.8, (melSum / lenF) * 0.65);
    const avgLowMid = lowMidSum / lenF;
    const avgHigh = highSum / lenF;
    barEnergyArr[barIdx] += meanPower * 0.55 + meanMel * 0.25 + Math.min(1.4, maxFl) * 0.2;
    barDrumArr[barIdx] += drumSum / lenF;
    barMelArr[barIdx] += meanMel;
    barRmsArr[barIdx] += rmsLinSum / lenF;
    barLowMidArr[barIdx] += avgLowMid;
    barSibRatioArr[barIdx] += avgHigh / Math.max(0.01, avgLowMid);
    if (maxKickInBeat > barKickArr[barIdx]) barKickArr[barIdx] = maxKickInBeat;
    barCounts[barIdx]++;
  }
  const activeBarE: number[] = [];
  const activeBarD: number[] = [];
  const activeBarK: number[] = [];
  const activeBarRms: number[] = [];
  const activeBarLowMid: number[] = [];
  for (let i = 0; i < numBars; i++) {
    if (barCounts[i] > 0) {
      barEnergyArr[i] /= barCounts[i];
      barDrumArr[i] /= barCounts[i];
      barMelArr[i] /= barCounts[i];
      barRmsArr[i] /= barCounts[i];
      barLowMidArr[i] /= barCounts[i];
      barSibRatioArr[i] /= barCounts[i];
      if (barRmsArr[i] >= silenceFloor) {
        activeBarE.push(barEnergyArr[i]);
        activeBarD.push(barDrumArr[i]);
        activeBarK.push(barKickArr[i]);
        activeBarRms.push(barRmsArr[i]);
        activeBarLowMid.push(barLowMidArr[i]);
      }
    } else {
      barEnergyArr[i] = 0.5;
    }
  }
  activeBarE.sort((a, b) => a - b);
  activeBarD.sort((a, b) => a - b);
  activeBarK.sort((a, b) => a - b);
  activeBarRms.sort((a, b) => a - b);
  activeBarLowMid.sort((a, b) => a - b);
  const p20BarEnergy =
    activeBarE.length > 0 ? activeBarE[Math.floor(activeBarE.length * 0.2)] : 0.3;
  const p38BarEnergy =
    activeBarE.length > 0 ? activeBarE[Math.floor(activeBarE.length * 0.38)] : 0.42;
  const p65BarEnergy =
    activeBarE.length > 0 ? activeBarE[Math.floor(activeBarE.length * 0.65)] : 0.65;
  const p80BarEnergy =
    activeBarE.length > 0 ? activeBarE[Math.floor(activeBarE.length * 0.8)] : 0.7;
  const p80BarDrum =
    activeBarD.length > 0 ? activeBarD[Math.floor(activeBarD.length * 0.8)] : 0.0;
  const p80BarRms =
    activeBarRms.length > 0 ? activeBarRms[Math.floor(activeBarRms.length * 0.8)] : p90Rms;
  const p80LowMid =
    activeBarLowMid.length > 0 ? activeBarLowMid[Math.floor(activeBarLowMid.length * 0.8)] : 0.1;

  // Detect first bar with genuine musical content (skips bird-chirp SFX / ambient noise, NEVER skips real guitar/piano/vocal intros!)
  const songHasDrums = p80BarDrum > 0.04;
  let firstActiveBar = 0;
  const maxIntroScanBar = Math.min(numBars - 1, 9);
  for (let i = 0; i <= maxIntroScanBar; i++) {
    if (barCounts[i] === 0) continue;
    const isAudible = barRmsArr[i] >= silenceFloor * 1.35;
    if (!isAudible) continue;
    const hasDrumPulse = songHasDrums && barDrumArr[i] >= p80BarDrum * 0.16 && barEnergyArr[i] >= p80BarEnergy * 0.16;
    const hasTonalMusic = barLowMidArr[i] >= p80LowMid * 0.16 && barSibRatioArr[i] <= 2.0 && barMelArr[i] >= 0.14;
    if (hasDrumPulse || hasTonalMusic || !songHasDrums) {
      firstActiveBar = i;
      break;
    }
  }

  // Detect last bar before trailing outro silence / fadeout (strictly checks RMS so quiet fadeout tails never spawn notes!)
  let lastActiveBar = numBars - 1;
  while (lastActiveBar > firstActiveBar) {
    if (
      barCounts[lastActiveBar] > 0 &&
      barRmsArr[lastActiveBar] >= Math.max(silenceFloor * 2.0, p80BarRms * 0.16) &&
      (barEnergyArr[lastActiveBar] >= p80BarEnergy * 0.22 ||
        (songHasDrums && barDrumArr[lastActiveBar] >= p80BarDrum * 0.2))
    ) {
      break;
    }
    lastActiveBar--;
  }

  // Adaptive Bounded-AGC Peak-First Novelty Detector (±20ms local max + valley contrast)
  const peakWinRad = Math.max(3, Math.round(0.02 * frameRate));
  const peakMeanRad = Math.max(12, Math.round(0.45 * frameRate));
  const isPeakFrame = new Uint8Array(numFrames);
  for (let f = peakWinRad + 2; f < numFrames - peakWinRad - 2; f++) {
    const val = flux[f];
    if (normFlux[f] < 0.36 && normMel[f] < 0.48) continue;
    let isMax = true;
    for (let d = 1; d <= peakWinRad; d++) {
      if (flux[f - d] > val || flux[f + d] >= val) {
        isMax = false;
        break;
      }
    }
    const melMax =
      normMel[f] >= 0.48 &&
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
      (val >= meanHere * 0.85 && val >= minNeigh * 1.28) ||
      (melMax && melEnv[f] >= ((prefMel[w1] - prefMel[w0]) / (w1 - w0)) * 1.15)
    ) {
      isPeakFrame[f] = 1;
    }
  }

  // Helper: evaluate genuine Peak-First prominence inside ±radiusMs of a tracked slot!
  const localWinRad = Math.max(10, Math.round(frameRate * 0.65));
  const evaluateSlot = (
    slotMs: number,
    radiusMs: number,
    subIndex: number,
    beatInBar: number,
    barIndex: number,
    allowRmsAtkFallback = false
  ): GridSlot | null => {
    if (slotMs < 150 || slotMs > songDurMs - 450) return null;

    const targetF = Math.round(((slotMs - windowCenterOffsetMs) / 1000) * frameRate);
    const radF = Math.max(2, Math.round((radiusMs / 1000) * frameRate));
    const fStart = Math.max(4, targetF - radF);
    const fEnd = Math.min(numFrames - 5, targetF + radF);
    if (fStart >= fEnd) return null;

    let peakF = -1;
    let peakScore = -1;
    for (let f = fStart; f <= fEnd; f++) {
      if (isPeakFrame[f]) {
        // Prefer the peak closest to the slot: on dense arpeggios a wide window also catches the
        // neighbour pluck's tail, and taking "the loudest anywhere in range" misplaces the note.
        const off = Math.abs(f - targetF) / radF;
        const sc = (normFlux[f] * 0.72 + normMel[f] * 0.28) * (1 - 0.45 * off);
        if (sc > peakScore) {
          peakScore = sc;
          peakF = f;
        }
      }
    }

    if (peakF < 0) {
      if (allowRmsAtkFallback) {
        let bestAtkF = fStart;
        for (let f = fStart + 1; f <= fEnd; f++) {
          if (rmsAtk[f] > rmsAtk[bestAtkF]) bestAtkF = f;
        }
        const locMxA = getLocMaxAtk(bestAtkF);
        if (frameRms[bestAtkF] < silenceFloor || rmsAtk[bestAtkF] < Math.max(silenceFloor * 1.2, locMxA * 0.36)) {
          return null;
        }
        peakF = bestAtkF;
      } else {
        if (subIndex !== 0) return null;
        let maxF = fStart;
        for (let f = fStart + 1; f <= fEnd; f++) {
          if (normFlux[f] > normFlux[maxF]) maxF = f;
        }
        const preMin = Math.min(flux[maxF - 2], flux[maxF - 3], flux[maxF - 4]);
        if (frameRms[maxF] < silenceFloor || flux[maxF] < preMin * 1.7 || normFlux[maxF] < 0.72) return null;
        peakF = maxF;
      }
    }

    const peakVal = flux[peakF];
    const rmsHere = frameRms[peakF];
    if (rmsHere < silenceFloor) return null;
    const rmsRatio = rmsHere / p90Rms;

    // Bounded AGC-adjusted local flux gate (strong enough to filter break pads & Beat-3 hi-hat fuzz while rescuing soft intros!)
    const w0 = Math.max(0, peakF - localWinRad);
    const w1 = Math.min(numFrames, peakF + localWinRad + 1);
    const cnt = w1 - w0;
    const localMeanFlux = (prefFlux[w1] - prefFlux[w0]) / cnt;
    const localMeanDrum = (prefDrum[w1] - prefDrum[w0]) / cnt;
    const localMeanMel = (prefMel[w1] - prefMel[w0]) / cnt;

    const locRms36 =
      (prefRms[Math.min(numFrames, peakF + normRad)] - prefRms[Math.max(0, peakF - normRad)]) /
      Math.max(1, Math.min(numFrames, peakF + normRad) - Math.max(0, peakF - normRad));
    const agc = Math.min(3.2, Math.max(0.75, Math.pow(refGainFloor / Math.max(silenceFloor * 1.35, locRms36), 0.75)));
    const scaledPeak = peakVal * agc;
    const scaledMean = localMeanFlux * agc;
    const adaptiveGate = Math.max(
      p99Flux * 0.085,
      Math.min(p99Flux * 0.22, scaledMean * 1.32 + p99Flux * 0.045)
    );
    const atkPeakPre = Math.max(rmsAtk[Math.max(0, peakF - 1)], rmsAtk[peakF], rmsAtk[Math.min(numFrames - 1, peakF + 1)]);
    const locMxAtkPre = getLocMaxAtk(peakF);
    const hasStrongWaveformStrike =
      locMxAtkPre >= Math.max(silenceFloor * 1.8, locRms36 * 0.22) &&
      atkPeakPre / Math.max(silenceFloor * 0.55, locMxAtkPre * 0.9) >= 0.38;
    const hasRealAttack =
      hasStrongWaveformStrike ||
      scaledPeak >= adaptiveGate ||
      (melEnv[peakF] * agc >= p99Mel * 0.26 && melEnv[peakF] * agc * 1.5 >= adaptiveGate);
    if (!hasRealAttack) return null;
    if (subIndex !== 0 && !hasStrongWaveformStrike && rmsHere * agc < p90Rms * 0.24 && scaledPeak < p99Flux * 0.28) return null;

    let preValley = peakVal;
    let postValley = peakVal;
    for (let d = 2; d <= 5; d++) {
      if (peakF - d >= 0 && flux[peakF - d] < preValley) preValley = flux[peakF - d];
      if (peakF + d < numFrames && flux[peakF + d] < postValley) postValley = flux[peakF + d];
    }
    const localMin = (preValley + postValley) * 0.5;
    const rawProminence = Math.max(0, peakVal - localMin * 0.7);
    const prominence =
      (rawProminence * agc) / Math.max(p90Flux * 0.14, scaledMean * 0.78 + p90Flux * 0.08);

    const energySalience =
      scaledPeak / Math.max(p90Flux * 0.18, scaledMean * 0.88 + p90Flux * 0.1);
    const salience = prominence * 0.78 + energySalience * 0.34;

    const dPeak = Math.max(drumEnv[peakF - 1], drumEnv[peakF], drumEnv[peakF + 1]) * agc;
    const mPeak = Math.max(melEnv[peakF - 1], melEnv[peakF], melEnv[peakF + 1]) * agc;
    const drumSalience = dPeak / Math.max(p90Flux * 0.14, localMeanDrum * agc * 0.85 + p90Flux * 0.08);
    const melSalience = mPeak / Math.max(p90Flux * 0.1, localMeanMel * agc * 0.85 + p90Flux * 0.06);

    const left = flux[peakF - 1];
    const right = flux[peakF + 1];
    const denom = left - 2 * peakVal + right;
    const delta =
      Math.abs(denom) > 1e-6 ? Math.max(-0.5, Math.min(0.5, (0.5 * (left - right)) / denom)) : 0;
    const exactPeakMs = ((peakF + delta) / frameRate) * 1000 + windowCenterOffsetMs;
    const peakWeight = isStrictQuantized ? 0.3 : 0.6;
    const rawSnap = Math.round(slotMs * (1 - peakWeight) + exactPeakMs * peakWeight);
    const snappedMs = Math.max(slotMs - radiusMs, Math.min(slotMs + radiusMs, rawSnap));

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

    const atkPeak = Math.max(
      rmsAtk[Math.max(0, peakF - 2)],
      rmsAtk[Math.max(0, peakF - 1)],
      rmsAtk[peakF],
      rmsAtk[Math.min(numFrames - 1, peakF + 1)],
      rmsAtk[Math.min(numFrames - 1, peakF + 2)]
    );
    const locMxAtk = getLocMaxAtk(peakF);
    const locMxFlux = getLocMaxFlux(peakF);
    const atkRel = atkPeak / Math.max(silenceFloor * 0.55, locMxAtk * 0.9);
    const fluxRel = peakVal / Math.max(fluxScale * 0.25, locMxFlux * 0.9);
    const isDynamicSection = locMxAtk >= Math.max(silenceFloor * 1.8, locRms36 * 0.22);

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
      atkRel,
      fluxRel,
      isDynamicSection,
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
    // Slow ballads (Dream On, 78 BPM) phrase the figuration as 16th-note arpeggios: the plucks
    // sit inside the beat, not only on it. Every difficulty needs those slots or the chart skips
    // half of the riff and the player taps plucks the game never asks for.
    const slowSong = beatMs >= 560;

    const bundles: BeatBundle[] = [];
    const secPosSums = new Map<number, Float32Array>();
    const secPosCounts = new Map<number, Uint16Array>();
    const allProms: number[] = [];
    // Rolling pool of attack strengths used as the local floor. A single loud hit (kick, crash)
    // must not inflate the threshold and swallow the soft plucks of the same figuration.
    const recentOnsetScores: number[] = [];
    const localOnsetFloor = (): number => {
      if (recentOnsetScores.length < 6) return 0.8;
      const sorted = [...recentOnsetScores].sort((a, c) => a - c);
      return Math.max(0.8, sorted[Math.floor(sorted.length * 0.35)] * 0.5);
    };

    for (let b = 0; b < beatGridMs.length - 1; b++) {
      const b0 = beatGridMs[b];
      const b1 = beatGridMs[b + 1];
      const span = b1 - b0;
      if (span < 200 || span > 1200) continue;

      const beatInBar = (b - barPhase + 4000) % 4;
      const barIndex = Math.max(0, Math.min(numBars - 1, Math.floor((b - barPhase) / 4) + 1));
      if (barIndex < firstActiveBar || barIndex > lastActiveBar) continue;

      // Bar energy decides whether this beat belongs to a quiet, hand-played figuration (intro,
      // verse) or to a loud section where the grid path already models drums/chorus hits well.
      const barEnergy = barIndex < barEnergyArr.length ? barEnergyArr[barIndex] : 0.5;
      const arpeggioBar = slowSong && barEnergy < p65BarEnergy;

      const qRad = Math.min(38, Math.round(span * 0.14));
      const eRad = Math.min(28, Math.round(span * 0.12));
      const sRad = Math.min(18, Math.round(span * 0.08));
      const tRad = Math.min(18, Math.round(span * 0.08));
      const sQuarter = evaluateSlot(b0, qRad, 0, beatInBar, barIndex);
      const sEighth = evaluateSlot(b0 + span * 0.5, eRad, 2, beatInBar, barIndex);
      const s16a = diff === 'merciless' ? evaluateSlot(b0 + span * 0.25, sRad, 1, beatInBar, barIndex) : null;
      const s16b = diff === 'merciless' ? evaluateSlot(b0 + span * 0.75, sRad, 3, beatInBar, barIndex) : null;
      const sTripA = diff === 'merciless' ? evaluateSlot(b0 + span / 3, tRad, 4, beatInBar, barIndex) : null;
      const sTripB = diff === 'merciless' ? evaluateSlot(b0 + (2 * span) / 3, tRad, 5, beatInBar, barIndex) : null;

      // ---- Onset-driven charting for quiet slow sections -----------------------------------
      // A ballad's figuration is *played*, not metronomic: the plucks land 20-60ms off any grid
      // slot and the figure has rests. Charting the grid invents notes where nothing was played
      // and drops plucks that sit between slots. In quiet slow bars the notes *are* the detected
      // attacks; the beat grid only gives them a bar/beat home for lanes and holds.
      const onsetSlots: GridSlot[] = [];
      if (arpeggioBar) {
        const cands: { ms: number; sc: number }[] = [];
        const fBeatStart = Math.max(4, Math.round(((b0 - windowCenterOffsetMs) / 1000) * frameRate));
        const fBeatEnd = Math.min(
          numFrames - 5,
          Math.round(((b1 - windowCenterOffsetMs) / 1000) * frameRate) - 1
        );
        for (let f = fBeatStart; f <= fBeatEnd; f++) {
          const msHere = Math.round((f / frameRate) * 1000 + windowCenterOffsetMs);
          if (msHere < 150 || msHere > songDurMs - 450) continue;
          if (frameRms[f] < silenceFloor || isHiHatFrame[f]) continue;
          if (!isPeakFrame[f]) continue;
          const locMxAtk = getLocMaxAtk(f);
          const atkHere = Math.max(rmsAtk[f - 1], rmsAtk[f], rmsAtk[f + 1]);
          const atkR = atkHere / Math.max(silenceFloor * 0.55, locMxAtk * 0.9);
          // A new note always lifts the waveform; a ringing chord only decays (a legato pitch
          // slide inside a sustained chord is not a pluck the player can tap).
          const preMin = Math.min(frameRms[f - 1], frameRms[f - 2], frameRms[f - 3], frameRms[f - 4]);
          const rmsRise = frameRms[f] / Math.max(1e-9, preMin);
          if (rmsRise < 1.06) continue;
          // A pluck is either a real waveform strike or a clear tonal entry. A ringing chord
          // decay is neither, which is what keeps the chart free of "notes where nothing plays".
          if (atkR < 0.3 && normFlux[f] < 0.9 && normMel[f] < 3) continue;
          cands.push({ ms: msHere, sc: normFlux[f] * 0.6 + normMel[f] * 0.2 + atkR * 0.6 });
        }
        // One attack per ~16th: merge duplicates a few ms apart, keeping the strongest.
        cands.sort((a, c) => a.ms - c.ms);
        const merged: { ms: number; sc: number }[] = [];
        for (const c of cands) {
          const near = merged.findIndex((k) => Math.abs(k.ms - c.ms) < 95);
          if (near >= 0) {
            if (c.sc > merged[near].sc) merged[near] = c;
            continue;
          }
          merged.push(c);
        }
        // Each difficulty takes a bigger slice of the same figure instead of a different figure.
        // Strength decides *which* attacks survive, but never against the loudest hit of the beat
        // (a single crash in a quiet arpeggio would otherwise erase the whole riff): the floor is
        // the recent local attack level, and a minimum spacing keeps double-detections apart.
        const floor = localOnsetFloor();
        for (const m of merged) recentOnsetScores.push(m.sc);
        if (recentOnsetScores.length > 48) recentOnsetScores.splice(0, recentOnsetScores.length - 48);
        const limit = diff === 'normal' ? 2 : diff === 'hard' ? 4 : 6;
        const byStrength = merged.filter((m) => m.sc >= floor).sort((a, c) => c.sc - a.sc);
        const picked: { ms: number; sc: number }[] = [];
        for (const cand of byStrength) {
          if (picked.length >= limit) break;
          if (picked.some((p) => Math.abs(p.ms - cand.ms) < 115)) continue;
          picked.push(cand);
        }
        picked.sort((a, c) => a.ms - c.ms);
        for (const k of picked) {
          const frac = Math.max(0, Math.min(0.999, (k.ms - b0) / span));
          const sub = frac < 0.125 ? 0 : frac < 0.375 ? 1 : frac < 0.625 ? 2 : frac < 0.875 ? 3 : 0;
          const slot = evaluateSlot(k.ms, 14, sub, beatInBar, barIndex, true);
          if (!slot) continue;
          slot.isOnset = true;
          onsetSlots.push(slot);
        }
        // The thumb on the beat is the metronome of a ballad: never leave a beat empty just
        // because its attack was too soft for the onset detector.
        if (!onsetSlots.some((s) => Math.abs(s.timeMs - b0) <= 90) && sQuarter && sQuarter.prominence >= 0.55) {
          onsetSlots.push(sQuarter);
        }
        onsetSlots.sort((a, c) => a.timeMs - c.timeMs);
      }

      const straightScore = (s16a?.prominence ?? 0) + (s16b?.prominence ?? 0);
      const tripletScore = (sTripA?.prominence ?? 0) + (sTripB?.prominence ?? 0);
      // Only allow triplet-substitution in chorus where sTripA/B are eligible; never discard sEighth in verses/intros!
      const useTriplet =
        diff === 'merciless' &&
        barEnergy >= p65BarEnergy &&
        tripletScore > straightScore * 1.28 &&
        tripletScore > 2.2;

      const allSlots: (GridSlot | null)[] = arpeggioBar
        ? onsetSlots
        : diff === 'normal'
        ? [sQuarter, sEighth]
        : useTriplet
        ? [sQuarter, sTripA, sTripB]
        : [sQuarter, s16a, sEighth, s16b];

      // For Merciless: capture up to 2 loud swung / syncopated foreground strikes per beat (e.g. off-grid guitar double-plucks) missed by fixed sub-windows!
      if (diff === 'merciless' && !arpeggioBar && !useTriplet && span >= 480) {
        const fBeatStart = Math.max(4, Math.round(((b0 + 95 - windowCenterOffsetMs) / 1000) * frameRate));
        const fBeatEnd = Math.min(numFrames - 5, Math.round(((b1 - 95 - windowCenterOffsetMs) / 1000) * frameRate));
        const existingTimes = allSlots.filter((x): x is GridSlot => x !== null).map((x) => x.timeMs);
        const candidates: { f: number; ms: number; sc: number }[] = [];
        for (let f = fBeatStart; f <= fBeatEnd; f++) {
          const msHere = Math.round((f / frameRate) * 1000 + windowCenterOffsetMs);
          if (msHere < 150 || msHere > songDurMs - 450) continue;
          if (existingTimes.some((t) => Math.abs(t - msHere) < 98)) continue;
          const locMxAtk = getLocMaxAtk(f);
          const atkHere = Math.max(rmsAtk[f - 1], rmsAtk[f], rmsAtk[f + 1]);
          const atkR = atkHere / Math.max(silenceFloor * 0.55, locMxAtk * 0.9);
          if (isHiHatFrame[f] && atkR < 0.34) continue;
          const isAtkMax =
            rmsAtk[f] >= rmsAtk[f - 1] &&
            rmsAtk[f] >= rmsAtk[f + 1] &&
            rmsAtk[f] >= silenceFloor * 1.4 &&
            atkR >= 0.38;
          const isFluxPeak = isPeakFrame[f] && atkR >= 0.38 && normFlux[f] >= 0.85;
          if (isAtkMax || isFluxPeak) {
            candidates.push({ f, ms: msHere, sc: atkR + normFlux[f] * 0.3 });
          }
        }
        candidates.sort((a, b) => b.sc - a.sc);
        const pickedMs: number[] = [];
        for (const cand of candidates) {
          if (pickedMs.length >= 2) break;
          if (pickedMs.some((m) => Math.abs(m - cand.ms) < 102)) continue;
          const extraSlot = evaluateSlot(
            cand.ms,
            14,
            cand.ms < b0 + span * 0.5 ? 1 : 3,
            beatInBar,
            barIndex,
            true
          );
          if (extraSlot && extraSlot.atkRel >= 0.38) {
            allSlots.push(extraSlot);
            pickedMs.push(extraSlot.timeMs);
          }
        }
        if (pickedMs.length > 0) {
          allSlots.sort((a, b) => (a?.timeMs ?? 1e9) - (b?.timeMs ?? 1e9));
        }
      }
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

    // Consistent 4-bar groove acceptance starting cleanly from firstActiveBar (supports melodic intros without skipping!)
    const chosen: GridSlot[] = [];
    // A ballad's arpeggio lives on the 16th grid, so the anti-clutter gap must fit inside it —
    // otherwise the snap jitter makes every other 16th collide with its predecessor and vanish.
    const minGapMs = slowSong
      ? diff === 'normal'
        ? Math.max(150, beatMs * 0.2)
        : diff === 'hard'
        ? Math.max(110, beatMs * 0.14)
        : Math.max(95, beatMs * 0.12)
      : diff === 'normal'
      ? Math.max(240, beatMs * 0.42)
      : diff === 'hard'
      ? Math.max(145, beatMs * 0.25)
      : Math.max(100, Math.min(108, beatMs * 0.14));
    let lastTimeMs = 0;

    for (const bun of bundles) {
      const hasEighthHit = (bun.sEighth?.prominence ?? 0) >= 0.62;
      const barE = bun.barEnergy;
      // Percentile split adapts automatically to any song's mastering dynamic range (bottom 38% verse vs top 35% chorus!)
      const isQuietSection = barE < p38BarEnergy;
      const isChorusSection = barE >= p65BarEnergy;
      const secBias = isQuietSection ? 0.08 : isChorusSection ? -0.05 : 0.03;

      for (const slot of bun.allSlots) {
        if (!slot) continue;
        if (slot.timeMs - lastTimeMs < minGapMs) continue;
        if (slot.timeMs > songDurMs - 7000 && frameRms[slot.frameIdx] < Math.max(silenceFloor * 2.0, p90Rms * 0.18)) continue;

        // Attacks in a quiet slow section were already filtered and ranked by their own strength
        // (see the onset block); the grid gates below would only re-reject the soft plucks.
        if (slot.isOnset) {
          chosen.push(slot);
          lastTimeMs = slot.timeMs;
          continue;
        }

        const isStrongMelEntry =
          normMel[slot.frameIdx] >= 10.0 && slot.melSalience >= 1.45 && slot.prominence >= 0.48;
        const isStrongFg = slot.isDynamicSection
          ? slot.atkRel >= 0.38 || isStrongMelEntry
          : slot.atkRel >= 0.36 || (slot.fluxRel >= 0.54 && slot.prominence >= 0.72) || slot.drumSalience >= 1.25;
        // Fingerpicked / legato material (ballad intros) barely dips the waveform envelope, so a
        // pure transient test rejects valid plucks and the player taps notes the chart threw away.
        // In slow songs a clear tonal entry counts as a foreground attack too.
        const isMelodicPluck =
          slowSong && !isChorusSection && slot.melSalience >= 1.2 && slot.prominence >= 1.2;
        // Reject faint sustain-decay rings / ghost bleed: dynamic sections require crisp waveform attack OR strong tonal note entry
        const hasRealFgAttack =
          isMelodicPluck ||
          (slot.isDynamicSection
            ? slot.atkRel >= 0.34 || (normMel[slot.frameIdx] >= 8.2 && slot.melSalience >= 1.25)
            : slot.atkRel >= 0.27 || slot.fluxRel >= 0.42 || slot.drumSalience >= 0.96);

        // Prevent lonely orphaned 16th notes UNLESS it is a genuine loud syncopated double-hit
        if (slot.subIndex === 1 && !(bun.sQuarter && bun.sEighth) && !isStrongFg) continue;
        if (slot.subIndex === 3 && !bun.sEighth && !isStrongFg) continue;

        const secIdx = Math.floor(slot.barIndex / 4);
        const p = slotPosInBar(slot);
        const pSum = secPosSums.get(secIdx)?.[p] ?? slot.prominence;
        const pCnt = secPosCounts.get(secIdx)?.[p] ?? 1;
        const secProm = pCnt > 0 ? pSum / pCnt : slot.prominence;
        const blendedProm = slot.prominence * 0.68 + secProm * 0.32;

        let keep: boolean;
        if (slot.subIndex === 0) {
          if (diff === 'normal') {
            keep =
              hasRealFgAttack &&
              (slot.beatInBar === 0 || slot.beatInBar === 2
                ? blendedProm >= 0.36 + secBias * 0.5 || slot.drumSalience >= 0.78 || slot.melSalience >= 0.86
                : blendedProm >= (isQuietSection ? 0.44 : 0.4) || slot.drumSalience >= 0.84 || slot.melSalience >= 0.92);
          } else if (diff === 'hard') {
            keep =
              hasRealFgAttack &&
              (blendedProm >= 0.34 + secBias || slot.drumSalience >= 0.84 || slot.melSalience >= 0.9);
          } else {
            keep =
              hasRealFgAttack &&
              (blendedProm >= 0.32 + secBias * 0.5 || slot.drumSalience >= 0.82 || slot.melSalience >= 0.88);
          }
        } else if (slot.subIndex === 2) {
          if (diff === 'normal') {
            // Slow melodic intros/verses (<= ~107 BPM) expose clear 8th-note guitar/piano
            // figures: chart them, otherwise the player taps notes the chart skipped.
            keep =
              hasRealFgAttack &&
              (isChorusSection
                ? normFlux[slot.frameIdx] >= 1.85 &&
                  slot.rmsRatio >= 0.42 &&
                  blendedProm >= Math.max(p75Prom * 1.15, 1.1)
                : slowSong &&
                  slot.prominence >= (isQuietSection ? 0.8 : 0.72) &&
                  (slot.melSalience >= 1.02 || slot.drumSalience >= 0.95));
          } else if (diff === 'hard') {
            if (isChorusSection) {
              keep =
                hasRealFgAttack &&
                (blendedProm >= 0.7 ||
                  (slot.melSalience >= 1.24 && slot.prominence >= 0.56) ||
                  (slot.drumSalience >= 1.28 && slot.prominence >= 0.56));
            } else {
              keep =
                hasRealFgAttack &&
                slot.prominence >= (isQuietSection ? 0.8 : 0.72) &&
                (slot.melSalience >= 1.14 || slot.drumSalience >= 1.2);
            }
          } else {
            // Merciless: drop weak sustain rings cleanly, keep all crisp melodic/drum 8ths!
            if (isChorusSection) {
              keep =
                hasRealFgAttack &&
                (blendedProm >= 0.5 ||
                  (slot.melSalience >= 1.04 && slot.prominence >= 0.44) ||
                  (slot.drumSalience >= 1.08 && slot.prominence >= 0.44));
            } else {
              keep =
                hasRealFgAttack &&
                (isStrongFg ||
                  (slot.prominence >= (isQuietSection ? 0.7 : 0.64) &&
                    (slot.melSalience >= 1.06 || slot.drumSalience >= 1.1)));
            }
          }
        } else {
          // 1/16, triplet or off-grid syncopated hit: chorus fills, or the inner plucks of a
          // ballad arpeggio (a rolled chord puts 2-4 attacks inside every beat).
          if (isChorusSection) {
            keep =
              hasRealFgAttack &&
              (hasEighthHit || slot.subIndex === 3) &&
              slot.prominence >= 0.76 &&
              blendedProm >= 0.72 &&
              slot.rmsRatio >= 0.28;
          } else if (slowSong && (slot.subIndex === 1 || slot.subIndex === 3)) {
            // Each difficulty takes a different share of the arpeggio instead of dropping it.
            const innerGate = diff === 'normal' ? 0.66 : diff === 'hard' ? 0.5 : 0.4;
            keep =
              hasRealFgAttack &&
              slot.prominence >= innerGate &&
              !isHiHatFrame[slot.frameIdx];
          } else {
            keep =
              hasRealFgAttack &&
              slot.atkRel >= 0.38 &&
              slot.prominence >= 0.42 &&
              !isHiHatFrame[slot.frameIdx];
          }
        }

        if (keep) {
          chosen.push(slot);
          lastTimeMs = slot.timeMs;
        }
      }
    }

    // ==================== PULSE-PRESERVING DENSITY (v20/v22) ====================
    // A melodic intro (e.g. the 78 BPM guitar/piano figure of Dream On) must be charted:
    // pruning whole bars there starves the intro and stretches the survivors into holds,
    // so tapping along "does nothing". Instead, never drop the quarter-note pulse: only
    // ration the offbeats (8ths/16ths) by the bar's energy tier, keeping the loudest ones.
    //
    // Slow songs are the exception: their figuration *is* the 8th/16th-note pulse (fingerpicked
    // guitar arpeggios), so a quiet-tier budget silently eats a quarter of the riff and the
    // player keeps tapping notes that were thrown away. There the offbeats are the melody, not
    // decoration: the per-slot attack gates already reject sustain rings, so do not ration them.
    const budgets: Record<Difficulty, OffbeatBudgets> = slowSong
      ? {
          normal: [10, 10, 10, 10],
          hard: [12, 12, 12, 12],
          merciless: [12, 12, 12, 12],
        }
      : {
          normal: [3, 3, 3, 4],
          hard: [2, 3, 4, 5],
          merciless: [3, 4, 5, 6],
        };
    const barTier = (barIndex: number): 0 | 1 | 2 | 3 => {
      const here = barEnergyArr[barIndex] ?? 0.5;
      const smooth =
        (here * 2 +
          (barEnergyArr[barIndex - 1] ?? here) +
          (barEnergyArr[barIndex + 1] ?? here)) /
        4;
      if (smooth < p20BarEnergy) return 0;
      if (smooth < p38BarEnergy) return 1;
      if (smooth < p65BarEnergy) return 2;
      return 3;
    };
    const shaped = shapeDensity(chosen, barTier, budgets[diff]);
    chosen.length = 0;
    chosen.push(...shaped);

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
