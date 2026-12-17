import { Component, type ErrorInfo, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Prevent uncaught React tree errors from crashing the page
  }

  private handleRecover = () => {
    this.setState({ hasError: false });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen w-full bg-[#060607] text-white flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-[#111114] border border-white/10 rounded-2xl p-6 text-center space-y-4">
            <img
              src="./assets/aistudio/logo_31cfa3bc.png"
              alt="Yaaro Ka Yaar"
              className="w-12 h-12 rounded-xl mx-auto object-cover"
            />
            <div className="space-y-1.5">
              <h1 className="font-display text-lg font-bold text-white">
                Player recovered from an unexpected error
              </h1>
              <p className="text-xs text-[#A1A1AA] leading-relaxed">
                Your saved favorites and local MP3 library remain safely stored on this device.
              </p>
            </div>
            <button
              type="button"
              onClick={this.handleRecover}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-[#EA4D2E] hover:bg-[#F25E40] text-xs font-semibold text-white transition-colors cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Restore Player</span>
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
