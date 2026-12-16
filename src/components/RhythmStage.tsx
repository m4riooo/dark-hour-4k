import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Pause, Play, RotateCcw, LogOut, Volume2 } from 'lucide-react';
import {
  Difficulty,
  Judgment,
  PlayResult,
  RuntimeNote,
  SongTrack,
  UserSettings,
} from '../types';
import { audioEngine } from '../audio/audioEngine';
import { DEFAULT_KEYBINDS, formatKeyLabel } from '../utils/keybinds';
import { resolveHoldRelease, type HoldReleaseOutcome } from '../utils/holdRelease';
import {
  createScreenShatterShards,
  drawAllOutAttackFinale,
  drawCutInBanner,
  drawTartarusClockworkBg,
  GlassShard,
  updateAndDrawGlassShards,
} from '../graphics/p3rVisuals';

interface RhythmStageProps {
  song: SongTrack;
  difficulty: Difficulty;
  settings: UserSettings;
  onFinish: (result: PlayResult) => void;
  onUpdateSettings: (next: UserSettings) => void;
  onToggleHitSound: () => void;
  onExit: () => void;
}

interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  color: string;
  alpha: number;
  rot: number;
  vRot: number;
  shard?: boolean;
}

interface TouchRipple {
  x: number;
  y: number;
  color: string;
  age: number;
}

interface TimingMark {
  deltaMs: number;
  color: string;
  age: number;
}

interface FloatingJudge {
  text: string;
  subText?: string;
  color: string;
  x: number;
  y: number;
  age: number;
}

interface CutInBanner {
  title: string;
  subtitle: string;
  color: string;
  big: boolean;
  timer: number;
  maxTimer: number;
}

const PERFECT_WIN = 50;
const GREAT_WIN = 98;
const GOOD_WIN = 142;
const MISS_AFTER = 155;
const THEURGY_DURATION_MS = 8000;
const ONE_MORE_DURATION_MS = 4500;
const ACCENT = '#00e5ff';

const LANE_COLORS = ['#00e5ff', '#84ff9f', '#84ff9f', '#00e5ff'] as const;

function getHighwayGeometry(w: number, h: number, isTouchDevice: boolean) {
  const topW = isTouchDevice ? Math.min(w * 0.34, 300) : Math.min(w * 0.26, 240);
  const botW = isTouchDevice ? w * 0.8 : Math.min(w * 0.58, 540);
  const topY = h * 0.12;
  const judgeY = isTouchDevice ? h * 0.76 : h * 0.82;
  const centerX = w * 0.5;
  const div1 = centerX - botW * 0.25;
  const div2 = centerX;
  const div3 = centerX + botW * 0.25;
  return { topW, botW, topY, judgeY, centerX, div1, div2, div3 };
}

/**
 * Touch layout is chosen by the *primary* pointer, not by touch support alone.
 * `maxTouchPoints > 0` is also true on touch-screen laptops, which would wrongly
 * switch desktop players to the phone layout.
 */
function detectTouch(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(pointer: coarse)').matches;
  }
  return 'ontouchstart' in window || navigator.maxTouchPoints > 0;
}

function formatClockSec(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
}

function createInitialState(notes: RuntimeNote[], isTouchMode: boolean) {
  const lastNoteEndMs = notes.reduce(
    (mx, n) => Math.max(mx, n.timeMs + (n.durationMs || 0)),
    0
  );
  return {
    notes,
    lastNoteEndMs,
    songPlaybackStarted: false,
    postChartSilenceSec: 0,
    firstActiveIdx: 0,
    smoothTimeMs: 0,
    clockInitialized: false,
    countdownTimer: 0,
    countdownMax: 1.8,
    countdownMode: 'none' as 'none' | 'start' | 'resume',
    countdownBeatShown: 4,
    score: 0,
    lastFormattedScoreVal: -1,
    lastFormattedScoreStr: '0000000',
    liveAccuracyStr: '100.0%',
    combo: 0,
    maxCombo: 0,
    hp: 100,
    theurgy: 20,
    theurgyActiveUntilMs: 0,
    oneMoreUntilMs: 0,
    theurgiesTriggered: 0,
    shiftsTriggered: 0,
    holdBreaks: 0,
    timingSumMs: 0,
    timingCount: 0,
    counts: { PERFECT: 0, GREAT: 0, GOOD: 0, MISS: 0 } as Record<Judgment, number>,
    lanePressed: [false, false, false, false],
    laneHitFlash: [0, 0, 0, 0],
    laneHitColor: ['#00e5ff', '#84ff9f', '#84ff9f', '#00e5ff'],
    isTouchMode,
    particles: [] as Particle[],
    glassShards: [] as GlassShard[],
    touchRipples: [] as TouchRipple[],
    timingMarks: [] as TimingMark[],
    judges: [] as FloatingJudge[],
    cutIn: null as CutInBanner | null,
    finaleActive: false,
    finaleTimer: 0,
    pendingResult: null as PlayResult | null,
    failed: false,
    finished: false,
    paused: false,
  };
}

export const RhythmStage: React.FC<RhythmStageProps> = ({
  song,
  difficulty,
  settings,
  onFinish,
  onUpdateSettings,
  onToggleHitSound,
  onExit,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [isPaused, setIsPaused] = useState(false);
  const [isGameOver, setIsGameOver] = useState(false);
  const [failStats, setFailStats] = useState<{ pct: number; score: number; acc: string }>({
    pct: 0,
    score: 0,
    acc: '0.0%',
  });
  const [loadingAudio, setLoadingAudio] = useState(true);

  const stateRef = useRef(createInitialState([], detectTouch()));
  const loadingAudioRef = useRef(true);
  loadingAudioRef.current = loadingAudio;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const runIdRef = useRef(0);

  const spawnParticles = useCallback(
    (x: number, y: number, color: string, count = 14, shard = false) => {
      const arr = stateRef.current.particles;
      for (let i = 0; i < count; i++) {
        const angle = Math.random() * Math.PI * 2;
        const speed = (shard ? 4.5 : 2.5) + Math.random() * (shard ? 9 : 5.5);
        arr.push({
          x,
          y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - (shard ? 1.5 : 0.5),
          size: shard ? 7 + Math.random() * 11 : 3 + Math.random() * 5,
          color,
          alpha: 1,
          rot: Math.random() * Math.PI,
          vRot: (Math.random() - 0.5) * 0.28,
          shard,
        });
      }
      if (arr.length > 200) arr.splice(0, arr.length - 200);
    },
    []
  );

  const triggerShatterBurst = useCallback((color: string, count = 24) => {
    const canvas = canvasRef.current;
    const w = Math.max(320, canvas ? canvas.clientWidth : 844);
    const h = Math.max(200, canvas ? canvas.clientHeight : 390);
    const shards = stateRef.current.glassShards;
    shards.push(...createScreenShatterShards(w, h, color, count));
    if (shards.length > 64) shards.splice(0, shards.length - 64);
  }, []);

  const triggerCutIn = useCallback(
    (title: string, subtitle: string, color: string, big = false, dur = 1.5) => {
      stateRef.current.cutIn = { title, subtitle, color, big, timer: dur, maxTimer: dur };
    },
    []
  );

  /** Fires automatically the moment the gauge reaches 100% — no button to reach for. */
  const activateTheurgy = useCallback(
    (nowMs: number) => {
      const st = stateRef.current;
      st.theurgy = 0;
      st.theurgyActiveUntilMs = nowMs + THEURGY_DURATION_MS;
      st.theurgiesTriggered += 1;
      st.hp = Math.min(100, st.hp + 20);
      audioEngine.playGlassShatterAndTheurgy();
      triggerShatterBurst('#ffe047', 16);
      triggerCutIn('THEURGY // ALL-OUT x2!', 'Pontuação em dobro por 8 segundos', '#ffe047', false, 1.45);
    },
    [triggerCutIn, triggerShatterBurst]
  );

  const triggerGameOver = useCallback(() => {
    const st = stateRef.current;
    if (st.failed || st.finished || st.finaleActive) return;
    st.failed = true;
    st.finished = true;
    audioEngine.stopSong();
    audioEngine.playGlassShatterAndTheurgy();
    triggerShatterBurst('#ff4d6d', 30);

    const durMs = Math.max(1000, (audioEngine.getDurationSec() || song.durationSec) * 1000);
    const pct = Math.min(99, Math.max(1, Math.round((st.smoothTimeMs / durMs) * 100)));
    setFailStats({ pct, score: st.score, acc: st.liveAccuracyStr });
    setIsGameOver(true);
  }, [song.durationSec, triggerShatterBurst]);

  const applyJudgment = useCallback(
    (
      judgment: Judgment,
      note: RuntimeNote,
      hitX: number,
      hitY: number,
      nowMs: number,
      deltaMs = 0
    ) => {
      const st = stateRef.current;
      st.counts[judgment] += 1;

      const totalJudged =
        st.counts.PERFECT + st.counts.GREAT + st.counts.GOOD + st.counts.MISS;
      const weightedAcc =
        st.counts.PERFECT + st.counts.GREAT * 0.78 + st.counts.GOOD * 0.45;
      st.liveAccuracyStr = `${(Math.round((weightedAcc / totalJudged) * 1000) / 10).toFixed(1)}%`;

      if (judgment === 'MISS') {
        st.combo = 0;
        const dmg = 10;
        if (settingsRef.current.noFail) {
          st.hp = Math.max(1, st.hp - dmg);
        } else {
          st.hp = Math.max(0, st.hp - dmg);
        }
        audioEngine.playHitSfx('MISS');
        st.judges.push({ text: 'MISS', color: '#ff4d6d', x: hitX, y: hitY - 22, age: 0 });
        if (!settingsRef.current.noFail && st.hp <= 0) {
          triggerGameOver();
        }
        return;
      }

      st.combo += 1;
      if (st.combo > st.maxCombo) st.maxCombo = st.combo;
      const hpHeal = judgment === 'PERFECT' ? 1.5 : judgment === 'GREAT' ? 0.8 : 0.2;
      st.hp = Math.min(100, st.hp + hpHeal);

      const jColor =
        judgment === 'PERFECT' ? '#00e5ff' : judgment === 'GREAT' ? '#84ff9f' : '#fde047';

      st.laneHitFlash[note.lane] = judgment === 'PERFECT' ? 0.22 : 0.16;
      st.laneHitColor[note.lane] = jColor;

      // Track signed Early/Late error in ms
      st.timingSumMs += deltaMs;
      st.timingCount += 1;
      st.timingMarks.push({ deltaMs, color: jColor, age: 0 });
      if (st.timingMarks.length > 16) st.timingMarks.shift();

      const isFever = nowMs < st.theurgyActiveUntilMs;
      const isOneMore = nowMs < st.oneMoreUntilMs;
      const base = judgment === 'PERFECT' ? 1000 : judgment === 'GREAT' ? 700 : 350;
      const comboMult = 1 + Math.min(1.5, Math.floor(st.combo / 10) * 0.1);
      const feverMult = isFever ? 2.0 : isOneMore ? 1.35 : 1.0;
      st.score += Math.round(base * comboMult * feverMult);

      if (!isFever) {
        const gain = judgment === 'PERFECT' ? 5 : judgment === 'GREAT' ? 3.2 : 1.5;
        const special = note.type === 'theurgy' ? 25 : note.type === 'shift' ? 8 : 0;
        st.theurgy = Math.min(100, st.theurgy + gain + special);
      }

      if (note.type === 'shift') {
        st.shiftsTriggered += 1;
        st.oneMoreUntilMs = nowMs + ONE_MORE_DURATION_MS;
        audioEngine.playGlassShatterAndTheurgy();
        triggerShatterBurst('#84ff9f', 18);
        triggerCutIn('1 MORE!', 'Bônus de pontuação x1.35', '#84ff9f', false, 1.3);
      } else {
        audioEngine.playHitSfx(judgment, note.type !== 'tap');
      }

      const timingHint =
        judgment !== 'PERFECT' ? (deltaMs < 0 ? 'EARLY' : 'LATE') : undefined;
      const subLabel =
        note.type === 'shift'
          ? 'SHIFT!'
          : timingHint
          ? timingHint
          : judgment === 'PERFECT' && st.combo % 10 === 0
          ? 'CRITICAL!'
          : undefined;

      st.judges.push({
        text: judgment === 'PERFECT' ? 'PERFECT!!' : judgment === 'GREAT' ? 'GREAT' : 'GOOD',
        subText: subLabel,
        color: jColor,
        x: hitX,
        y: hitY - 26,
        age: 0,
      });

      spawnParticles(hitX, hitY, jColor, judgment === 'PERFECT' ? 16 : 9, note.type !== 'tap');
    },
    [spawnParticles, triggerCutIn, triggerGameOver, triggerShatterBurst]
  );

  const completeAndProceedToResults = useCallback(() => {
    const st = stateRef.current;
    if (!st.pendingResult || st.finished) return;
    st.finished = true;
    st.finaleActive = false;
    onFinish(st.pendingResult);
  }, [onFinish]);

  const finishSong = useCallback(() => {
    const st = stateRef.current;
    if (st.finished || st.finaleActive) return;
    audioEngine.stopSong();

    const total = st.counts.PERFECT + st.counts.GREAT + st.counts.GOOD + st.counts.MISS || 1;
    const weighted = st.counts.PERFECT + st.counts.GREAT * 0.78 + st.counts.GOOD * 0.45;
    const accuracy = Math.round((weighted / total) * 1000) / 10;
    const rank: PlayResult['rank'] =
      accuracy >= 96 && st.counts.MISS === 0
        ? 'S+'
        : accuracy >= 90
        ? 'S'
        : accuracy >= 80
        ? 'A'
        : accuracy >= 68
        ? 'B'
        : 'C';

    const avgTimingOffsetMs =
      st.timingCount > 0 ? Math.round(st.timingSumMs / st.timingCount) : 0;

    st.pendingResult = {
      song,
      difficulty,
      score: st.score + (accuracy >= 75 ? 15000 : 5000),
      maxCombo: st.maxCombo,
      counts: { ...st.counts },
      accuracy,
      rank,
      fullCombo: st.counts.MISS === 0 && st.holdBreaks === 0,
      avgTimingOffsetMs,
      theurgiesTriggered: st.theurgiesTriggered,
      shiftsTriggered: st.shiftsTriggered,
      holdBreaks: st.holdBreaks,
      cleared: true,
      noFailUsed: settingsRef.current.noFail,
    };

    audioEngine.playGlassShatterAndTheurgy();
    triggerShatterBurst(ACCENT, 36);
    st.finaleActive = true;
    st.finaleTimer = 0;
  }, [difficulty, song, triggerShatterBurst]);

  const handleLanePress = useCallback(
    (lane: 0 | 1 | 2 | 3) => {
      const st = stateRef.current;
      if (st.finaleActive) {
        if (st.finaleTimer > 0.45) completeAndProceedToResults();
        return;
      }
      if (st.paused || st.finished || loadingAudio || st.countdownTimer > 0) return;

      st.lanePressed[lane] = true;
      const nowMs = st.clockInitialized
        ? st.smoothTimeMs
        : audioEngine.getCurrentTimeMs() - settingsRef.current.audioOffsetMs;

      let candidate: RuntimeNote | null = null;
      let bestAbs = Infinity;
      for (let i = st.firstActiveIdx; i < st.notes.length; i++) {
        const n = st.notes[i];
        if (n.hit || n.missed || n.lane !== lane) continue;
        if (n.timeMs - nowMs > GOOD_WIN + 40) break;
        const diff = Math.abs(n.timeMs - nowMs);
        if (diff <= GOOD_WIN && diff < bestAbs) {
          bestAbs = diff;
          candidate = n;
        }
      }

      const canvas = canvasRef.current;
      const geo = getHighwayGeometry(
        canvas ? canvas.clientWidth : 844,
        canvas ? canvas.clientHeight : 390,
        st.isTouchMode
      );
      const hitX = geo.centerX - geo.botW / 2 + (geo.botW / 4) * (lane + 0.5);
      const hitY = geo.judgeY;

      if (candidate) {
        candidate.hit = true;
        if (candidate.type === 'hold' && candidate.durationMs) {
          candidate.holding = true;
          candidate.lastTickMs = nowMs;
        }
        const j: Judgment =
          bestAbs <= PERFECT_WIN ? 'PERFECT' : bestAbs <= GREAT_WIN ? 'GREAT' : 'GOOD';
        applyJudgment(j, candidate, hitX, hitY, nowMs, nowMs - candidate.timeMs);
      } else {
        spawnParticles(hitX, hitY, 'rgba(0,229,255,0.35)', 3, false);
      }
    },
    [applyJudgment, completeAndProceedToResults, loadingAudio, spawnParticles]
  );

  const judgeEarlyHoldRelease = useCallback(
    (note: RuntimeNote, nowMs: number, outcome: HoldReleaseOutcome) => {
      const st = stateRef.current;
      const canvas = canvasRef.current;
      const geo = getHighwayGeometry(
        canvas ? canvas.clientWidth : 844,
        canvas ? canvas.clientHeight : 390,
        st.isTouchMode
      );
      const x = geo.centerX - geo.botW / 2 + (geo.botW / 4) * (note.lane + 0.5);
      const y = geo.judgeY;
      note.holdReleased = true;

      // Releasing before half the hold means the body was never performed: full MISS.
      if (outcome === 'miss') {
        applyJudgment('MISS', note, x, y, nowMs);
        return;
      }

      // Late release still breaks the combo and costs points, but is not a missed note.
      st.holdBreaks += 1;
      st.combo = 0;
      st.score = Math.max(0, st.score - 300);
      st.hp = Math.max(settingsRef.current.noFail ? 1 : 0, st.hp - 5);
      audioEngine.playHitSfx('MISS');
      st.judges.push({
        text: 'HOLD BREAK',
        subText: '-300',
        color: '#ff9f43',
        x,
        y: y - 22,
        age: 0,
      });
      st.laneHitFlash[note.lane] = 0.2;
      st.laneHitColor[note.lane] = '#ff9f43';
      spawnParticles(x, y, '#ff9f43', 8, true);
      if (!settingsRef.current.noFail && st.hp <= 0) triggerGameOver();
    },
    [applyJudgment, spawnParticles, triggerGameOver]
  );

  const releaseLane = useCallback(
    (lane: number) => {
      const st = stateRef.current;
      st.lanePressed[lane] = false;
      const nowMs = st.clockInitialized
        ? st.smoothTimeMs
        : audioEngine.getCurrentTimeMs() - settingsRef.current.audioOffsetMs;

      for (const n of st.notes) {
        if (!n.holding || n.lane !== lane) continue;
        if (!n.durationMs) {
          n.holding = false;
          continue;
        }
        const outcome = resolveHoldRelease(nowMs - n.timeMs, n.durationMs);
        // Releasing inside the final grace window lets the hold finish normally.
        if (outcome === 'complete') continue;

        n.holding = false;
        // Pausing mid-hold must not punish the player for letting go of the controls.
        if (st.paused || st.finished || st.finaleActive || st.countdownTimer > 0) {
          n.holdReleased = true;
          continue;
        }
        judgeEarlyHoldRelease(n, nowMs, outcome);
      }
    },
    [judgeEarlyHoldRelease]
  );

  const startNewRun = useCallback(async () => {
    const myRunId = ++runIdRef.current;
    audioEngine.stopSong();
    setLoadingAudio(true);
    setIsPaused(false);
    setIsGameOver(false);

    const chartSource = [...(song.charts[difficulty] || song.charts.normal)]
      .map((n) => ({ ...n }))
      .sort((a, b) => a.timeMs - b.timeMs);
    const wasTouch = stateRef.current.isTouchMode || detectTouch();
    const st = createInitialState(chartSource, wasTouch);
    st.cutIn = {
      title: 'DARK HOUR // START',
      subtitle: `${song.title} — ${difficulty.toUpperCase()}`,
      color: ACCENT,
      big: false,
      timer: 1.8,
      maxTimer: 1.8,
    };
    stateRef.current = st;

    try {
      await audioEngine.prepareSongBuffer(song);
      if (myRunId !== runIdRef.current) return;
      audioEngine.ensureContext();
      // Start 1.8s countdown (3 · 2 · 1) so player gets ready & sees first notes approaching!
      st.countdownMode = 'start';
      st.countdownMax = 1.8;
      st.countdownTimer = 1.8;
      st.countdownBeatShown = 4;
      st.smoothTimeMs = -1800 - settingsRef.current.audioOffsetMs;
      st.clockInitialized = true;
    } catch (err) {
      console.error(err);
    } finally {
      if (myRunId === runIdRef.current) {
        setLoadingAudio(false);
      }
    }
  }, [difficulty, song]);

  useEffect(() => {
    startNewRun();
    return () => {
      // Bump the run id so an in-flight startNewRun cannot call setState after unmount.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      runIdRef.current++;
      audioEngine.stopSong();
    };
  }, [startNewRun]);

  const togglePause = useCallback(() => {
    const st = stateRef.current;
    if (st.finished || st.finaleActive || loadingAudioRef.current) return;
    if (!st.paused) {
      st.paused = true;
      st.songPlaybackStarted = false;
      if (audioEngine.isPlaying()) {
        audioEngine.pauseSong();
      }
      setIsPaused(true);
    } else {
      st.paused = false;
      setIsPaused(false);
      // Always give a clean 3 · 2 · 1 countdown before music resumes!
      if (st.smoothTimeMs < 0) {
        st.countdownMode = 'start';
        st.countdownMax = 1.5;
        st.countdownTimer = 1.5;
        st.countdownBeatShown = 4;
        st.smoothTimeMs = -1500 - settingsRef.current.audioOffsetMs;
      } else {
        st.countdownMode = 'resume';
        st.countdownMax = 1.5;
        st.countdownTimer = 1.5;
        st.countdownBeatShown = 4;
      }
    }
  }, []);

  // PC keyboard: custom 4K keybinds (with fallback to D F J K)
  useEffect(() => {
    const keyToLane = (code: string): 0 | 1 | 2 | 3 | null => {
      const binds = settingsRef.current.keybinds || DEFAULT_KEYBINDS;
      const idx = binds.indexOf(code);
      if (idx >= 0 && idx <= 3) return idx as 0 | 1 | 2 | 3;
      return null;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if (stateRef.current.finaleActive) {
        if (stateRef.current.finaleTimer > 0.45) completeAndProceedToResults();
        return;
      }
      if (e.code === 'Escape') {
        togglePause();
        return;
      }
      const lane = keyToLane(e.code);
      if (lane !== null) {
        e.preventDefault();
        stateRef.current.isTouchMode = false;
        handleLanePress(lane);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      const lane = keyToLane(e.code);
      if (lane !== null) releaseLane(lane);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [completeAndProceedToResults, handleLanePress, releaseLane, togglePause]);

  // iPhone multi-touch, mapped 1:1 to the visible pads
  const activeTouchesRef = useRef<Map<number, 0 | 1 | 2 | 3>>(new Map());

  const computeTouchLane = (clientX: number, rect: DOMRect): 0 | 1 | 2 | 3 => {
    const localX = clientX - rect.left;
    const geo = getHighwayGeometry(rect.width, rect.height, true);
    if (localX < geo.div1) return 0;
    if (localX < geo.div2) return 1;
    if (localX < geo.div3) return 2;
    return 3;
  };

  const syncTouchedLanes = () => {
    const st = stateRef.current;
    const held = [false, false, false, false];
    activeTouchesRef.current.forEach((ln) => (held[ln] = true));
    for (let c = 0; c < 4; c++) {
      if (st.lanePressed[c] && !held[c]) releaseLane(c);
      else st.lanePressed[c] = held[c];
    }
  };

  const onCanvasTouchStart = (e: React.TouchEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    audioEngine.unlockOnUserGesture();
    stateRef.current.isTouchMode = true;

    if (stateRef.current.finaleActive) {
      if (stateRef.current.finaleTimer > 0.45) completeAndProceedToResults();
      return;
    }

    const rect = e.currentTarget.getBoundingClientRect();
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i];
      const lane = computeTouchLane(t.clientX, rect);
      activeTouchesRef.current.set(t.identifier, lane);
      stateRef.current.touchRipples.push({
        x: t.clientX - rect.left,
        y: t.clientY - rect.top,
        color: LANE_COLORS[lane],
        age: 0,
      });
      handleLanePress(lane);
    }
  };

  const onCanvasTouchMove = (e: React.TouchEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    let changed = false;
    for (let i = 0; i < e.changedTouches.length; i++) {
      const t = e.changedTouches[i];
      const prev = activeTouchesRef.current.get(t.identifier);
      if (prev === undefined) continue;
      const next = computeTouchLane(t.clientX, rect);
      if (next !== prev) {
        activeTouchesRef.current.set(t.identifier, next);
        changed = true;
      }
    }
    if (changed) syncTouchedLanes();
  };

  const onCanvasTouchEnd = (e: React.TouchEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    for (let i = 0; i < e.changedTouches.length; i++) {
      activeTouchesRef.current.delete(e.changedTouches[i].identifier);
    }
    syncTouchedLanes();
  };

  // Main render & logic loop (never recreated when loadingAudio changes -> zero startup stutter!)
  useEffect(() => {
    let rafId = 0;
    let lastFrameTime = performance.now();

    // Cached gradients (rebuilt only on canvas resize)
    let cachedW = 0;
    let cachedH = 0;
    let bgGradNormal: CanvasGradient | null = null;
    let bgGradFever: CanvasGradient | null = null;
    let moonGlowGrad: CanvasGradient | null = null;
    let beamCyan: CanvasGradient | null = null;
    let beamGreen: CanvasGradient | null = null;

    const render = (nowPerf: number) => {
      const rawDt = (nowPerf - lastFrameTime) / 1000;
      const dt = Number.isFinite(rawDt) ? Math.min(0.05, Math.max(0.0005, rawDt)) : 0.016;
      lastFrameTime = nowPerf;

      const canvas = canvasRef.current;
      if (!canvas) {
        rafId = requestAnimationFrame(render);
        return;
      }
      const ctx = canvas.getContext('2d', { alpha: false });
      if (!ctx) {
        rafId = requestAnimationFrame(render);
        return;
      }

      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (w < 10 || h < 10) {
        rafId = requestAnimationFrame(render);
        return;
      }

      try {
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const targetW = Math.floor(w * dpr);
        const targetH = Math.floor(h * dpr);
        if (canvas.width !== targetW || canvas.height !== targetH) {
          canvas.width = targetW;
          canvas.height = targetH;
        }

      const st = stateRef.current;
      const cfg = settingsRef.current;
      const isLoading = loadingAudioRef.current;
      const geo = getHighwayGeometry(w, h, st.isTouchMode);
      const { topW, botW, topY, judgeY, centerX, div1, div2, div3 } = geo;

      if (w !== cachedW || h !== cachedH) {
        cachedW = w;
        cachedH = h;
        bgGradNormal = ctx.createLinearGradient(0, 0, w, h);
        bgGradNormal.addColorStop(0, '#020716');
        bgGradNormal.addColorStop(0.55, '#06193e');
        bgGradNormal.addColorStop(1, '#03112b');

        bgGradFever = ctx.createLinearGradient(0, 0, w, h);
        bgGradFever.addColorStop(0, '#030b22');
        bgGradFever.addColorStop(0.55, '#071d4a');
        bgGradFever.addColorStop(1, '#0c1538');

        const moonR = Math.min(w, h) * 0.16;
        moonGlowGrad = ctx.createRadialGradient(0, 0, moonR * 0.2, 0, 0, moonR * 1.45);
        moonGlowGrad.addColorStop(0, '#caffbf');
        moonGlowGrad.addColorStop(0.55, '#84ff9f');
        moonGlowGrad.addColorStop(1, 'rgba(0, 229, 255, 0)');

        beamCyan = ctx.createLinearGradient(0, topY, 0, judgeY);
        beamCyan.addColorStop(0, 'rgba(0, 229, 255, 0)');
        beamCyan.addColorStop(1, 'rgba(0, 229, 255, 0.38)');

        beamGreen = ctx.createLinearGradient(0, topY, 0, judgeY);
        beamGreen.addColorStop(0, 'rgba(0, 229, 255, 0)');
        beamGreen.addColorStop(1, 'rgba(132, 255, 159, 0.38)');
      }

      ctx.save();
      ctx.scale(dpr, dpr);

      // End-of-song finisher
      if (st.finaleActive) {
        st.finaleTimer += dt;
        const duration = 2.4;
        drawAllOutAttackFinale(ctx, w, h, st.pendingResult?.rank ?? 'C', Math.min(1, st.finaleTimer / duration));
        updateAndDrawGlassShards(ctx, st.glassShards, dt);
        ctx.restore();
        if (st.finaleTimer >= duration) {
          completeAndProceedToResults();
          return;
        }
        rafId = requestAnimationFrame(render);
        return;
      }

      // Countdown state (3 · 2 · 1) on Start or Resume
      if (!st.paused && !isLoading && st.countdownTimer > 0) {
        st.countdownTimer -= dt;
        const stepSec = st.countdownMax / 3;
        const curNum = Math.max(1, Math.ceil(st.countdownTimer / stepSec));
        if (curNum < st.countdownBeatShown && st.countdownTimer > 0) {
          st.countdownBeatShown = curNum;
          audioEngine.playMetronomeClick(curNum === 1);
        }

        if (st.countdownMode === 'start') {
          st.smoothTimeMs += dt * 1000;
        }

        if (st.countdownTimer <= 0) {
          const finishedMode = st.countdownMode;
          st.countdownTimer = 0;
          st.countdownMode = 'none';
          if (finishedMode === 'start') {
            const startedSync = audioEngine.playCachedSongSync(song, 0, () => finishSong());
            if (startedSync) {
              st.smoothTimeMs = audioEngine.getCurrentTimeMs() - cfg.audioOffsetMs;
              st.clockInitialized = true;
              st.songPlaybackStarted = true;
            } else {
              st.clockInitialized = false;
              audioEngine.playSong(song, 0, () => finishSong()).catch(() => {});
            }
          } else if (finishedMode === 'resume') {
            st.clockInitialized = false;
            audioEngine.resumeSong();
          }
        }
      }

      // Phase-Locked Smooth Visual Clock: eliminates WebAudio discrete quantum judder!
      const audioPlaying = audioEngine.isPlaying();
      if (audioPlaying && !st.paused && st.countdownTimer <= 0) {
        st.songPlaybackStarted = true;
      }

      const rawAudioMs = audioEngine.getCurrentTimeMs() - cfg.audioOffsetMs;
      if (st.countdownTimer > 0) {
        // Keep countdown smoothTimeMs untouched (scrolling -1800->0 on start, or frozen on resume)
      } else if (st.songPlaybackStarted && !audioPlaying && !st.paused && !isLoading) {
        // Audio ended natively (even if onended event lagged or hwLat shifted): do not rewind smoothTimeMs!
      } else if (st.paused || isLoading || !audioPlaying) {
        st.smoothTimeMs = rawAudioMs;
        st.clockInitialized = true;
      } else if (!st.clockInitialized) {
        st.smoothTimeMs = rawAudioMs;
        st.clockInitialized = true;
      } else {
        st.smoothTimeMs += dt * 1000;
        const drift = rawAudioMs - st.smoothTimeMs;
        if (Math.abs(drift) > 35) {
          st.smoothTimeMs = rawAudioMs;
        } else {
          st.smoothTimeMs += drift * 0.16;
        }
      }

      const nowMs = st.smoothTimeMs;
      const durationSec = Math.max(1, audioEngine.getDurationSec() || song.durationSec);
      const progress = Math.min(1, Math.max(0, (nowMs + cfg.audioOffsetMs) / (durationSec * 1000)));

      if (!st.paused && !st.finished && !isLoading && st.countdownTimer <= 0) {
        for (let c = 0; c < 4; c++) {
          if (st.laneHitFlash[c] > 0) st.laneHitFlash[c] = Math.max(0, st.laneHitFlash[c] - dt);
        }
        while (
          st.firstActiveIdx < st.notes.length &&
          (st.notes[st.firstActiveIdx].missed ||
            (st.notes[st.firstActiveIdx].hit && !st.notes[st.firstActiveIdx].holding))
        ) {
          st.firstActiveIdx++;
        }

        for (let idx = st.firstActiveIdx; idx < st.notes.length; idx++) {
          const n = st.notes[idx];
          if (n.timeMs - nowMs > 600 && !n.holding) break;
          if (!n.hit && !n.missed && nowMs - n.timeMs > MISS_AFTER) {
            n.missed = true;
            applyJudgment('MISS', n, centerX - botW / 2 + (botW / 4) * (n.lane + 0.5), judgeY, nowMs);
            if (st.failed) break;
          }
          if (n.holding && n.durationMs && !n.holdCompleted) {
            const endMs = n.timeMs + n.durationMs;
            if (nowMs >= endMs) {
              n.holding = false;
              n.holdCompleted = true;
              st.score += 500;
              st.combo += 1;
              if (st.combo > st.maxCombo) st.maxCombo = st.combo;
              const hx = centerX - botW / 2 + (botW / 4) * (n.lane + 0.5);
              st.laneHitFlash[n.lane] = 0.24;
              st.laneHitColor[n.lane] = '#84ff9f';
              st.judges.push({
                text: 'HOLD!',
                subText: '+500',
                color: '#84ff9f',
                x: hx,
                y: judgeY - 26,
                age: 0,
              });
              spawnParticles(hx, judgeY, '#84ff9f', 12, true);
            } else if (nowMs - (n.lastTickMs || n.timeMs) >= 120) {
              n.lastTickMs = nowMs;
              const fever = nowMs < st.theurgyActiveUntilMs;
              st.score += fever ? 240 : 120;
              if (!fever) st.theurgy = Math.min(100, st.theurgy + 0.8);
            }
          }
        }

        if (st.theurgy >= 100 && nowMs >= st.theurgyActiveUntilMs) {
          activateTheurgy(nowMs);
        }

        if (st.cutIn) {
          st.cutIn.timer -= dt;
          if (st.cutIn.timer <= 0) st.cutIn = null;
        }

        if (
          st.firstActiveIdx >= st.notes.length &&
          st.notes.length > 0 &&
          nowMs > st.lastNoteEndMs + 1600
        ) {
          const spec = audioEngine.getFrequencySpectrum();
          let maxBin = 0;
          for (let k = 0; k < spec.length; k++) {
            if (spec[k] > maxBin) maxBin = spec[k];
          }
          st.postChartSilenceSec = maxBin < 10 ? st.postChartSilenceSec + dt : 0;
        } else {
          st.postChartSilenceSec = 0;
        }

        const audioEndedNow = st.songPlaybackStarted && !audioPlaying;
        const timeExceeded = durationSec > 1 && nowMs + cfg.audioOffsetMs >= durationSec * 1000 + 180;
        const deadAirAfterChart = st.postChartSilenceSec >= 1.4;
        if (audioEndedNow || timeExceeded || deadAirAfterChart) {
          finishSong();
        }
      }

      const isFever = nowMs < st.theurgyActiveUntilMs;
      const trackColor = isFever ? '#ffe047' : st.combo >= 50 ? '#84ff9f' : ACCENT;

      // 1. Background (using cached gradient!)
      ctx.fillStyle = (isFever ? bgGradFever : bgGradNormal) || '#020716';
      ctx.fillRect(0, 0, w, h);
      drawTartarusClockworkBg(ctx, w, h, nowPerf, st.combo, ACCENT, isFever);

      ctx.save();
      ctx.globalAlpha = isFever ? 0.13 : 0.1;
      ctx.fillStyle = isFever ? '#ffe047' : ACCENT;
      const waveShift = (nowPerf * 0.04) % 240;
      ctx.beginPath();
      ctx.moveTo(-120 + waveShift, h);
      ctx.lineTo(w * 0.55 + waveShift, -40);
      ctx.lineTo(w * 0.72 + waveShift, -40);
      ctx.lineTo(40 + waveShift, h);
      ctx.closePath();
      ctx.fill();
      ctx.restore();

      // Moon + spectrum ring
      const moonX = w * 0.86;
      const moonY = h * 0.25;
      const moonR = Math.min(w, h) * 0.16;
      const spectrum = audioEngine.getFrequencySpectrum();
      ctx.save();
      ctx.translate(moonX, moonY);
      for (let i = 0; i < 28; i++) {
        const val = spectrum[i] / 255;
        const ang = (i / 28) * Math.PI * 2 + nowPerf * 0.0004;
        ctx.strokeStyle = isFever ? '#ffe047' : i % 2 === 0 ? '#00e5ff' : '#84ff9f';
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        ctx.moveTo(Math.cos(ang) * (moonR + 5), Math.sin(ang) * (moonR + 5));
        ctx.lineTo(Math.cos(ang) * (moonR + 8 + val * 36), Math.sin(ang) * (moonR + 8 + val * 36));
        ctx.stroke();
      }
      ctx.fillStyle = moonGlowGrad || '#84ff9f';
      ctx.beginPath();
      ctx.arc(0, 0, moonR * 1.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#071b3d';
      ctx.beginPath();
      ctx.arc(moonR * 0.28, -moonR * 0.16, moonR * 0.76, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Banner & Glass Shards (drawn strictly BEHIND the opaque highway so notes stay 100% crisp!)
      if (st.cutIn) {
        const c = st.cutIn;
        drawCutInBanner(ctx, w, h, c.title, c.subtitle, c.color, c.timer, c.maxTimer, nowPerf, c.big);
      }
      updateAndDrawGlassShards(ctx, st.glassShards, dt);

      // 2. Highway
      const approachMs = 1000 / cfg.noteSpeed;
      const slopeRatio = (h - topY) / (judgeY - topY);
      const bottomEdgeW = topW + (botW - topW) * slopeRatio;

      if (st.combo >= 25 || isFever) {
        ctx.save();
        ctx.strokeStyle = isFever ? '#ffe047' : '#00e5ff';
        ctx.globalAlpha = 0.22 + Math.sin(nowPerf * 0.01) * 0.1;
        ctx.lineWidth = 7;
        ctx.beginPath();
        ctx.moveTo(centerX - topW / 2, topY);
        ctx.lineTo(centerX - bottomEdgeW / 2, h);
        ctx.moveTo(centerX + topW / 2, topY);
        ctx.lineTo(centerX + bottomEdgeW / 2, h);
        ctx.stroke();
        ctx.restore();
      }

      ctx.save();
      ctx.fillStyle = 'rgba(2, 8, 22, 0.94)';
      ctx.strokeStyle = trackColor;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.moveTo(centerX - topW / 2, topY);
      ctx.lineTo(centerX + topW / 2, topY);
      ctx.lineTo(centerX + bottomEdgeW / 2, h);
      ctx.lineTo(centerX - bottomEdgeW / 2, h);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();

      const pcLabels = (cfg.keybinds || DEFAULT_KEYBINDS).map(formatKeyLabel);
      const touchLabels = ['1', '2', '3', '4'];
      const touchZones: [number, number][] = [
        [6, div1],
        [div1, div2],
        [div2, div3],
        [div3, w - 6],
      ];

      // Precompute active hold state per lane in O(active slice) instead of 4x full-array .some()
      const holdingPerLane: [boolean, boolean, boolean, boolean] = [false, false, false, false];
      for (let idx = st.firstActiveIdx; idx < st.notes.length; idx++) {
        const n = st.notes[idx];
        if (n.timeMs > nowMs + 300) break;
        if (n.holding && !n.holdCompleted) holdingPerLane[n.lane] = true;
      }

      for (let c = 0; c < 4; c++) {
        const colColor = LANE_COLORS[c];
        const isHeld = st.lanePressed[c];
        const tL = c / 4;
        const tR = (c + 1) / 4;
        const xTopL = centerX - topW / 2 + topW * tL;
        const xTopR = centerX - topW / 2 + topW * tR;
        const xJudgeL = centerX - botW / 2 + botW * tL;
        const xJudgeR = centerX - botW / 2 + botW * tR;
        const xBotL = centerX - bottomEdgeW / 2 + bottomEdgeW * tL;

        if (isHeld) {
          ctx.fillStyle = (c === 1 || c === 2 ? beamGreen : beamCyan) || 'rgba(0, 229, 255, 0.28)';
          ctx.beginPath();
          ctx.moveTo(xTopL, topY);
          ctx.lineTo(xTopR, topY);
          ctx.lineTo(xJudgeR, judgeY);
          ctx.lineTo(xJudgeL, judgeY);
          ctx.closePath();
          ctx.fill();
        }

        if (c > 0) {
          ctx.strokeStyle = c === 2 ? 'rgba(255, 255, 255, 0.34)' : 'rgba(0, 229, 255, 0.22)';
          ctx.lineWidth = c === 2 ? 2 : 1.5;
          ctx.beginPath();
          ctx.moveTo(xTopL, topY);
          ctx.lineTo(xBotL, h);
          ctx.stroke();
        }

        const rx = (xJudgeL + xJudgeR) * 0.5;
        const rw = (xJudgeR - xJudgeL) * 0.86;
        const flash = st.laneHitFlash[c];
        const flashCol = st.laneHitColor[c];
        const holdingNow = holdingPerLane[c];

        if (flash > 0) {
          const p = 1 - flash / 0.24;
          ctx.save();
          ctx.globalAlpha = Math.max(0, 1 - p);
          ctx.strokeStyle = flashCol;
          ctx.lineWidth = 3;
          const expand = p * 22;
          ctx.strokeRect(
            rx - rw / 2 - expand * 0.5,
            judgeY - 7 - expand * 0.4,
            rw + expand,
            14 + expand * 0.8
          );
          ctx.restore();
        }
        if (holdingNow) {
          const pulse = 3 + Math.sin(nowPerf * 0.03) * 2;
          ctx.save();
          ctx.strokeStyle = '#ffffff';
          ctx.globalAlpha = 0.75;
          ctx.lineWidth = 2.5;
          ctx.strokeRect(rx - rw / 2 - pulse, judgeY - 9 - pulse * 0.5, rw + pulse * 2, 18 + pulse);
          ctx.restore();
        }

        ctx.fillStyle =
          flash > 0
            ? flashCol
            : holdingNow
            ? '#ffffff'
            : isHeld
            ? '#ffffff'
            : `${colColor}33`;
        ctx.strokeStyle = flash > 0 ? '#ffffff' : isHeld ? '#ffffff' : colColor;
        ctx.lineWidth = isHeld || flash > 0 ? 3.5 : 2.5;
        ctx.fillRect(rx - rw / 2, judgeY - 7, rw, 14);
        ctx.strokeRect(rx - rw / 2, judgeY - 7, rw, 14);

        if (st.isTouchMode || cfg.showTouchHints) {
          const [zL, zR] = st.isTouchMode ? touchZones[c] : [xJudgeL + 3, xJudgeR - 3];
          const padTop = judgeY + 14;
          const padH = h - padTop - 6;
          ctx.fillStyle = isHeld
            ? `${colColor}55`
            : c % 2 === 0
            ? 'rgba(0, 229, 255, 0.11)'
            : 'rgba(132, 255, 159, 0.09)';
          ctx.strokeStyle = isHeld ? '#ffffff' : `${colColor}88`;
          ctx.lineWidth = isHeld ? 3 : 1.5;
          ctx.fillRect(zL + 2, padTop, zR - zL - 4, padH);
          ctx.strokeRect(zL + 2, padTop, zR - zL - 4, padH);
          ctx.fillStyle = isHeld ? '#ffffff' : colColor;
          ctx.font = 'italic 900 17px "Chakra Petch", sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(st.isTouchMode ? touchLabels[c] : pcLabels[c], (zL + zR) * 0.5, padTop + padH * 0.64);
        }
      }

      if (st.isTouchMode) {
        [div1, div2, div3].forEach((dx, idx) => {
          ctx.strokeStyle = idx === 1 ? 'rgba(255,255,255,0.45)' : 'rgba(0,229,255,0.35)';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(dx, judgeY - 20);
          ctx.lineTo(dx, h);
          ctx.stroke();
        });
      }
      ctx.textAlign = 'left';

      // Notes (constant linear speed, scanning only active slice!)
      const project = (frac: number) => {
        const p = Math.max(0, frac);
        return {
          y: topY + (judgeY - topY) * p,
          wSpan: topW + (botW - topW) * p,
          scale: 0.48 + 0.52 * p,
        };
      };

      for (let idx = st.firstActiveIdx; idx < st.notes.length; idx++) {
        const n = st.notes[idx];
        if (n.missed || (n.hit && !n.holding && !n.holdReleased)) continue;
        if (n.holdReleased && n.durationMs && nowMs > n.timeMs + n.durationMs) continue;
        const dtMs = n.timeMs - nowMs;
        if (dtMs > approachMs) break;
        if (dtMs < -250 && !n.holding && !n.holdReleased) continue;

        const head = project(n.holding ? 1 : 1 - dtMs / approachMs);
        const colFrac = (n.lane + 0.5) / 4;
        const nx = centerX - head.wSpan / 2 + head.wSpan * colFrac;
        const noteW = (head.wSpan / 4) * 0.84;
        const noteH = Math.max(10, 22 * head.scale);

        if (n.type === 'hold' && n.durationMs && !n.holdCompleted) {
          const tailDt = n.timeMs + n.durationMs - nowMs;
          const tail = project(Math.max(0, Math.min(1, 1 - tailDt / approachMs)));
          const tx = centerX - tail.wSpan / 2 + tail.wSpan * colFrac;
          const tailW = (tail.wSpan / 4) * 0.56;
          if (n.holdReleased) {
            ctx.fillStyle = 'rgba(148, 163, 184, 0.24)';
          } else if (n.holding) {
            ctx.fillStyle =
              n.lane === 1 || n.lane === 2
                ? 'rgba(132, 255, 159, 0.82)'
                : 'rgba(0, 229, 255, 0.82)';
          } else {
            ctx.fillStyle =
              n.lane === 1 || n.lane === 2
                ? 'rgba(132, 255, 159, 0.5)'
                : 'rgba(0, 229, 255, 0.5)';
          }
          ctx.beginPath();
          ctx.moveTo(tx - tailW / 2, tail.y);
          ctx.lineTo(tx + tailW / 2, tail.y);
          ctx.lineTo(nx + noteW * 0.38, head.y);
          ctx.lineTo(nx - noteW * 0.38, head.y);
          ctx.closePath();
          ctx.fill();
        }

        if (!n.holdReleased) {
          const col = n.type === 'shift' ? '#ffe047' : n.type === 'theurgy' ? '#ff4d94' : LANE_COLORS[n.lane];
          ctx.fillStyle = col;
          ctx.fillRect(nx - noteW / 2, head.y - noteH / 2, noteW, noteH);
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(nx - noteW * 0.35, head.y - noteH * 0.18, noteW * 0.7, noteH * 0.36);
          ctx.strokeStyle = '#020617';
          ctx.lineWidth = 1.5;
          ctx.strokeRect(nx - noteW / 2, head.y - noteH / 2, noteW, noteH);
        }
      }
      ctx.restore();

      // 3. Effects (only clean hit ripples, particles & judgments in foreground)
      for (let i = st.touchRipples.length - 1; i >= 0; i--) {
        const tr = st.touchRipples[i];
        tr.age += dt;
        if (tr.age > 0.28) {
          st.touchRipples.splice(i, 1);
          continue;
        }
        const prog = tr.age / 0.28;
        ctx.save();
        ctx.globalAlpha = 1 - prog;
        ctx.strokeStyle = tr.color;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(tr.x, tr.y, 10 + prog * 34, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      for (let i = st.particles.length - 1; i >= 0; i--) {
        const p = st.particles[i];
        p.x += p.vx;
        p.y += p.vy;
        p.vy += 0.14;
        p.rot += p.vRot;
        p.alpha -= dt * 2.1;
        if (p.alpha <= 0) {
          st.particles.splice(i, 1);
          continue;
        }
        ctx.save();
        ctx.globalAlpha = Math.max(0, p.alpha);
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        ctx.fillStyle = p.color;
        if (p.shard) {
          ctx.beginPath();
          ctx.moveTo(0, -p.size);
          ctx.lineTo(p.size * 0.75, p.size * 0.6);
          ctx.lineTo(-p.size * 0.65, p.size * 0.4);
          ctx.closePath();
          ctx.fill();
        } else {
          ctx.fillRect(-p.size / 2, -p.size / 2, p.size, p.size);
        }
        ctx.restore();
      }

      for (let i = st.judges.length - 1; i >= 0; i--) {
        const j = st.judges[i];
        j.age += dt;
        j.y -= dt * 36;
        if (j.age > 0.58) {
          st.judges.splice(i, 1);
          continue;
        }
        ctx.save();
        ctx.globalAlpha = Math.max(0, 1 - j.age / 0.58);
        ctx.font = 'italic 900 22px "Anton", "Chakra Petch", sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = '#020617';
        ctx.fillText(j.text, j.x + 2, j.y + 2);
        ctx.fillStyle = j.color;
        ctx.fillText(j.text, j.x, j.y);
        if (j.subText) {
          ctx.font = 'italic 700 12px "Chakra Petch", sans-serif';
          ctx.fillStyle = '#ffffff';
          ctx.fillText(j.subText, j.x, j.y + 16);
        }
        ctx.restore();
      }

      // 4. HUD Pro (Progress, Timing Error Bar, Live Accuracy & Elapsed Time)
      ctx.fillStyle = 'rgba(255,255,255,0.12)';
      ctx.fillRect(0, 0, w, 5);
      ctx.fillStyle = isFever ? '#ffe047' : ACCENT;
      ctx.fillRect(0, 0, w * progress, 5);

      // Compact Early / Late Timing Error Bar right below top progress bar (super easy to read without hiding notes!)
      const barW = Math.min(200, w * 0.24);
      const barX = centerX - barW * 0.5;
      const barY = 18;
      ctx.save();
      ctx.fillStyle = 'rgba(2, 10, 28, 0.72)';
      ctx.fillRect(barX, barY - 5, barW, 10);
      // Center PERFECT zone highlight (±50ms out of ±142ms)
      const perfHalfW = (PERFECT_WIN / GOOD_WIN) * (barW * 0.5);
      ctx.fillStyle = 'rgba(0, 229, 255, 0.24)';
      ctx.fillRect(centerX - perfHalfW, barY - 4, perfHalfW * 2, 8);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.65)';
      ctx.fillRect(centerX - 1, barY - 6, 2, 12);

      for (let i = st.timingMarks.length - 1; i >= 0; i--) {
        const tm = st.timingMarks[i];
        tm.age += dt;
        if (tm.age > 2.2) {
          st.timingMarks.splice(i, 1);
          continue;
        }
        const norm = Math.max(-1, Math.min(1, tm.deltaMs / GOOD_WIN));
        const mx = centerX + norm * (barW * 0.48);
        ctx.globalAlpha = Math.max(0.15, 1 - tm.age / 2.2);
        ctx.fillStyle = tm.color;
        ctx.fillRect(mx - 1.5, barY - 5, 3, 10);
      }
      ctx.globalAlpha = 0.75;
      ctx.font = '700 9px "Chakra Petch", sans-serif';
      ctx.fillStyle = '#94a3b8';
      ctx.textAlign = 'right';
      ctx.fillText('EARLY', barX - 5, barY + 3);
      ctx.textAlign = 'left';
      ctx.fillText('LATE', barX + barW + 5, barY + 3);
      if (st.timingCount >= 3) {
        const avgMs = Math.round(st.timingSumMs / st.timingCount);
        ctx.textAlign = 'center';
        ctx.fillStyle = Math.abs(avgMs) <= 15 ? '#84ff9f' : '#fde047';
        ctx.fillText(`${avgMs >= 0 ? '+' : ''}${avgMs}ms`, centerX, barY + 16);
      }
      ctx.restore();

      ctx.save();
      ctx.translate(22, 14);
      ctx.transform(1, 0, -0.22, 1, 0, 0);
      ctx.fillStyle = 'rgba(2, 10, 28, 0.86)';
      ctx.strokeStyle = trackColor;
      ctx.lineWidth = 2;
      ctx.fillRect(0, 0, 232, 60);
      ctx.strokeRect(0, 0, 232, 60);
      ctx.fillStyle = trackColor;
      ctx.fillRect(0, 0, 7, 60);

      ctx.fillStyle = '#ffffff';
      ctx.font = 'italic 800 13px "Chakra Petch", sans-serif';
      ctx.fillText(
        `${formatClockSec((nowMs + cfg.audioOffsetMs) / 1000)} / ${formatClockSec(durationSec)}`,
        14,
        19
      );

      ctx.fillStyle = 'rgba(255,255,255,0.16)';
      ctx.fillRect(14, 27, 136, 7);
      ctx.fillStyle = st.hp > 35 ? '#38bdf8' : '#fb7185';
      ctx.fillRect(14, 27, 1.36 * st.hp, 7);
      ctx.font = '700 10px "Chakra Petch", sans-serif';
      ctx.fillStyle = '#bae6fd';
      ctx.fillText(`HP ${Math.round(st.hp)}%`, 156, 34);

      const feverLeft = isFever ? (st.theurgyActiveUntilMs - nowMs) / THEURGY_DURATION_MS : 0;
      ctx.fillStyle = 'rgba(255,255,255,0.16)';
      ctx.fillRect(14, 42, 136, 9);
      ctx.fillStyle = isFever ? '#ffe047' : ACCENT;
      ctx.fillRect(14, 42, 1.36 * (isFever ? feverLeft * 100 : st.theurgy), 9);
      ctx.fillStyle = isFever ? '#ffe047' : '#7dd3fc';
      ctx.fillText(isFever ? 'ALL-OUT x2!' : `THEURGY ${Math.floor(st.theurgy)}%`, 156, 50);
      ctx.restore();

      const scoreRightX = w - (st.isTouchMode ? 116 : 76);
      if (st.score !== st.lastFormattedScoreVal) {
        st.lastFormattedScoreVal = st.score;
        st.lastFormattedScoreStr = st.score.toLocaleString('pt-BR').padStart(7, '0');
      }
      ctx.save();
      ctx.textAlign = 'right';
      ctx.font = 'italic 900 26px "Anton", sans-serif';
      ctx.fillStyle = '#ffffff';
      ctx.fillText(st.lastFormattedScoreStr, scoreRightX, 36);
      ctx.font = 'italic 800 13px "Chakra Petch", sans-serif';
      ctx.fillStyle = '#84ff9f';
      ctx.fillText(`${st.liveAccuracyStr}  •  ${difficulty.toUpperCase()}`, scoreRightX, 53);

      if (st.combo >= 2) {
        const pulse = 1 + Math.sin(nowPerf * 0.02) * 0.05;
        ctx.translate(w - 28, h * 0.45);
        ctx.scale(pulse, pulse);
        ctx.font = 'italic 900 44px "Anton", sans-serif';
        ctx.fillStyle = isFever ? '#ffe047' : ACCENT;
        ctx.fillText(`${st.combo}`, 0, 0);
        ctx.font = 'italic 800 12px "Chakra Petch", sans-serif';
        ctx.fillStyle = '#ffffff';
        ctx.fillText('COMBO', 0, 16);
      }
      ctx.restore();

      // Countdown 3 · 2 · 1 Overlay
      if (st.countdownTimer > 0 && !st.paused && !isLoading) {
        const stepSec = st.countdownMax / 3;
        const num = Math.max(1, Math.ceil(st.countdownTimer / stepSec));
        const frac = (st.countdownTimer % stepSec) / stepSec;
        const scale = 1 + frac * 0.35;

        ctx.save();
        ctx.translate(centerX, h * 0.44);
        ctx.scale(scale, scale);
        ctx.textAlign = 'center';
        ctx.font = 'italic 900 72px "Anton", sans-serif';
        ctx.fillStyle = '#020617';
        ctx.fillText(`${num}`, 4, 4);
        ctx.fillStyle = num === 1 ? '#84ff9f' : '#00e5ff';
        ctx.fillText(`${num}`, 0, 0);
        ctx.font = 'italic 800 13px "Chakra Petch", sans-serif';
        ctx.fillStyle = '#ffffff';
        ctx.fillText(
          st.countdownMode === 'resume' ? 'RETOMANDO...' : 'PREPARE-SE!',
          0,
          24
        );
        ctx.restore();
      }

        ctx.restore();
      } catch (err) {
        console.error('[RhythmStage render error]', err);
        try {
          ctx.restore();
        } catch {
          // ignore unbalanced restore after transient failure
        }
      }
      rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, [activateTheurgy, applyJudgment, completeAndProceedToResults, difficulty, finishSong, song, spawnParticles]);

  return (
    <div className="stage-root">
      <canvas
        ref={canvasRef}
        className="stage-canvas"
        onTouchStart={onCanvasTouchStart}
        onTouchMove={onCanvasTouchMove}
        onTouchEnd={onCanvasTouchEnd}
        onTouchCancel={onCanvasTouchEnd}
      />

      <button className="stage-pause-btn" onClick={togglePause} aria-label="Pausar">
        <Pause size={20} />
      </button>

      {loadingAudio && (
        <div className="stage-overlay">
          <div className="p3r-modal-card">
            <div className="p3r-tag">DARK HOUR SYNCHRONIZING</div>
            <h2>PREPARANDO FAIXA DE ÁUDIO...</h2>
          </div>
        </div>
      )}

      {isGameOver && (
        <div className="stage-overlay">
          <div className="p3r-modal-card gameover">
            <div className="p3r-tag danger-tag">DARK HOUR CONSUMED // HP 0%</div>
            <h2>FIM DE COMBATE (GAME OVER)</h2>
            <p className="pause-hint">
              Progresso: <strong>{failStats.pct}%</strong> da faixa • Score:{' '}
              <strong>{failStats.score.toLocaleString('pt-BR')}</strong> • Precisão:{' '}
              <strong>{failStats.acc}</strong>
            </p>
            <div className="pause-actions">
              <button className="p3r-btn primary" onClick={startNewRun}>
                <RotateCcw size={18} /> TENTAR DE NOVO
              </button>
              <button
                className="p3r-btn"
                onClick={() => {
                  onUpdateSettings({ ...settings, noFail: true });
                  startNewRun();
                }}
              >
                ATIVAR MODO SEM FALHA
              </button>
              <button
                className="p3r-btn danger"
                onClick={() => {
                  audioEngine.stopSong();
                  onExit();
                }}
              >
                <LogOut size={18} /> VOLTAR AO MENU
              </button>
            </div>
          </div>
        </div>
      )}

      {isPaused && !isGameOver && (
        <div className="stage-overlay">
          <div className="p3r-modal-card">
            <div className="p3r-tag">TARTARUS PAUSE MENU</div>
            <h2>PAUSA</h2>
            <p className="pause-hint">
              iPhone: toque nos pads 1 · 2 · 3 · 4 | PC:{' '}
              {(settings.keybinds || DEFAULT_KEYBINDS).map(formatKeyLabel).join(' · ')} — o THEURGY
              ativa sozinho quando a barra enche.
            </p>
            <div className="pause-volume-grid">
              <label className="setting-row">
                <span>
                  <Volume2 size={14} /> Volume da Música ({Math.round(settings.musicVolume * 100)}%)
                </span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={settings.musicVolume}
                  onChange={(e) => {
                    const musicVolume = Number(e.target.value);
                    audioEngine.setAudioPreferences(
                      musicVolume,
                      settings.sfxVolume,
                      settings.hitSoundMode
                    );
                    onUpdateSettings({ ...settings, musicVolume });
                  }}
                />
              </label>

              <label className="setting-row">
                <span>Volume de Efeitos ({Math.round(settings.sfxVolume * 100)}%)</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={settings.sfxVolume}
                  onChange={(e) => {
                    const sfxVolume = Number(e.target.value);
                    audioEngine.setAudioPreferences(
                      settings.musicVolume,
                      sfxVolume,
                      settings.hitSoundMode
                    );
                    onUpdateSettings({ ...settings, sfxVolume });
                  }}
                />
              </label>
            </div>

            <div className="setting-row" style={{ marginTop: 12 }}>
              <span>
                Sincronia das Notas ({settings.audioOffsetMs > 0 ? '+' : ''}
                {settings.audioOffsetMs} ms)
              </span>
              <div className="diff-row" style={{ marginTop: 6 }}>
                <button
                  type="button"
                  className="diff-pill"
                  onClick={() =>
                    onUpdateSettings({
                      ...settings,
                      audioOffsetMs: Math.max(-200, settings.audioOffsetMs - 10),
                    })
                  }
                >
                  −10 ms
                </button>
                <button
                  type="button"
                  className="diff-pill"
                  onClick={() => onUpdateSettings({ ...settings, audioOffsetMs: 0 })}
                >
                  ZERAR
                </button>
                <button
                  type="button"
                  className="diff-pill"
                  onClick={() =>
                    onUpdateSettings({
                      ...settings,
                      audioOffsetMs: Math.min(250, settings.audioOffsetMs + 10),
                    })
                  }
                >
                  +10 ms
                </button>
              </div>
              <p className="pause-hint">
                Notas chegando ANTES do som da guitarra: use +10 ms. Chegando DEPOIS: use −10 ms.
                Latência que o dispositivo já informa: {audioEngine.getLatencyCompensationMs()} ms.
              </p>
            </div>

            <div className="pause-actions">
              <button className="p3r-btn primary" onClick={togglePause}>
                <Play size={18} /> CONTINUAR
              </button>
              <button className="p3r-btn" onClick={onToggleHitSound}>
                SOM TECLA:{' '}
                {settings.hitSoundMode === 'off'
                  ? 'MUDO'
                  : settings.hitSoundMode === 'soft'
                  ? 'SUAVE'
                  : 'TAMBORIM'}
              </button>
              <button className="p3r-btn" onClick={startNewRun}>
                <RotateCcw size={18} /> REINICIAR
              </button>
              <button
                className="p3r-btn danger"
                onClick={() => {
                  audioEngine.stopSong();
                  onExit();
                }}
              >
                <LogOut size={18} /> MENU
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
