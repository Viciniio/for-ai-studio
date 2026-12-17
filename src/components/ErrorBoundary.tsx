import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

export default class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    message: '',
  };

  public static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error.message || 'Unexpected application error',
    };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    console.error('Application error caught by ErrorBoundary:', error, errorInfo);
  }

  private handleReload = (): void => {
    window.location.reload();
  };

  public render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    let friendly = 'Something went wrong while syncing or rendering the game.';
    if (this.state.message.includes('Missing or insufficient permissions')) {
      friendly = 'Cloud sync permission check failed. Please sign out and sign back in, or reload.';
    }

    return (
      <div className="min-h-screen w-full flex items-center justify-center p-4 bg-[#f4f6f8] text-slate-900">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-lg p-6 flex flex-col gap-4">
          <h2 className="font-display text-xl font-bold text-slate-900">Unable to Continue</h2>
          <p className="text-sm text-slate-600">{friendly}</p>
          <button
            type="button"
            onClick={this.handleReload}
            className="w-full min-h-[44px] px-4 py-2.5 text-sm font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-xl transition-colors"
          >
            Reload Game
          </button>
        </div>
      </div>
    );
  }
}
