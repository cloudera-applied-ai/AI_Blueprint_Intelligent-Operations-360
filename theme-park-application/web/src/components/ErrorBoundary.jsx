import React from 'react';
import { AlertTriangle, RefreshCw, Home, WifiOff } from 'lucide-react';

class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { 
      hasError: false, 
      error: null,
      errorInfo: null,
      errorCount: 0
    };
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, errorInfo) {
    console.error('ErrorBoundary caught an error:', error, errorInfo);
    this.setState(prevState => ({
      error,
      errorInfo,
      errorCount: prevState.errorCount + 1
    }));
  }

  handleReset = () => {
    this.setState({ 
      hasError: false, 
      error: null, 
      errorInfo: null 
    });
    if (this.state.errorCount > 2) {
      window.location.reload();
    }
  };

  render() {
    if (this.state.hasError) {
      const isConnectionError = this.state.error?.message?.includes('fetch') || 
                                this.state.error?.message?.includes('network') ||
                                this.state.error?.message?.includes('Failed to fetch');

      return (
        <div className="flex min-h-[60vh] items-center justify-center p-4 text-slate-800">
          <div className={`w-full max-w-2xl rounded-lg border bg-white shadow-sm ${isConnectionError ? 'border-amber-400/40' : 'border-red-500/50'}`}>
            <header className="flex items-start gap-3 border-b border-slate-200 p-4">
              {isConnectionError ? (
                <WifiOff className="mt-0.5 h-6 w-6 shrink-0 text-amber-700" aria-hidden="true" />
              ) : (
                <AlertTriangle className="mt-0.5 h-6 w-6 shrink-0 text-red-600" aria-hidden="true" />
              )}
              <div className="min-w-0">
                <h1 className="text-lg font-semibold tracking-tight text-slate-950">
                  {isConnectionError ? 'Connection lost' : 'Something went wrong'}
                </h1>
                <p className="mt-0.5 text-sm text-slate-600">
                  {isConnectionError
                    ? 'Unable to reach the backend services'
                    : 'This view hit an unexpected error. The rest of the console is unaffected.'}
                </p>
              </div>
            </header>

            <div className="space-y-3 p-4">
              {import.meta.env.DEV && this.state.error && (
                <div className="rounded border border-red-500/30 bg-red-500/10 p-3">
                  <p className="break-words font-mono text-xs text-red-700">
                    {this.state.error.toString()}
                  </p>
                  {this.state.errorInfo && (
                    <details className="mt-2 text-xs text-slate-600">
                      <summary className="cursor-pointer hover:text-slate-800">Component stack</summary>
                      <pre className="mt-2 max-h-60 overflow-auto font-mono text-[11px] scrollbar-thin">
                        {this.state.errorInfo.componentStack}
                      </pre>
                    </details>
                  )}
                </div>
              )}

              {isConnectionError && (
                <div className="rounded border border-amber-400/30 bg-amber-400/10 p-3">
                  <h3 className="mb-1 text-xs font-semibold uppercase tracking-wider text-amber-800">Troubleshooting</h3>
                  <ol className="list-inside list-decimal space-y-0.5 text-sm text-amber-900/90">
                    <li>Check the service endpoints in Settings (they come from the deployment)</li>
                    <li>Verify your network connection</li>
                    <li>Try refreshing the page</li>
                    <li>Check the Application and Data Generator services are running</li>
                  </ol>
                </div>
              )}

              <div className="flex flex-col gap-2 sm:flex-row">
                <button type="button" onClick={this.handleReset} className="btn-primary flex-1 py-2">
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  Try again
                </button>
                <button type="button" onClick={() => window.location.href = '/'} className="btn-secondary flex-1 py-2">
                  <Home className="h-4 w-4" aria-hidden="true" />
                  Go to Operations
                </button>
              </div>

              {this.state.errorCount > 1 && (
                <p className="text-center font-mono text-[11px] text-slate-500">
                  Error occurred {this.state.errorCount} times.
                  {this.state.errorCount > 2 && ' Next retry will reload the page.'}
                </p>
              )}
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default ErrorBoundary;