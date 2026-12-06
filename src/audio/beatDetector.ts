import type { BeatNote, Difficulty } from '../types.ts';

export const CURRENT_CHART_VERSION = 8;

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
 * Auto-Beatmap v8 ("4-Bar Motif Consensus + Repeatable Phrase Echo + Musical Contour"):
 * 1. Uses 512-pt SuperFlux across 24 perceptual bands to separate Kick, Snare, and Vocal/Lead transients.
 * 2. Unbiased continuous tempo detection (0.02 BPM refinement over up to 240s) eliminates late-song drift.
 * 3. Detects real intro beat/hook start & outro fadeout cutoff (skipping drumless SFX/ambient intros like Move Your Feet).
 * 4. Computes 4-bar rhythmic consensus at every 16th position so repeating chorus grooves lock cleanly without jitter.
 * 5. Choreographs 4 columns via 2-bar/4-bar Phrase Echo motifs, section-normalized melodic pitch staircases,
 *    and natural 2-hit double-taps on repeated vocal/drum notes instead of random lane scattering.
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

  // Octave / Half-time check: compare coarseBestBpm vs /2 and *2 if inside [82, 176]
  const octaveCandidates = [coarseBestBpm];
  if (coarseBestBpm * 0.5 >= 82) octaveCandidates.push(coarseBestBpm * 0.5);
  if (coarseBestBpm * 2 <= 176) octaveCandidates.push(coarseBestBpm * 2);

  // Pick candidate with strongest Kick/Snare beat alternation & score
  let winnerCoarse = coarseBestBpm;
  let winnerVal = -1;
  for (const cand of octaveCandidates) {
    const comb = scoreBpmComb(cand);
    // Slight bias toward natural 92–154 BPM playing tempo
    const playability = Math.exp(-0.5 * Math.pow((cand - 122) / 34, 2));
    const v = comb * (0.72 + 0.28 * playability);
    if (v > winnerVal) {
      winnerVal = v;
      winnerCoarse = cand;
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

  // 6. Build Musical Charts with 4-Bar Groove Consensus + Phrase Motif Echo!
  const slotPosInBar = (s: GridSlot): number =>
    s.beatInBar * 4 + (s.subIndex <= 3 ? s.subIndex : s.subIndex === 4 ? 1 : 3);

  const buildDifficultyChart = (diff: Difficulty): BeatNote[] => {
    interface BeatBundle {
      beatSlots: (GridSlot | null)[];
    }
    const bundles: BeatBundle[] = [];
    const secPosSums = new Map<number, Float32Array>();
    const secPosCounts = new Map<number, Uint16Array>();
    const secPitches = new Map<number, number[]>();

    for (let b = 0; b < beatGridMs.length - 1; b++) {
      const b0 = beatGridMs[b];
      const b1 = beatGridMs[b + 1];
      const span = b1 - b0;
      if (span < 220 || span > 900) continue;

      const beatInBar = (b - barPhase + 4000) % 4;
      const barIndex = Math.max(0, Math.min(numBars - 1, Math.floor((b - barPhase) / 4) + 1));
      if (barIndex < firstActiveBar || barIndex > lastActiveBar) continue;

      const sQuarter = evaluateSlot(b0, 26, 0, beatInBar, barIndex);
      const sEighth = evaluateSlot(b0 + span * 0.5, 22, 2, beatInBar, barIndex);
      const s16a = diff !== 'normal' ? evaluateSlot(b0 + span * 0.25, 16, 1, beatInBar, barIndex) : null;
      const s16b = diff !== 'normal' ? evaluateSlot(b0 + span * 0.75, 16, 3, beatInBar, barIndex) : null;
      const sTripA = diff === 'merciless' ? evaluateSlot(b0 + span / 3, 15, 4, beatInBar, barIndex) : null;
      const sTripB = diff === 'merciless' ? evaluateSlot(b0 + (2 * span) / 3, 15, 5, beatInBar, barIndex) : null;

      const straightScore = (s16a?.salience ?? 0) + (s16b?.salience ?? 0);
      const tripletScore = (sTripA?.salience ?? 0) + (sTripB?.salience ?? 0);
      const useTriplet = tripletScore > straightScore * 1.28 && tripletScore > 2.2;

      const beatSlots: (GridSlot | null)[] =
        diff === 'normal'
          ? [sQuarter, sEighth]
          : useTriplet
          ? [sQuarter, sTripA, sTripB]
          : [sQuarter, s16a, sEighth, s16b];

      bundles.push({ beatSlots });

      const secIdx = Math.floor(barIndex / 4);
      let sums = secPosSums.get(secIdx);
      let cnts = secPosCounts.get(secIdx);
      let pitches = secPitches.get(secIdx);
      if (!sums) {
        sums = new Float32Array(16);
        cnts = new Uint16Array(16);
        pitches = [];
        secPosSums.set(secIdx, sums);
        secPosCounts.set(secIdx, cnts);
        secPitches.set(secIdx, pitches);
      }
      for (const s of beatSlots) {
        if (!s) continue;
        const p = slotPosInBar(s);
        sums[p] += s.salience;
        cnts![p]++;
        pitches!.push(s.melodyPitch);
      }
    }

    // Compute per-4-bar pitch bounds so vocal/lead phrases map smoothly across all 4 columns
    const secPitchBounds = new Map<number, { min: number; max: number }>();
    for (const [secIdx, arr] of secPitches.entries()) {
      if (arr.length < 4) {
        secPitchBounds.set(secIdx, { min: 0.25, max: 0.75 });
      } else {
        arr.sort((a, b) => a - b);
        const lo = arr[Math.floor(arr.length * 0.12)];
        const hi = Math.max(lo + 0.08, arr[Math.floor(arr.length * 0.88)]);
        secPitchBounds.set(secIdx, { min: lo, max: hi });
      }
    }

    const chosen: GridSlot[] = [];
    const minGapMs =
      diff === 'normal'
        ? Math.max(225, beatMs * 0.43)
        : diff === 'hard'
        ? Math.max(135, beatMs * 0.23)
        : Math.max(88, beatMs * 0.21);

    let lastTimeMs = 600;
    let grooveEntered = firstActiveBar === 0 && !songHasDrums;

    for (const bundle of bundles) {
      for (const slot of bundle.beatSlots) {
        if (!slot) continue;
        if (slot.timeMs - lastTimeMs < minGapMs) continue;

        // Inside firstActiveBar, wait for the actual beat/kick drop before emitting the first note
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

        // Prevent reverb/fadeout notes in trailing outro seconds
        if (slot.timeMs > songDurMs - 4000 && slot.rmsRatio < 0.22 && slot.drumSalience < 0.7) {
          continue;
        }

        const secIdx = Math.floor(slot.barIndex / 4);
        const p = slotPosInBar(slot);
        const pSum = secPosSums.get(secIdx)?.[p] ?? slot.salience;
        const pCnt = secPosCounts.get(secIdx)?.[p] ?? 1;
        const sectionPosSal = pCnt > 0 ? pSum / pCnt : slot.salience;
        // Repeating groove consensus keeps identical rhythmic positions steady across chorus bars
        const rhythmicSalience = slot.salience * 0.72 + sectionPosSal * 0.32;

        // Quiet breakdown / verse sections demand cleaner transients; dense choruses reward punch!
        const isQuietSection = slot.barEnergy < 0.44;
        const isChorusSection = slot.barEnergy >= 0.68;
        const secBias = isQuietSection ? 0.22 : isChorusSection ? -0.06 : 0;

        let accept = false;
        if (slot.subIndex === 0) {
          if (diff === 'normal') {
            accept =
              slot.beatInBar === 0 || slot.beatInBar === 2
                ? slot.prominence >= 0.34 + secBias && (rhythmicSalience >= 0.7 + secBias || slot.drumSalience >= 0.85)
                : slot.prominence >= 0.58 + secBias && (rhythmicSalience >= 0.94 + secBias || slot.drumSalience >= 0.98);
          } else if (diff === 'hard') {
            accept =
              slot.prominence >= 0.28 + secBias * 0.8 &&
              (rhythmicSalience >= 0.64 + secBias || slot.drumSalience >= 0.78 || slot.melSalience >= 0.9);
          } else {
            accept =
              slot.prominence >= 0.24 + secBias * 0.6 &&
              (rhythmicSalience >= 0.54 + secBias || slot.drumSalience >= 0.68 || slot.melSalience >= 0.78);
          }
        } else if (slot.subIndex === 2) {
          // 8th-note upbeat ("&"): only when an audible transient prominence exists!
          if (diff === 'normal') {
            accept =
              isChorusSection &&
              slot.prominence >= 0.92 &&
              rhythmicSalience >= 1.48 &&
              (slot.beatInBar === 1 || slot.beatInBar === 3) &&
              (slot.melSalience >= 1.4 || slot.drumSalience >= 1.4) &&
              slot.rmsRatio >= 0.42;
          } else if (diff === 'hard') {
            accept =
              slot.prominence >= 0.48 + secBias &&
              (rhythmicSalience >= 0.88 + secBias || slot.melSalience >= 1.02 || slot.drumSalience >= 1.0);
          } else {
            accept =
              slot.prominence >= 0.34 + secBias * 0.8 &&
              (rhythmicSalience >= 0.66 + secBias || slot.melSalience >= 0.78 || slot.drumSalience >= 0.76);
          }
        } else {
          // 16th-note or Triplet subdivisions: strictly require sharp prominence on top of groove!
          if (isQuietSection && diff === 'hard') {
            accept = false;
          } else if (diff === 'hard') {
            accept =
              slot.prominence >= 0.78 &&
              rhythmicSalience >= 1.24 &&
              (slot.drumSalience >= 1.22 || slot.melSalience >= 1.3) &&
              slot.rmsRatio >= 0.4;
          } else if (diff === 'merciless') {
            accept =
              slot.prominence >= (isQuietSection ? 0.86 : 0.56) &&
              (rhythmicSalience >= 0.94 + secBias || slot.drumSalience >= 0.98 || slot.melSalience >= 1.04) &&
              slot.rmsRatio >= 0.24;
          }
        }

        if (accept) {
          chosen.push(slot);
          lastTimeMs = slot.timeMs;
        }
      }
    }

    // ==================== COHESIVE MOTIF + CONTOUR 4-COLUMN CHOREOGRAPHER ====================
    const notes: BeatNote[] = [];
    let idCounter = 1;
    let prevLane: 0 | 1 | 2 | 3 = 0;
    let prevHand: 0 | 1 = 0;
    let prevRole: OnsetRole = 'kick';
    let sameLaneStreak = 0;
    let lastLeftLane: 0 | 1 = 0;
    let lastRightLane: 2 | 3 = 3;
    let prevPitch = chosen.length > 0 ? chosen[0].melodyPitch : 0.5;
    let prevRelPitch = 0.5;
    let melDir: -1 | 1 = 1;
    const colCounts = [0, 0, 0, 0];
    let lastShiftMs = 6000;
    let lastTheurgyMs = 10000;

    // Remember column choreography per bar & 16th-slot so repeating hooks lock into recognizable motifs!
    const barPatterns = new Map<number, Map<number, { lane: 0 | 1 | 2 | 3; pitch: number }>>();

    for (let idx = 0; idx < chosen.length; idx++) {
      const c = chosen[idx];
      const prevTime = idx > 0 ? chosen[idx - 1].timeMs : 0;
      const nextTime = idx + 1 < chosen.length ? chosen[idx + 1].timeMs : c.timeMs + 2000;
      const dtPrev = c.timeMs - prevTime;
      const dtNext = nextTime - c.timeMs;

      const secIdx = Math.floor(c.barIndex / 4);
      const pBounds = secPitchBounds.get(secIdx) || { min: 0.25, max: 0.75 };
      const relPitch = Math.min(1, Math.max(0, (c.melodyPitch - pBounds.min) / (pBounds.max - pBounds.min)));
      const dPitch = c.melodyPitch - prevPitch;
      const dRelPitch = relPitch - prevRelPitch;
      prevPitch = c.melodyPitch;
      prevRelPitch = relPitch;

      const posInBar = slotPosInBar(c);
      const grooveAnchor: 0 | 1 = (Math.floor(c.barIndex / 2) % 2) as 0 | 1;
      const canDoubleTapSameLane = dtPrev >= 225 && sameLaneStreak < 2;

      let lane: 0 | 1 | 2 | 3;

      // 1. Phrase Echo check: Bar 3 echoes Bar 1; Bar 4 mirrors 3-lane (call-and-response across Left<->Right!)
      const echo2 = barPatterns.get(c.barIndex - 2)?.get(posInBar);
      const echo4 = barPatterns.get(c.barIndex - 4)?.get(posInBar);
      const echo = echo2 || echo4;
      const echoMatchesMusic =
        echo &&
        Math.abs(c.melodyPitch - echo.pitch) < 0.095 &&
        dtPrev >= 195 &&
        !(echo.lane === prevLane && !canDoubleTapSameLane);

      if (dtPrev < 188) {
        // 2. Rapid 16th-note runs / fills -> full 4-lane staircase sweep or clean alternating trill
        if (Math.abs(dPitch) > 0.038) {
          melDir = dPitch > 0 ? 1 : -1;
          let cand = prevLane + melDir;
          if (cand < 0) cand = 1;
          if (cand > 3) cand = 2;
          lane = cand as 0 | 1 | 2 | 3;
        } else {
          lane = prevHand === 0 ? (lastRightLane === 2 ? 3 : 2) : lastLeftLane === 1 ? 0 : 1;
        }
      } else if (echoMatchesMusic) {
        // Every odd 2-bar answer phrase mirrors Left<->Right cleanly so all 4 columns stay dynamic!
        const shouldMirror = Math.floor(c.barIndex / 2) % 2 === 1;
        const candEcho = (shouldMirror ? 3 - echo!.lane : echo!.lane) as 0 | 1 | 2 | 3;
        lane =
          candEcho === prevLane && !canDoubleTapSameLane
            ? prevHand === 0
              ? (lastRightLane === 3 ? 2 : 3)
              : lastLeftLane === 0
              ? 1
              : 0
            : candEcho;
      } else if (
        dtPrev >= 225 &&
        dtPrev <= 430 &&
        sameLaneStreak < 2 &&
        Math.abs(dPitch) < 0.04 &&
        c.role === prevRole &&
        !c.isDownbeat
      ) {
        // 3. Repeated syllable / double snare / double kick at comfortable speed -> intentional 2-hit tap!
        lane = prevLane;
      } else if (c.isDownbeat) {
        // 4. Bar Downbeat outer anchor
        lane = grooveAnchor === 0 ? 0 : 3;
      } else if (c.role === 'kick') {
        // Heavy kick alternates outer anchors (0 / 3)
        lane = c.beatInBar === 2 ? (grooveAnchor === 0 ? 3 : 0) : prevLane === 0 ? 3 : 0;
      } else if (c.role === 'snare') {
        // Snare pocket contrasts previous hand naturally (inner or opposite outer)
        lane =
          prevHand === 0
            ? c.beatInBar === 3 && grooveAnchor === 1
              ? 3
              : 2
            : c.beatInBar === 3 && grooveAnchor === 0
            ? 0
            : 1;
      } else {
        // 5. Melodic vocal / synth lead: quantized relative register across all 4 columns (<=2 jump)
        const targetLane = Math.min(3, Math.max(0, Math.floor(relPitch * 3.99))) as 0 | 1 | 2 | 3;
        const dist = Math.abs(targetLane - prevLane);
        if (dist <= 2 && targetLane !== prevLane) {
          lane = targetLane;
        } else if (dist === 3) {
          lane = Math.abs(dRelPitch) > 0.35 ? targetLane : ((targetLane > prevLane ? 2 : 1) as 0 | 1 | 2 | 3);
        } else {
          // Same register: alternate cleanly instead of getting stuck in center
          lane = canDoubleTapSameLane
            ? prevLane
            : prevHand === 0
            ? (lastRightLane === 3 ? 2 : 3)
            : lastLeftLane === 0
            ? 1
            : 0;
        }
      }

      // Only guard fast jacks (< 215ms) or 3+ consecutive same-lane hits (preserving intentional 2-hit repeats!)
      if (lane === prevLane && (dtPrev < 215 || sameLaneStreak >= 2)) {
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
      bMap.set(posInBar, { lane, pitch: c.melodyPitch });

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
