import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Square,
  Save,
  Trash2,
  Download,
  Upload,
  Wand2,
  ArrowLeft,
} from 'lucide-react';
import { BeatNote, Difficulty, NoteType, SongTrack } from '../types';
import { audioEngine } from '../audio/audioEngine';
import { analyzeAudioAndGenerateCharts } from '../audio/beatDetector';

interface BeatmapEditorProps {
  song: SongTrack;
  difficulty: Difficulty;
  onSaveChart: (difficulty: Difficulty, updatedNotes: BeatNote[]) => void;
  onBack: () => void;
}

export const BeatmapEditor: React.FC<BeatmapEditorProps> = ({
  song,
  difficulty,
  onSaveChart,
  onBack,
}) => {
  const [editDiff, setEditDiff] = useState<Difficulty>(difficulty);
  const [notes, setNotes] = useState<BeatNote[]>(() =>
    [...(song.charts[difficulty] || [])].sort((a, b) => a.timeMs - b.timeMs)
  );
  const [brushType, setBrushType] = useState<NoteType>('tap');
  const [isRecording, setIsRecording] = useState(false);
  const [currentMs, setCurrentMs] = useState(0);
  const [statusMsg, setStatusMsg] = useState('Toque REC e aperte D · F · J · K (ou os 4 botões abaixo) no ritmo da música!');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setNotes([...(song.charts[editDiff] || [])].sort((a, b) => a.timeMs - b.timeMs));
  }, [editDiff, song]);

  useEffect(() => {
    let raf = 0;
    const updateClock = () => {
      if (audioEngine.isPlaying()) {
        setCurrentMs(Math.round(audioEngine.getCurrentTimeMs()));
      }
      raf = requestAnimationFrame(updateClock);
    };
    raf = requestAnimationFrame(updateClock);
    return () => {
      cancelAnimationFrame(raf);
      audioEngine.stopSong();
    };
  }, []);

  const addRecordedNote = (lane: 0 | 1 | 2 | 3) => {
    if (!audioEngine.isPlaying()) {
      audioEngine.playHitSfx('PERFECT', brushType !== 'tap');
      return;
    }
    const tMs = Math.round(audioEngine.getCurrentTimeMs());
    audioEngine.playHitSfx('PERFECT', brushType !== 'tap');
    const newNote: BeatNote = {
      id: `${song.id}-${editDiff}-ed-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timeMs: tMs,
      lane,
      type: brushType,
    };
    setNotes((prev) => [...prev, newNote].sort((a, b) => a.timeMs - b.timeMs));
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || !isRecording) return;
      if (e.code === 'KeyD') addRecordedNote(0);
      if (e.code === 'KeyF') addRecordedNote(1);
      if (e.code === 'KeyJ') addRecordedNote(2);
      if (e.code === 'KeyK') addRecordedNote(3);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const toggleRecordPlay = async () => {
    audioEngine.unlockOnUserGesture();
    if (isRecording) {
      audioEngine.stopSong();
      setIsRecording(false);
      setStatusMsg('Gravação pausada. Clique em SALVAR MAPA para aplicar suas notas!');
    } else {
      setIsRecording(true);
      setStatusMsg('GRAVANDO AO VIVO! Bata D · F · J · K ou toque nos 4 pads no ritmo!');
      await audioEngine.playSong(song, 0, () => {
        setIsRecording(false);
        setStatusMsg('Música concluída! Revise ou salve seu mapa.');
      });
    }
  };

  const handleAutoRegenerate = async () => {
    setStatusMsg('Reanalisando frequências de áudio...');
    const buf = await audioEngine.prepareSongBuffer(song);
    const analyzed = analyzeAudioAndGenerateCharts(buf, song.id);
    setNotes(analyzed.charts[editDiff]);
    setStatusMsg(`Auto-Beatmap gerado com ${analyzed.charts[editDiff].length} notas (${analyzed.bpm} BPM)!`);
  };

  const handleExportJson = () => {
    const blob = new Blob([JSON.stringify({ songTitle: song.title, difficulty: editDiff, notes }, null, 2)], {
      type: 'application/json',
    });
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
        const parsed = JSON.parse(String(reader.result));
        if (Array.isArray(parsed.notes)) {
          setNotes(parsed.notes);
          setStatusMsg(`Importadas ${parsed.notes.length} notas do arquivo JSON!`);
        }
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
          <ArrowLeft size={16} /> VOLTAR
        </button>
        <div className="editor-title-box">
          <span className="p3r-tag">VELVET BEAT STUDIO</span>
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
            setStatusMsg(`Mapa ${editDiff.toUpperCase()} salvo com sucesso (${notes.length} notas)!`);
            audioEngine.playUiConfirm();
          }}
        >
          <Save size={16} /> SALVAR MAPA ({notes.length})
        </button>
      </header>

      <div className="editor-body">
        <div className="editor-controls-col">
          <div className="editor-status">{statusMsg}</div>

          <div className="editor-toolbar">
            <button
              className={`p3r-btn ${isRecording ? 'danger' : 'primary'}`}
              onClick={toggleRecordPlay}
            >
              {isRecording ? <Square size={16} /> : <Play size={16} />}
              {isRecording ? `PARAR (${(currentMs / 1000).toFixed(1)}s)` : 'GRAVAR NO RITMO (REC)'}
            </button>

            <button className="p3r-btn" onClick={handleAutoRegenerate}>
              <Wand2 size={16} /> AUTO-GERAR IA
            </button>

            <button
              className="p3r-btn danger"
              onClick={() => {
                setNotes([]);
                setStatusMsg('Todas as notas foram limpas para gravar do zero.');
              }}
            >
              <Trash2 size={16} /> LIMPAR TUDO
            </button>
          </div>

          <div className="brush-selector">
            <span>TIPO DE NOTA:</span>
            {(['tap', 'shift', 'theurgy'] as NoteType[]).map((t) => (
              <button
                key={t}
                className={`diff-pill ${brushType === t ? 'active' : ''}`}
                onClick={() => setBrushType(t)}
              >
                {t.toUpperCase()}
              </button>
            ))}
          </div>

          {/* 4 Live Tap Pads for iPhone 13 & Mouse */}
          <div className="live-tap-grid">
            {[
              { lane: 0 as const, label: 'PISTA 1 (D)' },
              { lane: 1 as const, label: 'PISTA 2 (F)' },
              { lane: 2 as const, label: 'PISTA 3 (J)' },
              { lane: 3 as const, label: 'PISTA 4 (K)' },
            ].map((pad) => (
              <button
                key={pad.lane}
                className="live-pad-btn"
                onTouchStart={(e) => {
                  e.preventDefault();
                  addRecordedNote(pad.lane);
                }}
                onMouseDown={() => addRecordedNote(pad.lane)}
              >
                {pad.label}
              </button>
            ))}
          </div>

          <div className="editor-io-row">
            <button className="p3r-btn small" onClick={handleExportJson}>
              <Download size={15} /> EXPORTAR JSON
            </button>
            <button
              className="p3r-btn small"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={15} /> IMPORTAR JSON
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

        {/* Scrollable Note List Timeline */}
        <div className="editor-timeline-col">
          <div className="timeline-head">
            LINHA DO TEMPO ({notes.length} NOTAS)
          </div>
          <div className="timeline-list">
            {notes.length === 0 && (
              <p className="empty-notes">Nenhuma nota neste mapa. Grave tocando acima ou use Auto-Gerar!</p>
            )}
            {notes.slice(0, 250).map((n) => (
              <div key={n.id} className={`timeline-item type-${n.type}`}>
                <span className="t-time">{(n.timeMs / 1000).toFixed(2)}s</span>
                <span className="t-lane">Pista {n.lane + 1}</span>
                <span className="t-kind">{n.type.toUpperCase()}</span>
                <button
                  className="t-del"
                  onClick={() => setNotes((prev) => prev.filter((x) => x.id !== n.id))}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
