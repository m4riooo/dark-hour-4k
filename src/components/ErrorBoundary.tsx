import React from 'react';
import { RefreshCw, Trash2 } from 'lucide-react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

/**
 * Last-resort guard: without it any render error leaves the PWA with a blank screen.
 * Keeps local music intact; the destructive reset is opt-in.
 */
export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false, message: '' };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error('[Dark Hour 4K] uncaught render error', error, info);
  }

  private reload = () => {
    window.location.reload();
  };

  private resetLocalData = () => {
    if (!window.confirm('Limpar apenas configurações e recordes locais? Suas músicas importadas serão mantidas.')) {
      return;
    }
    try {
      localStorage.removeItem('p3r_beat_settings_v1');
      localStorage.removeItem('p3r_beat_highscores_v1');
      localStorage.removeItem('p3r_beat_builtin_charts_v1');
    } catch {
      // ignore
    }
    window.location.reload();
  };

  render(): React.ReactNode {
    if (!this.state.hasError) return this.props.children;

    return (
      <div className="app-shell" style={{ display: 'grid', placeItems: 'center', padding: 24 }}>
        <div className="p3r-modal-card" style={{ maxWidth: 560 }}>
          <div className="p3r-tag danger-tag">ERRO INESPERADO // RECUPERAÇÃO</div>
          <h2>ALGO DEU ERRADO</h2>
          <p className="pause-hint">
            O jogo encontrou um erro, mas suas músicas e dados salvos não foram apagados.
            {this.state.message ? (
              <>
                <br />
                <small style={{ opacity: 0.7 }}>{this.state.message}</small>
              </>
            ) : null}
          </p>
          <div className="pause-actions">
            <button className="p3r-btn primary" onClick={this.reload}>
              <RefreshCw size={17} /> RECARREGAR
            </button>
            <button className="p3r-btn danger" onClick={this.resetLocalData}>
              <Trash2 size={17} /> LIMPAR CONFIGURAÇÕES
            </button>
          </div>
        </div>
      </div>
    );
  }
}
