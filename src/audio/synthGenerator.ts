import { BeatNote, Difficulty, SongTrack } from '../types';
import { CURRENT_CHART_VERSION } from './beatDetector';

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

interface PresetConfig {
  id: string;
  preset: 'ambush' | 'moonlight' | 'tartarus';
  title: string;
  subtitle: string;
  artist: string;
  bpm: number;
  bars: number;
  previewStartSec: number;
  accentColor: string;
  secondaryColor: string;
  chords: number[][];
  bassPattern: number[];
  melodyPattern: (number | null)[];
}

const PRESETS: PresetConfig[] = [
  {
    id: 'builtin-ambush',
    preset: 'ambush',
    title: 'MIDNIGHT AMBUSH',
    subtitle: 'DISTURBING THE DARK HOUR // ACID JAZZ',
    artist: 'S.E.E.S. Sound Team (Synth Original)',
    bpm: 128,
    bars: 28,
    previewStartSec: 15.9,
    accentColor: '#00e5ff',
    secondaryColor: '#2563eb',
    chords: [
      [60, 63, 67, 70, 74],
      [65, 68, 72, 75, 79],
      [56, 60, 63, 67, 70],
      [55, 59, 65, 70, 75],
    ],
    bassPattern: [36, 36, 48, 39, 41, 41, 43, 46],
    melodyPattern: [
      72, null, 75, 74, null, 72, 70, null,
      77, null, 75, 72, null, 70, 67, 70,
      72, 75, 79, null, 77, 75, 74, null,
      79, null, 78, 77, 75, null, 72, null,
    ],
  },
  {
    id: 'builtin-moonlight',
    preset: 'moonlight',
    title: 'MOONLIGHT DORMITORY',
    subtitle: 'IWATODAI NIGHT GROOVE // CITY POP',
    artist: 'S.E.E.S. Sound Team (Synth Original)',
    bpm: 112,
    bars: 24,
    previewStartSec: 18.0,
    accentColor: '#60a5fa',
    secondaryColor: '#ec4899',
    chords: [
      [63, 67, 70, 74, 77],
      [60, 63, 67, 70, 74],
      [65, 68, 72, 75, 79],
      [58, 65, 68, 70, 75],
    ],
    bassPattern: [39, 51, 39, 41, 36, 48, 41, 46],
    melodyPattern: [
      75, null, 74, null, 70, 72, null, 67,
      72, null, 70, null, 67, 68, 70, null,
      77, null, 75, 74, null, 72, null, 70,
      74, 75, 77, null, 79, null, 75, null,
    ],
  },
  {
    id: 'builtin-tartarus',
    preset: 'tartarus',
    title: 'APEX OF TARTARUS',
    subtitle: 'FULL MOON SHADOW // ELECTRO BOSS ROCK',
    artist: 'S.E.E.S. Sound Team (Synth Original)',
    bpm: 152,
    bars: 34,
    previewStartSec: 13.5,
    accentColor: '#84ff9f',
    secondaryColor: '#00e5ff',
    chords: [
      [62, 65, 69, 74],
      [58, 62, 65, 70],
      [55, 58, 62, 67],
      [57, 61, 67, 72],
    ],
    bassPattern: [38, 50, 38, 50, 41, 53, 45, 49],
    melodyPattern: [
      74, 77, 81, null, 79, 77, 74, 72,
      70, 74, 77, null, 76, 74, 72, 69,
      67, 70, 74, 77, 81, null, 79, 77,
      81, 82, 81, 79, 76, null, 73, 76,
    ],
  },
];

/**
 * Ultra-fast direct PCM stereo synthesizer (~12ms total execution, zero WebAudio graph lag!).
 */
export function renderPresetAudioSync(
  ctx: BaseAudioContext,
  presetName: 'ambush' | 'moonlight' | 'tartarus'
): AudioBuffer {
  const cfg = PRESETS.find((p) => p.preset === presetName) || PRESETS[0];
  const sampleRate = 44100;
  const beatSec = 60 / cfg.bpm;
  const stepSec = beatSec / 2;
  const totalSteps = cfg.bars * 8;
  const startPadSec = 0.9;
  const durationSec = startPadSec + totalSteps * stepSec + 1.5;
  const totalSamples = Math.ceil(durationSec * sampleRate);

  const buffer = ctx.createBuffer(2, totalSamples, sampleRate);
  const outL = buffer.getChannelData(0);
  const outR = buffer.getChannelData(1);

  // Deterministic pseudo-random noise table for snappy snare & hi-hat
  const noiseLen = 16384;
  const noise = new Float32Array(noiseLen);
  let seed = 1337;
  for (let i = 0; i < noiseLen; i++) {
    seed = (seed * 16807) % 2147483647;
    noise[i] = (seed / 1073741823.5) - 1;
  }

  const twoPiOverSr = (2 * Math.PI) / sampleRate;

  for (let step = 0; step < totalSteps; step++) {
    const t0 = startPadSec + step * stepSec;
    const sStart = Math.floor(t0 * sampleRate);
    const bar = Math.floor(step / 8);
    const stepInBar = step % 8;
    const chord = cfg.chords[bar % cfg.chords.length];
    const isIntro = bar < 2;
    const isChorus = bar >= 8 && bar < 20;
    const isOutro = bar >= cfg.bars - 2;

    // 1. Punchy Kick Drum
    const kickHit =
      stepInBar === 0 ||
      stepInBar === 4 ||
      (cfg.preset === 'tartarus' && (stepInBar === 3 || stepInBar === 6)) ||
      (cfg.preset === 'ambush' && stepInBar === 5 && bar % 2 === 1);

    if (kickHit && !isOutro) {
      const kSamples = Math.min(totalSamples - sStart, Math.floor(0.18 * sampleRate));
      let phase = 0;
      for (let i = 0; i < kSamples; i++) {
        const prog = i / kSamples;
        const freq = 44 + 108 * Math.exp(-prog * 16);
        phase += freq * twoPiOverSr;
        const env = Math.exp(-prog * 11) * 0.56;
        const s = Math.sin(phase) * env;
        outL[sStart + i] += s;
        outR[sStart + i] += s;
      }
    }

    // 2. Crisp Snare on beats 2 & 4
    if ((stepInBar === 2 || stepInBar === 6) && !isIntro) {
      const snSamples = Math.min(totalSamples - sStart, Math.floor(0.14 * sampleRate));
      const amp = cfg.preset === 'moonlight' ? 0.22 : 0.3;
      for (let i = 0; i < snSamples; i++) {
        const prog = i / snSamples;
        const env = Math.exp(-prog * 14) * amp;
        const body = Math.sin(i * 185 * twoPiOverSr) * Math.exp(-prog * 22) * 0.18;
        const snap = noise[i % noiseLen] * env + body;
        outL[sStart + i] += snap * 0.95;
        outR[sStart + i] += snap * 1.05;
      }
    }

    // 3. Hi-Hat
    {
      const openHat = stepInBar === 7;
      const hSamples = Math.min(
        totalSamples - sStart,
        Math.floor((openHat ? 0.14 : 0.042) * sampleRate)
      );
      const hAmp = openHat ? 0.1 : 0.055;
      for (let i = 1; i < hSamples; i++) {
        const prog = i / hSamples;
        const hpNoise = noise[i % noiseLen] - noise[(i - 1) % noiseLen];
        const s = hpNoise * Math.exp(-prog * (openHat ? 9 : 18)) * hAmp;
        outL[sStart + i] += s * 1.1;
        outR[sStart + i] += s * 0.85;
      }
    }

    // 4. Groove Bassline
    if (!isOutro) {
      const rootOffset = chord[0] - 60;
      const baseMidi = Math.round(cfg.bassPattern[stepInBar] + rootOffset * 0.25);
      const bassFreq = midiToFreq(baseMidi);
      const bSamples = Math.min(totalSamples - sStart, Math.floor(stepSec * 0.92 * sampleRate));
      const inc = bassFreq * twoPiOverSr;
      let ph = 0;
      for (let i = 0; i < bSamples; i++) {
        const prog = i / bSamples;
        ph += inc;
        const raw =
          cfg.preset === 'tartarus'
            ? Math.tanh(Math.sin(ph) * 2.2)
            : Math.sin(ph) + 0.35 * Math.sin(ph * 2);
        const env = Math.min(1, i / 120) * Math.exp(-prog * 3.4) * 0.24;
        const s = raw * env;
        outL[sStart + i] += s;
        outR[sStart + i] += s;
      }
    }

    // 5. Electric Piano / Rhodes Chord Stabs (Stereo Spread)
    if (stepInBar === 0 || (stepInBar === 3 && cfg.preset !== 'moonlight') || stepInBar === 6) {
      const durSec = stepInBar === 0 ? stepSec * 2.2 : stepSec * 1.05;
      const cSamples = Math.min(totalSamples - sStart, Math.floor(durSec * sampleRate));
      for (let nIdx = 0; nIdx < chord.length; nIdx++) {
        const freq = midiToFreq(chord[nIdx]);
        const inc = freq * twoPiOverSr;
        const pan = ((nIdx % 3) - 1) * 0.38;
        const gainL = (1 - pan) * 0.048;
        const gainR = (1 + pan) * 0.048;
        let ph = 0;
        for (let i = 0; i < cSamples; i++) {
          ph += inc;
          const env = Math.min(1, i / 160) * Math.exp(-(i / cSamples) * 4.2);
          const tone = Math.sin(ph) + 0.22 * Math.sin(ph * 2);
          outL[sStart + i] += tone * env * gainL;
          outR[sStart + i] += tone * env * gainR;
        }
      }
    }

    // 6. Lead Hook Melody
    if (!isIntro) {
      const melNote = cfg.melodyPattern[step % cfg.melodyPattern.length];
      if (melNote !== null) {
        const pitch = isChorus ? melNote + 12 : melNote;
        const freq = midiToFreq(pitch);
        const mSamples = Math.min(totalSamples - sStart, Math.floor(stepSec * 1.35 * sampleRate));
        const inc = freq * twoPiOverSr;
        const amp = isChorus ? 0.125 : 0.095;
        let ph = 0;
        for (let i = 0; i < mSamples; i++) {
          ph += inc;
          const prog = i / mSamples;
          const env = Math.min(1, i / 140) * Math.exp(-prog * 3.8) * amp;
          // Rich bright harmonic lead without harsh aliasing
          const wave =
            cfg.preset === 'moonlight'
              ? Math.sin(ph) + 0.4 * Math.sin(ph * 3) * (1 - prog)
              : Math.sin(ph) + 0.5 * Math.sin(ph * 2) + 0.25 * Math.sin(ph * 3);
          outL[sStart + i] += wave * env * 0.92;
          outR[sStart + i] += wave * env * 1.08;
        }
      }
    }
  }

  // Gentle soft-clip limiter so stereo sum never clips
  for (let i = 0; i < totalSamples; i++) {
    outL[i] = Math.tanh(outL[i] * 0.95);
    outR[i] = Math.tanh(outR[i] * 0.95);
  }

  return buffer;
}

function buildPresetCharts(cfg: PresetConfig): Record<Difficulty, BeatNote[]> {
  const beatMs = (60 / cfg.bpm) * 1000;
  const stepMs = beatMs / 2;
  const startPadMs = 900;
  const totalSteps = cfg.bars * 8;

  const makeChart = (diff: Difficulty): BeatNote[] => {
    const notes: BeatNote[] = [];
    let idCounter = 1;
    let prevHand: 0 | 1 = 1;

    for (let step = 4; step < totalSteps - 4; step++) {
      const bar = Math.floor(step / 8);
      const stepInBar = step % 8;
      const timeMs = Math.round(startPadMs + step * stepMs);
      const isChorus = bar >= 8 && bar < 20;

      if (stepInBar === 0 && (bar === 8 || bar === 18)) {
        notes.push({
          id: `${cfg.id}-${diff}-${idCounter++}`,
          timeMs,
          lane: (bar === 8 ? 1 : 2) as 1 | 2,
          type: 'theurgy',
        });
        continue;
      }

      const pickAltLane = (): 0 | 1 | 2 | 3 => {
        prevHand = prevHand === 0 ? 1 : 0;
        return prevHand === 0
          ? ((step % 2 === 0 ? 0 : 1) as 0 | 1)
          : ((step % 2 === 0 ? 2 : 3) as 2 | 3);
      };

      if (diff === 'normal') {
        if (stepInBar === 0) {
          if (bar % 4 === 2) {
            notes.push({
              id: `${cfg.id}-${diff}-${idCounter++}`,
              timeMs,
              lane: (bar % 2 === 0 ? 0 : 3) as 0 | 3,
              type: 'hold',
              durationMs: Math.round(beatMs * 1.4),
            });
          } else {
            notes.push({
              id: `${cfg.id}-${diff}-${idCounter++}`,
              timeMs,
              lane: pickAltLane(),
              type: 'tap',
            });
          }
        } else if (stepInBar === 4 || (isChorus && (stepInBar === 2 || stepInBar === 6))) {
          notes.push({
            id: `${cfg.id}-${diff}-${idCounter++}`,
            timeMs,
            lane: pickAltLane(),
            type: 'tap',
          });
        }
      } else if (diff === 'hard') {
        const mel = cfg.melodyPattern[step % cfg.melodyPattern.length];
        if (stepInBar === 0 && bar % 4 === 1) {
          notes.push({
            id: `${cfg.id}-${diff}-${idCounter++}`,
            timeMs,
            lane: (bar % 2 === 0 ? 1 : 2) as 1 | 2,
            type: 'hold',
            durationMs: Math.round(beatMs * 1.2),
          });
          step += 2;
          continue;
        }
        if (stepInBar % 2 === 0 || (isChorus && mel !== null)) {
          const lane = pickAltLane();
          notes.push({
            id: `${cfg.id}-${diff}-${idCounter++}`,
            timeMs,
            lane,
            type: 'tap',
          });
          if (isChorus && stepInBar === 4 && bar % 2 === 0) {
            notes.push({
              id: `${cfg.id}-${diff}-${idCounter++}`,
              timeMs,
              lane: (lane < 2 ? 3 : 0) as 0 | 3,
              type: 'tap',
            });
          }
        }
      } else {
        if (stepInBar === 0 && bar % 5 === 3) {
          notes.push({
            id: `${cfg.id}-${diff}-${idCounter++}`,
            timeMs,
            lane: 0,
            type: 'hold',
            durationMs: Math.round(beatMs),
          });
          notes.push({
            id: `${cfg.id}-${diff}-${idCounter++}`,
            timeMs: Math.round(timeMs + stepMs),
            lane: 3,
            type: 'tap',
          });
          continue;
        }
        const lane = pickAltLane();
        notes.push({
          id: `${cfg.id}-${diff}-${idCounter++}`,
          timeMs,
          lane,
          type: 'tap',
        });
        if (stepInBar === 2 || stepInBar === 6) {
          notes.push({
            id: `${cfg.id}-${diff}-${idCounter++}`,
            timeMs,
            lane: (lane < 2 ? 2 + (lane % 2) : lane % 2) as 0 | 1 | 2 | 3,
            type: 'tap',
          });
        } else if (isChorus && stepInBar % 2 === 1) {
          notes.push({
            id: `${cfg.id}-${diff}-${idCounter++}`,
            timeMs: Math.round(timeMs + stepMs * 0.5),
            lane: pickAltLane(),
            type: 'tap',
          });
        }
      }
    }

    return notes.sort((a, b) => a.timeMs - b.timeMs);
  };

  return {
    normal: makeChart('normal'),
    hard: makeChart('hard'),
    merciless: makeChart('merciless'),
  };
}

export function getBuiltinSongs(): SongTrack[] {
  return PRESETS.map((cfg) => {
    const durationSec = Math.round(cfg.bars * 4 * (60 / cfg.bpm) + 2);
    return {
      id: cfg.id,
      title: cfg.title,
      subtitle: cfg.subtitle,
      artist: cfg.artist,
      bpm: cfg.bpm,
      durationSec,
      previewStartSec: cfg.previewStartSec,
      chartVersion: CURRENT_CHART_VERSION,
      isCustom: false,
      accentColor: cfg.accentColor,
      secondaryColor: cfg.secondaryColor,
      synthPreset: cfg.preset,
      charts: buildPresetCharts(cfg),
    };
  });
}
