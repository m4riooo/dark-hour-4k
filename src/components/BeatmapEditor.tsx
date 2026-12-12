import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Play,
  Pause,
  Save,
  Trash2,
  Download,
  Upload,
  Wand2,
  ArrowLeft,
  Undo2,
  ZoomIn,
  ZoomOut,
  Volume2,
  VolumeX,
  SkipBack,
} from 'lucide-react';
import { BeatNote, Difficulty, NoteType, SongTrack } from '../types';
import { audioEngine } from '../audio/audioEngine';
import { analyzeAudioBufferAsync } from '../audio/beatAnalysis';
import { CURRENT_CHART_VERSION } from '../audio/beatDetector';
import { DEFAULT_KEYBINDS, formatKeyLabel } from '../utils/keybinds';
import { sanitizeNotes } from '../utils/songValidation';

interface BeatmapEditorProps {
  song: SongTrack;
  difficulty: Difficulty;
  keybinds?: [string, string, string, string];
  onSaveChart: (difficulty: Difficulty, updatedNotes: BeatNote[]) => void;
  onBack: () => void;
}

type SnapDiv = 1 | 2 | 4 | 0; // 1 = 1/4, 2 = 1/8, 4 = 1/16, 0 = Free

const LANE_COLORS = ['#00e5ff', '#84ff9f', '#84ff9f', '#00e5ff'] as const;
const RULER_H = 24;

function formatTime(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rem = (s % 60).toFixed(1);
  return `${m}:${Number(rem) < 10 ? '0' : ''}${rem}`;
}

export const BeatmapEditor: React.FC<BeatmapEditorProps> = ({
  song,
  difficulty,
  keybinds = DEFAULT_KEYBINDS,
  onSaveChart,
  onBack,
}) => {
  const laneLabels = useMemo(
    () => keybinds.map((k, idx) => `${idx + 1} · ${formatKeyLabel(k)}`),
    [keybinds]
  );
  const [editDiff, setEditDiff] = useState<Difficulty>(difficulty);
  const [notes, setNotes] = useState<BeatNote[]>(() =>
    [...(song.charts[difficulty] || [])].sort((a, b) => a.timeMs - b.timeMs)
  );
  const [undoStack, setUndoStack] = useState<BeatNote[][]>([]);
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null);

  const [brushType, setBrushType] = useState<NoteType>('tap');
  const [snapDiv, setSnapDiv] = useState<SnapDiv>(2); // default 1/8 beat snap
  const [gridOffsetMs, setGridOffsetMs] = useState<number>(0);
  const [playbackRate, setPlaybackRate] = useState<1 | 0.75>(1);
  const [pxPerSec, setPxPerSec] = useState<number>(150);
  const [guideHitsound, setGuideHitsound] = useState<boolean>(true);

  const [isPlaying, setIsPlaying] = useState(false);
  const [playheadMs, setPlayheadMs] = useState<number>(0);
  const [durationMs, setDurationMs] = useState<number>(() => Math.max(1000, song.durationSec * 1000));
  const [peaks, setPeaks] = useState<Float32Array | null>(null);
  const [statusMsg, setStatusMsg] = useState<string>(
    'Clique na pista para criar notas, arraste para mover, botão direito/Apagar para remover.'
  );

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const notesRef = useRef<BeatNote[]>(notes);
  notesRef.current = notes;
  const playheadRef = useRef<number>(playheadMs);
  playheadRef.current = playheadMs;
  const prevTickTimeRef = useRef<number>(0);

  // Drag interaction state
  const dragRef = useRef<{
    mode: 'none' | 'move' | 'holdResize' | 'scrub';
    noteId?: string;
    startTimeMs?: number;
  }>({ mode: 'none' });

  const beatMs = useMemo(() => 60000 / Math.max(40, song.bpm || 120), [song.bpm]);

  // Estimate initial grid offset from first built-in/custom chart note if available
  useEffect(() => {
    const src = [...(song.charts[editDiff] || [])].sort((a, b) => a.timeMs - b.timeMs);
    setNotes(src);
    setUndoStack([]);
    setSelectedNoteId(null);
    if (src.length > 0) {
      setGridOffsetMs(Math.round(src[0].timeMs % (60000 / Math.max(40, song.bpm))));
    } else {
      setGridOffsetMs(0);
    }
  }, [editDiff, song]);

  // Decode song & compute 200Hz waveform peaks for crisp visual alignment
  useEffect(() => {
    let cancelled = false;
    setPeaks(null);
    audioEngine.stopSong();
    setIsPlaying(false);
    setPlayheadMs(0);

    audioEngine
      .prepareSongBuffer(song)
      .then((buf) => {
        if (cancelled) return;
        const durMs = Math.round(buf.duration * 1000);
        setDurationMs(durMs);

        const peaksPerSec = 200; // 5ms resolution
        const numPeaks = Math.max(100, Math.ceil(buf.duration * peaksPerSec));
        const out = new Float32Array(numPeaks);
        const ch0 = buf.getChannelData(0);
        const ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : ch0;
        const step = buf.sampleRate / peaksPerSec;

        let maxP = 0.001;
        for (let i = 0; i < numPeaks; i++) {
          const s0 = Math.floor(i * step);
          const s1 = Math.min(ch0.length, Math.floor((i + 1) * step));
          let pk = 0;
          for (let s = s0; s < s1; s += 2) {
            const v = Math.abs(ch0[s] + ch1[s]) * 0.5;
            if (v > pk) pk = v;
          }
          out[i] = pk;
          if (pk > maxP) maxP = pk;
        }
        for (let i = 0; i < numPeaks; i++) out[i] /= maxP;
        setPeaks(out);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      audioEngine.stopSong();
    };
  }, [song]);

  const commitNotes = useCallback((updater: (prev: BeatNote[]) => BeatNote[]) => {
    setNotes((prev) => {
      setUndoStack((st) => [...st.slice(-29), prev]);
      return updater(prev).sort((a, b) => a.timeMs - b.timeMs);
    });
  }, []);

  const handleUndo = useCallback(() => {
    setUndoStack((st) => {
      if (st.length === 0) return st;
      const last = st[st.length - 1];
      setNotes(last);
      setStatusMsg('Última alteração desfeita.');
      return st.slice(0, -1);
    });
  }, []);

  const snapTime = useCallback(
    (rawMs: number): number => {
      const clamped = Math.max(0, Math.min(durationMs - 100, rawMs));
      if (snapDiv === 0) return Math.round(clamped);
      const stepMs = beatMs / snapDiv;
      const snapped = gridOffsetMs + Math.round((clamped - gridOffsetMs) / stepMs) * stepMs;
      return Math.max(0, Math.min(durationMs - 100, Math.round(snapped)));
    },
    [beatMs, durationMs, gridOffsetMs, snapDiv]
  );

  const togglePlayPause = useCallback(async () => {
    audioEngine.unlockOnUserGesture();
    if (isPlaying) {
      const cur = Math.round(audioEngine.getCurrentTimeMs());
      audioEngine.pauseSong();
      setIsPlaying(false);
      setPlayheadMs(cur);
    } else {
      const startSec = playheadRef.current / 1000;
      prevTickTimeRef.current = playheadRef.current;
      setIsPlaying(true);
      await audioEngine.playSong(
        song,
        startSec,
        () => {
          setIsPlaying(false);
        },
        playbackRate
      );
    }
  }, [isPlaying, playbackRate, song]);

  const seekToMs = useCallback((ms: number) => {
    const clamped = Math.max(0, Math.min(durationMs - 100, Math.round(ms)));
    setPlayheadMs(clamped);
    prevTickTimeRef.current = clamped;
    audioEngine.seekToSec(clamped / 1000);
  }, [durationMs]);

  const toggleSpeed = () => {
    const next: 1 | 0.75 = playbackRate === 1 ? 0.75 : 1;
    setPlaybackRate(next);
    audioEngine.setPlaybackRate(next);
    setStatusMsg(`Velocidade alterada para ${next}x.`);
  };

  const addLiveNote = useCallback(
    (lane: 0 | 1 | 2 | 3) => {
      audioEngine.playHitSfx('PERFECT', brushType !== 'tap');
      const rawMs = audioEngine.isPlaying() ? audioEngine.getCurrentTimeMs() : playheadRef.current;
      const tMs = snapTime(rawMs);
      const id = `${song.id}-${editDiff}-ed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const newNote: BeatNote = {
        id,
        timeMs: tMs,
        lane,
        type: brushType,
        durationMs: brushType === 'hold' ? Math.round(beatMs) : undefined,
      };
      commitNotes((prev) => [...prev, newNote]);
      setSelectedNoteId(id);
    },
    [beatMs, brushType, commitNotes, editDiff, snapTime, song.id]
  );

  // Keyboard shortcuts: Space = Play/Pause, D F J K = Live Tap, Delete/Backspace = Delete Note, Ctrl+Z = Undo
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
        e.preventDefault();
        handleUndo();
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlayPause();
        return;
      }
      if ((e.code === 'Delete' || e.code === 'Backspace') && selectedNoteId) {
        e.preventDefault();
        commitNotes((prev) => prev.filter((n) => n.id !== selectedNoteId));
        setSelectedNoteId(null);
        return;
      }
      if (e.code === 'ArrowLeft') {
        e.preventDefault();
        seekToMs(playheadRef.current - beatMs);
        return;
      }
      if (e.code === 'ArrowRight') {
        e.preventDefault();
        seekToMs(playheadRef.current + beatMs);
        return;
      }
      const bindIdx = keybinds.indexOf(e.code);
      if (bindIdx >= 0 && bindIdx <= 3) {
        addLiveNote(bindIdx as 0 | 1 | 2 | 3);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [addLiveNote, beatMs, commitNotes, handleUndo, keybinds, seekToMs, selectedNoteId, togglePlayPause]);

  // Main 60fps Canvas Render Loop (Waveform + Beat Grid + 4 Lanes + Playhead + Guide Hitsounds)
  useEffect(() => {
    let raf = 0;

    const draw = () => {
      let curMs = playheadRef.current;
      if (audioEngine.isPlaying()) {
        curMs = Math.round(audioEngine.getCurrentTimeMs());
        setPlayheadMs(curMs);

        // Trigger preview hitsound as playhead crosses notes!
        if (guideHitsound) {
          const prevT = prevTickTimeRef.current;
          if (curMs > prevT && curMs - prevT < 120) {
            for (const n of notesRef.current) {
              if (n.timeMs > prevT && n.timeMs <= curMs) {
                audioEngine.playHitSfx('PERFECT', n.type !== 'tap');
                break; // once per frame max for multi-note chords
              }
            }
          }
        }
        prevTickTimeRef.current = curMs;
      }

      const canvas = canvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const dpr = Math.min(2, window.devicePixelRatio || 1);
          const w = canvas.clientWidth;
          const h = canvas.clientHeight;
          if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
            canvas.width = Math.floor(w * dpr);
            canvas.height = Math.floor(h * dpr);
          }

          ctx.save();
          ctx.scale(dpr, dpr);

          // View window: playhead sits at 26% from left edge
          const playheadX = Math.round(w * 0.26);
          const viewStartMs = curMs - (playheadX / pxPerSec) * 1000;
          const viewEndMs = curMs + ((w - playheadX) / pxPerSec) * 1000;
          const msToX = (ms: number) => playheadX + ((ms - curMs) / 1000) * pxPerSec;

          // 1. Background
          ctx.fillStyle = '#030a1e';
          ctx.fillRect(0, 0, w, h);

          const trackTop = RULER_H;
          const trackH = h - RULER_H;
          const laneH = trackH / 4;

          // Alternating lane rows
          for (let l = 0; l < 4; l++) {
            ctx.fillStyle = l % 2 === 0 ? 'rgba(0, 229, 255, 0.03)' : 'rgba(132, 255, 159, 0.02)';
            ctx.fillRect(0, trackTop + l * laneH, w, laneH);
            ctx.strokeStyle = 'rgba(0, 229, 255, 0.14)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(0, trackTop + l * laneH);
            ctx.lineTo(w, trackTop + l * laneH);
            ctx.stroke();
          }

          // 2. Waveform Backdrop (200 peaks/sec!)
          if (peaks) {
            const centerY = trackTop + trackH * 0.5;
            const maxAmp = trackH * 0.44;
            ctx.fillStyle = 'rgba(0, 229, 255, 0.18)';
            ctx.beginPath();
            const stepPx = 2;
            ctx.moveTo(0, centerY);
            for (let px = 0; px <= w; px += stepPx) {
              const tMs = viewStartMs + ((px / pxPerSec) * 1000);
              const idx = Math.floor((tMs / 1000) * 200);
              const amp = idx >= 0 && idx < peaks.length ? peaks[idx] * maxAmp : 0;
              ctx.lineTo(px, centerY - amp);
            }
            for (let px = w; px >= 0; px -= stepPx) {
              const tMs = viewStartMs + ((px / pxPerSec) * 1000);
              const idx = Math.floor((tMs / 1000) * 200);
              const amp = idx >= 0 && idx < peaks.length ? peaks[idx] * maxAmp : 0;
              ctx.lineTo(px, centerY + amp);
            }
            ctx.closePath();
            ctx.fill();
          }

          // 3. Top Time Ruler + Beat Grid Lines
          ctx.fillStyle = '#071432';
          ctx.fillRect(0, 0, w, RULER_H);

          const subDiv = snapDiv === 0 ? 2 : snapDiv;
          const stepMs = beatMs / subDiv;
          const firstStepIdx = Math.floor((viewStartMs - gridOffsetMs) / stepMs);
          const lastStepIdx = Math.ceil((viewEndMs - gridOffsetMs) / stepMs);

          for (let k = firstStepIdx; k <= lastStepIdx; k++) {
            const tMs = gridOffsetMs + k * stepMs;
            if (tMs < 0 || tMs > durationMs) continue;
            const x = msToX(tMs);
            const isBeat = ((k % subDiv) + subDiv) % subDiv === 0;
            const beatNum = Math.round(k / subDiv);
            const isBar = isBeat && ((beatNum % 4) + 4) % 4 === 0;

            if (isBar) {
              ctx.strokeStyle = 'rgba(255, 255, 255, 0.42)';
              ctx.lineWidth = 1.5;
            } else if (isBeat) {
              ctx.strokeStyle = 'rgba(0, 229, 255, 0.28)';
              ctx.lineWidth = 1;
            } else {
              ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
              ctx.lineWidth = 1;
            }

            ctx.beginPath();
            ctx.moveTo(x, isBar ? 0 : RULER_H);
            ctx.lineTo(x, h);
            ctx.stroke();

            if (isBar) {
              ctx.fillStyle = '#bae6fd';
              ctx.font = '700 10px "Chakra Petch", sans-serif';
              ctx.fillText(`${formatTime(tMs / 1000)}`, x + 4, 15);
            }
          }

          // 4. Notes & Hold Tails
          for (const n of notesRef.current) {
            const endT = n.timeMs + (n.durationMs || 0);
            if (endT < viewStartMs - 100 || n.timeMs > viewEndMs + 100) continue;

            const nx = msToX(n.timeMs);
            const ny = trackTop + (n.lane + 0.5) * laneH;
            const isSel = n.id === selectedNoteId;
            const col =
              n.type === 'shift'
                ? '#ffe047'
                : n.type === 'theurgy'
                ? '#ff4d94'
                : LANE_COLORS[n.lane];

            if (n.type === 'hold' && n.durationMs) {
              const ex = msToX(n.timeMs + n.durationMs);
              ctx.fillStyle = `${col}55`;
              ctx.strokeStyle = col;
              ctx.lineWidth = 1.5;
              ctx.fillRect(nx, ny - 8, Math.max(8, ex - nx), 16);
              ctx.strokeRect(nx, ny - 8, Math.max(8, ex - nx), 16);
            }

            ctx.fillStyle = col;
            ctx.fillRect(nx - 6, ny - laneH * 0.34, 12, laneH * 0.68);
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(nx - 2, ny - laneH * 0.22, 4, laneH * 0.44);

            if (isSel) {
              ctx.strokeStyle = '#ffffff';
              ctx.lineWidth = 2.5;
              ctx.strokeRect(nx - 9, ny - laneH * 0.4, 18, laneH * 0.8);
            }
          }

          // 5. Left Lane Labels Overlay
          for (let l = 0; l < 4; l++) {
            ctx.fillStyle = 'rgba(2, 8, 22, 0.78)';
            ctx.fillRect(4, trackTop + l * laneH + 4, 48, 18);
            ctx.fillStyle = LANE_COLORS[l];
            ctx.font = '800 10px "Chakra Petch", sans-serif';
            ctx.fillText(laneLabels[l], 8, trackTop + l * laneH + 16);
          }

          // 6. Center Playhead Needle
          ctx.strokeStyle = '#ff4d94';
          ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.moveTo(playheadX, 0);
          ctx.lineTo(playheadX, h);
          ctx.stroke();

          ctx.fillStyle = '#ff4d94';
          ctx.beginPath();
          ctx.moveTo(playheadX - 6, 0);
          ctx.lineTo(playheadX + 6, 0);
          ctx.lineTo(playheadX, 9);
          ctx.closePath();
          ctx.fill();

          ctx.restore();
        }
      }

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [beatMs, durationMs, gridOffsetMs, guideHitsound, laneLabels, peaks, pxPerSec, selectedNoteId, snapDiv]);

  // Pointer coordinate helpers for mouse & touch editing on the Waveform Canvas
  const pointerToCoords = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { timeMs: 0, lane: 0 as 0 | 1 | 2 | 3, inRuler: false, x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const playheadX = Math.round(rect.width * 0.26);
    const timeMs = playheadRef.current + ((x - playheadX) / pxPerSec) * 1000;
    const trackH = Math.max(1, rect.height - RULER_H);
    const lane = Math.max(0, Math.min(3, Math.floor(((y - RULER_H) / trackH) * 4))) as 0 | 1 | 2 | 3;
    return { timeMs, lane, inRuler: y <= RULER_H, x, y };
  };

  const findHitNote = (timeMs: number, lane: number): BeatNote | undefined => {
    const tolMs = (14 / pxPerSec) * 1000;
    return notesRef.current.find(
      (n) => n.lane === lane && Math.abs(n.timeMs - timeMs) <= Math.max(32, tolMs)
    );
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const { timeMs, lane, inRuler } = pointerToCoords(e.clientX, e.clientY);

    if (inRuler) {
      dragRef.current = { mode: 'scrub' };
      seekToMs(timeMs);
      return;
    }

    const hit = findHitNote(timeMs, lane);
    if (e.button === 2) {
      if (hit) {
        commitNotes((prev) => prev.filter((n) => n.id !== hit.id));
        if (selectedNoteId === hit.id) setSelectedNoteId(null);
      }
      return;
    }

    if (hit) {
      setSelectedNoteId(hit.id);
      setUndoStack((st) => [...st.slice(-29), notesRef.current]);
      dragRef.current = { mode: 'move', noteId: hit.id, startTimeMs: hit.timeMs };
      audioEngine.playHitSfx('PERFECT', hit.type !== 'tap');
      return;
    }

    // Create new note at snapped time & lane!
    const snappedMs = snapTime(timeMs);
    const id = `${song.id}-${editDiff}-ed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const newNote: BeatNote = {
      id,
      timeMs: snappedMs,
      lane,
      type: brushType,
      durationMs: brushType === 'hold' ? Math.round(beatMs * 0.5) : undefined,
    };
    commitNotes((prev) => [...prev, newNote]);
    setSelectedNoteId(id);
    audioEngine.playHitSfx('PERFECT', brushType !== 'tap');
    dragRef.current = {
      mode: brushType === 'hold' ? 'holdResize' : 'move',
      noteId: id,
      startTimeMs: snappedMs,
    };
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const d = dragRef.current;
    if (d.mode === 'none') return;
    const { timeMs, lane } = pointerToCoords(e.clientX, e.clientY);

    if (d.mode === 'scrub') {
      seekToMs(timeMs);
      return;
    }

    if (!d.noteId) return;
    const snappedMs = snapTime(timeMs);

    if (d.mode === 'holdResize' && d.startTimeMs !== undefined) {
      const dur = Math.max(120, Math.round(snappedMs - d.startTimeMs));
      setNotes((prev) =>
        prev.map((n) => (n.id === d.noteId ? { ...n, durationMs: dur } : n))
      );
    } else if (d.mode === 'move') {
      setNotes((prev) =>
        prev
          .map((n) => (n.id === d.noteId ? { ...n, timeMs: snappedMs, lane } : n))
          .sort((a, b) => a.timeMs - b.timeMs)
      );
    }
  };

  const handleCanvasPointerUp = () => {
    dragRef.current = { mode: 'none' };
  };

  const [customBpm, setCustomBpm] = useState<number>(song.bpm || 120);
  const [shiftHalf, setShiftHalf] = useState<boolean>(false);

  const handleAutoRegenerate = async (forcedBpm?: number, shiftHalfBeat?: boolean) => {
    setStatusMsg('Reanalisando frequências de áudio...');
    const buf = await audioEngine.prepareSongBuffer(song);
    const analyzed = await analyzeAudioBufferAsync(buf, song.id, {
      forcedBpm,
      shiftHalfBeat,
    });
    setCustomBpm(analyzed.bpm);
    commitNotes(() => analyzed.charts[editDiff]);
    setStatusMsg(
      `Auto-Beatmap v${CURRENT_CHART_VERSION} gerado: ${analyzed.charts[editDiff].length} notas (${analyzed.bpm} BPM${shiftHalfBeat ? ' +1/2' : ''}).`
    );
  };

  const handleExportJson = () => {
    const blob = new Blob(
      [JSON.stringify({ songTitle: song.title, difficulty: editDiff, notes }, null, 2)],
      { type: 'application/json' }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${song.title.toLowerCase().replace(/\s+/g, '-')}-${editDiff}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportJson = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result)) as unknown;
        const rawNotes =
          typeof parsed === 'object' && parsed !== null && 'notes' in parsed
            ? (parsed as { notes: unknown }).notes
            : null;
        if (!Array.isArray(rawNotes)) {
          setStatusMsg('Arquivo JSON inválido: campo "notes" ausente.');
          return;
        }
        const safeNotes = sanitizeNotes(rawNotes, `${song.id}-${editDiff}-import`).filter(
          (note) => note.timeMs <= durationMs
        );
        if (safeNotes.length === 0) {
          setStatusMsg('Arquivo JSON inválido ou sem notas válidas.');
          return;
        }
        commitNotes(() => safeNotes);
        setStatusMsg(`Importadas ${safeNotes.length} notas do arquivo JSON!`);
      } catch {
        setStatusMsg('Arquivo JSON inválido.');
      }
    };
    reader.readAsText(file);
  };

  return (
    <div className="editor-screen">
      <header className="editor-header">
        <button
          className="p3r-btn small"
          onClick={() => {
            audioEngine.stopSong();
            onBack();
          }}
        >
          <ArrowLeft size={15} /> VOLTAR
        </button>

        <div className="editor-title-box">
          <span className="p3r-tag">STUDIO // {song.bpm} BPM</span>
          <h2>{song.title}</h2>
        </div>

        <div className="editor-diff-tabs">
          {(['normal', 'hard', 'merciless'] as Difficulty[]).map((d) => (
            <button
              key={d}
              className={`diff-pill ${editDiff === d ? 'active' : ''}`}
              onClick={() => setEditDiff(d)}
            >
              {d.toUpperCase()}
            </button>
          ))}
        </div>

        <button
          className="p3r-btn primary small"
          onClick={() => {
            onSaveChart(editDiff, notes);
            setStatusMsg(`Mapa ${editDiff.toUpperCase()} salvo (${notes.length} notas)!`);
            audioEngine.playUiConfirm();
          }}
        >
          <Save size={15} /> SALVAR ({notes.length})
        </button>
      </header>

      {/* Compact DAW Toolbar */}
      <div className="daw-toolbar">
        <button className={`p3r-btn small ${isPlaying ? 'danger' : 'primary'}`} onClick={togglePlayPause}>
          {isPlaying ? <Pause size={14} /> : <Play size={14} />}
          {isPlaying ? 'PAUSAR' : 'TOCAR'}
        </button>

        <button className="p3r-btn small" title="Voltar ao início" onClick={() => seekToMs(0)}>
          <SkipBack size={14} />
        </button>

        <button className="diff-pill active" onClick={toggleSpeed} title="Velocidade de reprodução">
          {playbackRate}x
        </button>

        <div className="daw-group">
          <span>SNAP:</span>
          {([
            { v: 1 as const, l: '1/4' },
            { v: 2 as const, l: '1/8' },
            { v: 4 as const, l: '1/16' },
            { v: 0 as const, l: 'LIVRE' },
          ]).map((opt) => (
            <button
              key={opt.v}
              className={`diff-pill ${snapDiv === opt.v ? 'active' : ''}`}
              onClick={() => setSnapDiv(opt.v)}
            >
              {opt.l}
            </button>
          ))}
        </div>

        <div className="daw-group">
          <span>TIPO:</span>
          {(['tap', 'hold', 'shift', 'theurgy'] as NoteType[]).map((t) => (
            <button
              key={t}
              className={`diff-pill ${brushType === t ? 'active' : ''}`}
              onClick={() => setBrushType(t)}
            >
              {t.toUpperCase()}
            </button>
          ))}
        </div>

        <button
          className={`diff-pill ${guideHitsound ? 'active' : ''}`}
          title="Ouvir som das notas durante reprodução"
          onClick={() => setGuideHitsound((v) => !v)}
        >
          {guideHitsound ? <Volume2 size={13} /> : <VolumeX size={13} />} TICK
        </button>

        <button
          className="diff-pill"
          title="Alinhar linha da grade exatamente na agulha atual"
          onClick={() => {
            setGridOffsetMs(Math.round(playheadRef.current % beatMs));
            setStatusMsg('Grade alinhada exatamente na posição da agulha!');
          }}
        >
          ALINHAR GRADE
        </button>

        <div className="daw-group">
          <button
            className="diff-pill"
            onClick={() => setPxPerSec((z) => Math.max(70, z - 30))}
            title="Menos zoom"
          >
            <ZoomOut size={13} />
          </button>
          <button
            className="diff-pill"
            onClick={() => setPxPerSec((z) => Math.min(340, z + 30))}
            title="Mais zoom"
          >
            <ZoomIn size={13} />
          </button>
        </div>
      </div>

      {/* Main Interactive Waveform + 4-Lane Beat Grid Canvas */}
      <div className="daw-canvas-wrap">
        <canvas
          ref={canvasRef}
          className="daw-canvas"
          onContextMenu={(e) => e.preventDefault()}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onPointerCancel={handleCanvasPointerUp}
        />
        {!peaks && <div className="daw-loading-badge">Carregando onda sonora...</div>}
      </div>

      {/* Scrubber Slider to jump straight to Chorus! */}
      <div className="daw-scrubber-row">
        <span className="scrubber-time">{formatTime(playheadMs / 1000)}</span>
        <input
          type="range"
          min={0}
          max={Math.max(1000, durationMs)}
          step={50}
          value={playheadMs}
          onChange={(e) => seekToMs(Number(e.target.value))}
          className="daw-scrubber"
        />
        <span className="scrubber-time">{formatTime(durationMs / 1000)}</span>
      </div>

      {/* Compact Footer: Live Tap Pads + Actions */}
      <div className="daw-footer">
        <div className="daw-live-pads">
          {([0, 1, 2, 3] as const).map((lane) => (
            <button
              key={lane}
              className="live-pad-compact"
              style={{ borderColor: LANE_COLORS[lane], color: LANE_COLORS[lane] }}
              onTouchStart={(e) => {
                e.preventDefault();
                addLiveNote(lane);
              }}
              onMouseDown={() => addLiveNote(lane)}
            >
              {laneLabels[lane]}
            </button>
          ))}
        </div>

        <div className="daw-actions">
          {selectedNoteId && (
            <button
              className="p3r-btn small danger"
              onClick={() => {
                commitNotes((prev) => prev.filter((n) => n.id !== selectedNoteId));
                setSelectedNoteId(null);
              }}
            >
              <Trash2 size={14} /> APAGAR NOTA
            </button>
          )}
          <button className="p3r-btn small" onClick={handleUndo} disabled={undoStack.length === 0}>
            <Undo2 size={14} /> DESFAZER
          </button>
          <button className="p3r-btn small" onClick={() => handleAutoRegenerate()}>
            <Wand2 size={14} /> IA
          </button>
          <button
            className="diff-pill"
            title="Regerar com metade do BPM"
            onClick={() => handleAutoRegenerate(Math.max(55, Math.round(customBpm * 5) / 10), shiftHalf)}
          >
            ÷2
          </button>
          <button
            className="diff-pill"
            title="Regerar com o dobro do BPM"
            onClick={() => handleAutoRegenerate(Math.min(230, Math.round(customBpm * 20) / 10), shiftHalf)}
          >
            ×2
          </button>
          <button
            className={`diff-pill ${shiftHalf ? 'active' : ''}`}
            title="Deslocar batida em 1/2 tempo e regerar"
            onClick={() => {
              const nextShift = !shiftHalf;
              setShiftHalf(nextShift);
              handleAutoRegenerate(customBpm, nextShift);
            }}
          >
            +½
          </button>
          <button className="p3r-btn small" onClick={handleExportJson} title="Exportar JSON">
            <Download size={14} />
          </button>
          <button
            className="p3r-btn small"
            onClick={() => fileInputRef.current?.click()}
            title="Importar JSON"
          >
            <Upload size={14} />
          </button>
          <button
            className="p3r-btn small danger"
            onClick={() => {
              commitNotes(() => []);
              setSelectedNoteId(null);
              setStatusMsg('Todas as notas limpas (use DESFAZER se precisar).');
            }}
            title="Limpar mapa"
          >
            <Trash2 size={14} />
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json"
            style={{ display: 'none' }}
            onChange={handleImportJson}
          />
        </div>
      </div>

      <div className="daw-status-bar">{statusMsg}</div>
    </div>
  );
};
