import React, { useEffect, useRef, useState } from 'react';
import { Volume2, Check, Sparkles, X } from 'lucide-react';
import { HitSoundMode, UserSettings } from '../types';
import { audioEngine } from '../audio/audioEngine';
import { formatKeyLabel, KEYBIND_PRESETS } from '../utils/keybinds';

interface CalibrationModalProps {
  settings: UserSettings;
  onChange: (next: UserSettings) => void;
  onClose: () => void;
}

export const CalibrationModal: React.FC<CalibrationModalProps> = ({
  settings,
  onChange,
  onClose,
}) => {
  const [testingBeat, setTestingBeat] = useState(false);
  const [samples, setSamples] = useState<number[]>([]);
  const [beatPulse, setBeatPulse] = useState(false);
  const [listeningLane, setListeningLane] = useState<number | null>(null);
  const beatTimesRef = useRef<number[]>([]);

  useEffect(() => {
    if (listeningLane === null) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.code === 'Escape') {
        setListeningLane(null);
        return;
      }
      if (e.code === 'Tab' || e.code === 'Enter') return;

      const nextKeys: [string, string, string, string] = [...settings.keybinds] as [
        string,
        string,
        string,
        string,
      ];
      const existingIdx = nextKeys.indexOf(e.code);
      if (existingIdx !== -1 && existingIdx !== listeningLane) {
        nextKeys[existingIdx] = nextKeys[listeningLane];
      }
      nextKeys[listeningLane] = e.code;
      onChange({ ...settings, keybinds: nextKeys });
      audioEngine.playUiSelect();
      setListeningLane(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [listeningLane, onChange, settings]);

  useEffect(() => {
    if (!testingBeat) return;
    audioEngine.unlockOnUserGesture();
    beatTimesRef.current = [];
    let count = 0;

    const intervalMs = 500;
    const id = window.setInterval(() => {
      const now = performance.now();
      beatTimesRef.current.push(now);
      if (beatTimesRef.current.length > 16) beatTimesRef.current.shift();
      audioEngine.playMetronomeClick(count % 4 === 0);
      setBeatPulse(true);
      setTimeout(() => setBeatPulse(false), 110);
      count++;
    }, intervalMs);

    return () => clearInterval(id);
  }, [testingBeat]);

  const recordTapCalibration = () => {
    if (!testingBeat || beatTimesRef.current.length === 0) return;
    const now = performance.now();
    let bestDiff = Infinity;
    for (const bt of beatTimesRef.current) {
      const diff = now - bt;
      if (Math.abs(diff) < Math.abs(bestDiff)) {
        bestDiff = diff;
      }
    }
    if (Math.abs(bestDiff) <= 240) {
      const next = [...samples, Math.round(bestDiff)].slice(-8);
      setSamples(next);
      const avg = Math.round(next.reduce((a, b) => a + b, 0) / next.length);
      onChange({ ...settings, audioOffsetMs: avg });
    }
  };

  const setHitMode = (mode: HitSoundMode) => {
    const next = { ...settings, hitSoundMode: mode };
    audioEngine.setAudioPreferences(next.musicVolume, next.sfxVolume, mode);
    onChange(next);
    if (mode !== 'off') {
      audioEngine.playHitSfx('PERFECT');
    }
  };

  return (
    <div className="stage-overlay">
      <div className="p3r-modal-card wide">
        <div className="modal-top-row">
          <div>
            <div className="p3r-tag">SYSTEM CONFIG // CALIBRATION</div>
            <h2>ÁUDIO, SOM DA TECLA & CALIBRAÇÃO</h2>
          </div>
          <button className="icon-close-btn" onClick={onClose}>
            <X size={20} />
          </button>
        </div>

        <div className="calib-grid">
          <div className="calib-sliders">
            <div className="setting-row">
              <span>Som de Toque da Nota (Hitsound)</span>
              <div className="diff-row" style={{ marginTop: 4 }}>
                {[
                  { id: 'off' as const, label: 'MUDO (SÓ MÚSICA)' },
                  { id: 'soft' as const, label: 'TOQUE SUAVE' },
                  { id: 'crisp' as const, label: 'TAMBORIM SECO' },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`diff-pill ${settings.hitSoundMode === opt.id ? 'active' : ''}`}
                    onClick={() => setHitMode(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <label className="setting-row">
              <span>Offset Fino de Áudio ({settings.audioOffsetMs} ms)</span>
              <input
                type="range"
                min={-200}
                max={250}
                step={5}
                value={settings.audioOffsetMs}
                onChange={(e) =>
                  onChange({ ...settings, audioOffsetMs: Number(e.target.value) })
                }
              />
            </label>

            <label className="setting-row">
              <span>Velocidade das Notas ({settings.noteSpeed.toFixed(1)}x)</span>
              <input
                type="range"
                min={0.7}
                max={2.2}
                step={0.1}
                value={settings.noteSpeed}
                onChange={(e) =>
                  onChange({ ...settings, noteSpeed: Number(e.target.value) })
                }
              />
            </label>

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
                  onChange({ ...settings, musicVolume });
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
                  onChange({ ...settings, sfxVolume });
                }}
              />
            </label>

            <label className="setting-check">
              <input
                type="checkbox"
                checked={settings.showTouchHints}
                onChange={(e) =>
                  onChange({ ...settings, showTouchHints: e.target.checked })
                }
              />
              <span>Mostrar guias de teclas / zonas de toque na tela</span>
            </label>

            <label className="setting-check">
              <input
                type="checkbox"
                checked={settings.noFail}
                onChange={(e) =>
                  onChange({ ...settings, noFail: e.target.checked })
                }
              />
              <span>Modo Sem Falha (não dá Game Over se o HP zerar)</span>
            </label>

            <div className="setting-row keybind-section">
              <span>Teclas do PC (clique e aperte a nova tecla)</span>
              <div className="keybind-grid">
                {[0, 1, 2, 3].map((lane) => (
                  <button
                    key={lane}
                    type="button"
                    className={`keybind-box ${listeningLane === lane ? 'listening' : ''}`}
                    onClick={() => setListeningLane(listeningLane === lane ? null : lane)}
                  >
                    <small>Pista {lane + 1}</small>
                    <strong>
                      {listeningLane === lane
                        ? '...'
                        : formatKeyLabel(settings.keybinds[lane])}
                    </strong>
                  </button>
                ))}
              </div>
              <div className="keybind-presets">
                {KEYBIND_PRESETS.map((p) => {
                  const active =
                    p.keys.every((k, i) => settings.keybinds[i] === k);
                  return (
                    <button
                      key={p.label}
                      type="button"
                      className={`diff-pill ${active ? 'active' : ''}`}
                      onClick={() => {
                        setListeningLane(null);
                        onChange({ ...settings, keybinds: [...p.keys] });
                        audioEngine.playUiSelect();
                      }}
                    >
                      {p.label}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="calib-tester">
            <p className="calib-desc">
              Usando fone Bluetooth no iPhone 13? Inicie o metrônomo e toque 6 vezes no botão abaixo junto com o clique:
            </p>
            <button
              className={`p3r-btn ${testingBeat ? 'danger' : 'primary'}`}
              onClick={() => {
                setSamples([]);
                setTestingBeat((v) => !v);
              }}
            >
              <Sparkles size={16} />
              {testingBeat ? 'PARAR METRÔNOMO' : 'INICIAR TESTE DE RITMO'}
            </button>

            <button
              className={`metronome-pad ${beatPulse ? 'pulse' : ''}`}
              disabled={!testingBeat}
              onTouchStart={(e) => {
                e.preventDefault();
                recordTapCalibration();
              }}
              onMouseDown={recordTapCalibration}
            >
              {testingBeat ? 'TOQUE AQUI NO CLIQUE!' : 'AGUARDANDO'}
            </button>
            <small className="calib-samples">
              Amostras: {samples.length}/8 | Offset sugerido: {settings.audioOffsetMs} ms
            </small>
          </div>
        </div>

        <div className="modal-footer-right">
          <button
            className="p3r-btn primary"
            onClick={() => {
              setTestingBeat(false);
              audioEngine.playUiConfirm();
              onClose();
            }}
          >
            <Check size={16} /> CONCLUIR
          </button>
        </div>
      </div>
    </div>
  );
};
