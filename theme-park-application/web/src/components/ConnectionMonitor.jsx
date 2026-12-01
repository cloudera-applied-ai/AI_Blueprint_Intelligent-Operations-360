import { useState, useEffect } from 'react';
import { WifiOff, Wifi, AlertTriangle, RefreshCw } from 'lucide-react';
import { useWebSocket } from '../contexts/WebSocketContext';
import { useSettings } from '../contexts/SettingsContext';
import { apiUrl } from '../services/api';
import { StatusDot } from './ops/ui';

export default function ConnectionMonitor() {
  const { isConnected, connectionStatus, reconnectManually } = useWebSocket();
  const { settings } = useSettings();
  const [backendHealth, setBackendHealth] = useState('checking');
  const [, setLastCheck] = useState(Date.now());
  const [isRetrying, setIsRetrying] = useState(false);

  const checkBackendHealth = async () => {
    try {
      if (!settings.dataGenerator.endpoint || settings.dataGenerator.endpoint.trim() === '') {
        setBackendHealth('offline');
        return;
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      
      const response = await fetch(apiUrl(settings, '/api/health'), {
        method: 'GET',
        signal: controller.signal
      });
      
      clearTimeout(timeoutId);
      
      if (response.ok) {
        const data = await response.json();
        if (data.status === 'healthy') {
          setBackendHealth('healthy');
        } else {
          setBackendHealth('unhealthy');
        }
      } else {
        console.log('Backend health check returned:', response.status);
        setBackendHealth('unhealthy');
      }
    } catch (error) {
      console.error('Backend health check failed:', error);
      if (error.name === 'AbortError') {
        setBackendHealth('timeout');
      } else {
        setBackendHealth('offline');
      }
    }
    setLastCheck(Date.now());
  };

  useEffect(() => {
    checkBackendHealth();
    
    const interval = setInterval(checkBackendHealth, 30000); // Check every 30 seconds
    
    return () => clearInterval(interval);
  }, []);


  const handleManualReconnect = () => {
    setIsRetrying(true);
    checkBackendHealth();
    reconnectManually();
    setTimeout(() => setIsRetrying(false), 2000);
  };

  

  // Console status tone: ok / warn / crit.
  const getStatus = () => {
    if (isConnected && backendHealth === 'healthy') return 'ok';
    if (backendHealth === 'offline') return 'crit';
    return 'warn';
  };

  const getStatusMessage = () => {
    if (backendHealth === 'offline') {
      return 'Backend server is offline';
    }
    if (backendHealth === 'timeout') {
      return 'Backend server is not responding (timeout)';
    }
    if (!isConnected && backendHealth === 'healthy') {
      return 'WebSocket disconnected, reconnecting...';
    }
    if (!isConnected) {
      return connectionStatus || 'Connection lost';
    }
    if (backendHealth === 'unhealthy') {
      return 'Backend server is not responding correctly';
    }
    if (backendHealth === 'checking') {
      return 'Checking connection...';
    }
    return 'Connected';
  };

  const status = getStatus();
  const tone = {
    ok: { ring: 'border-emerald-500/30', icon: 'text-emerald-600' },
    warn: { ring: 'border-amber-400/40', icon: 'text-amber-700' },
    crit: { ring: 'border-red-500/50', icon: 'text-red-600' },
  }[status];

  return (
    <div className="fixed bottom-4 right-4 z-50 max-w-[calc(100vw-2rem)]" role="status">
      <div className={`w-80 max-w-full rounded-lg border bg-white/95 p-3 text-slate-800 shadow-xl shadow-black/10 backdrop-blur ${tone.ring}`}>
        <div className="flex items-start gap-3">
          <div className={`mt-0.5 shrink-0 ${tone.icon}`}>
            {backendHealth === 'offline' || !isConnected ? (
              <WifiOff className="h-4 w-4" aria-hidden="true" />
            ) : backendHealth === 'unhealthy' ? (
              <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Wifi className="h-4 w-4" aria-hidden="true" />
            )}
          </div>

          <div className="min-w-0 flex-1">
            <p className="flex items-center gap-2 text-sm font-medium text-slate-900">
              <StatusDot status={status} pulse />
              {getStatusMessage()}
            </p>
            <p className="mt-0.5 font-mono text-[11px] text-slate-600">
              ws {isConnected ? 'connected' : 'disconnected'} · backend {backendHealth === 'checking' ? 'checking' : backendHealth}
            </p>
          </div>

          <button
            type="button"
            onClick={handleManualReconnect}
            disabled={isRetrying}
            className="shrink-0 rounded border border-slate-300 p-1 text-slate-700 transition-colors hover:bg-slate-200 disabled:opacity-50"
            title="Retry connection"
            aria-label="Retry connection"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isRetrying ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {backendHealth === 'offline' && (
          <div className="mt-2.5 border-t border-slate-200 pt-2.5 text-xs text-slate-600">
            <p className="mb-1 font-medium text-slate-700">To fix this:</p>
            <ol className="list-inside list-decimal space-y-0.5">
              <li>Check the service endpoints in Settings (they come from the deployment)</li>
              <li>Check the Application and Data Generator services are running</li>
              <li>Verify your network connection</li>
            </ol>
          </div>
        )}
      </div>
    </div>
  );
}
