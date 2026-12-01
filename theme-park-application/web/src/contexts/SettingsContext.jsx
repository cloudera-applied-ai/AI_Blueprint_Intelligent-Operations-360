import { createContext, useContext, useReducer, useEffect, useState } from 'react'
import settingsDB from '../utils/settingsDB'

const SettingsContext = createContext()

// The generator's WebSocketServer is mounted at this path (src/ws in the
// generator). Earlier builds connected to the bare host, which never upgraded.
const GENERATOR_WS_PATH = '/ws'

/**
 * Data Generator endpoint.
 *
 * The page's origin: the application server proxies /api/live, /api/control
 * and /ws to the generator and adds its token, so the browser never talks to
 * the generator directly. VITE_BACKEND_URL (a URL or a path) overrides it.
 */
const getDefaultDataGeneratorEndpoint = () => {
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1'
  const configured = import.meta.env.VITE_BACKEND_URL
  const base = new URL(configured || '/', origin)

  const path = base.pathname.replace(/\/+$/, '')
  const wsProtocol = base.protocol === 'https:' ? 'wss:' : 'ws:'
  return {
    endpoint: `${base.origin}${path}`,
    websocketUrl: `${wsProtocol}//${base.host}${path}${GENERATOR_WS_PATH}`,
  }
}

const defaultDataGenerator = getDefaultDataGeneratorEndpoint();

/**
 * Application service endpoint.
 *
 * The dashboard now talks to two services: this one for analytics, LLM, vector
 * search and agents, and the Data Generator for the live sub-5-second channel.
 * See web/src/services/api.js for how paths are routed between them.
 *
 * Default is the origin that served the bundle, which is correct whenever the
 * Application serves web/dist itself (the CML deployment). Override with
 * VITE_APPLICATION_URL when the API is on a different host.
 */
const getDefaultApplicationEndpoint = () => {
  const configured = import.meta.env.VITE_APPLICATION_URL;
  if (configured) {
    return configured.endsWith('/') ? configured.slice(0, -1) : configured;
  }
  if (typeof window !== 'undefined') {
    // Same origin as the page. In local dev the Vite server proxies /api to the
    // Application, so this works there too — see web/vite.config.js.
    return window.location.origin;
  }
  return 'http://127.0.0.1:8300';
};

const defaultApplication = getDefaultApplicationEndpoint();

/**
 * Saved settings over the defaults, except the service endpoints. Those come
 * from the build (VITE_*) and the page origin, i.e. from the deployment; a
 * browser that once stored an endpoint would otherwise keep using it after a
 * redeploy — which is how stale WebSocket URLs without /ws survived.
 */
// Older builds also stored LLM and Pinecone API keys in the browser for a panel
// that called providers directly; those keys are dropped here, and the next save
// overwrites the stored copy without them.
// eslint-disable-next-line no-unused-vars
const withDeploymentEndpoints = ({ openai, pinecone, ...saved } = {}) => ({
  ...initialState,
  ...saved,
  application: { ...initialState.application },
  dataGenerator: { ...initialState.dataGenerator },
});

const initialState = {
  application: {
    endpoint: defaultApplication,
  },
  dataGenerator: {
    endpoint: defaultDataGenerator.endpoint,
    websocketUrl: defaultDataGenerator.websocketUrl,
  },
  ui: {
    refreshInterval: 30000,
    showRealTimeAlerts: true,
  }
}

function settingsReducer(state, action) {
  switch (action.type) {
    case 'UPDATE_DATA_GENERATOR_SETTINGS':
      return {
        ...state,
        dataGenerator: { ...state.dataGenerator, ...action.payload }
      }
    case 'UPDATE_UI_SETTINGS':
      return {
        ...state,
        ui: { ...state.ui, ...action.payload }
      }
    case 'RESET_SETTINGS':
      return initialState
    case 'LOAD_SETTINGS':
      return { ...state, ...action.payload }
    default:
      return state
  }
}

export function SettingsProvider({ children }) {
  const [settings, dispatch] = useReducer(settingsReducer, initialState)
  const [isLoading, setIsLoading] = useState(true)
  const [dbInitialized, setDbInitialized] = useState(false)

  useEffect(() => {
    const initDB = async () => {
      try {
        await settingsDB.init()
        setDbInitialized(true)

        try {
          const savedSettings = await settingsDB.loadSettings()
          if (savedSettings) {
            // Only auto-update settings if they're clearly defaults, not user-configured
            // Skip hostname updates to preserve user settings

            const mergedSettings = withDeploymentEndpoints(savedSettings)
            dispatch({ type: 'LOAD_SETTINGS', payload: mergedSettings })
            console.log('Settings loaded from local database:', mergedSettings.dataGenerator.endpoint)
          } else {
            console.log('No saved settings found, using defaults:', initialState.dataGenerator.endpoint)
          }
        } catch {
          console.log('Local settings not available, using defaults:', initialState.dataGenerator.endpoint)
        }
      } catch (error) {
        console.error('Error initializing settings database:', error)
        try {
          const savedSettings = localStorage.getItem('magicalAdventureSettings')
          if (savedSettings) {
            const parsedSettings = JSON.parse(savedSettings)
            const mergedSettings = withDeploymentEndpoints(parsedSettings)
            dispatch({ type: 'LOAD_SETTINGS', payload: mergedSettings })
          } else {
            console.log('No localStorage settings, using defaults:', initialState.dataGenerator.endpoint)
          }
        } catch (fallbackError) {
          console.error('Error loading settings from localStorage:', fallbackError)
          console.log('Using hard-coded defaults:', initialState.dataGenerator.endpoint)
        }
      } finally {
        setIsLoading(false)
      }
    }

    initDB()
  }, [])

  useEffect(() => {
    if (!isLoading && dbInitialized) {
      const saveSettings = async () => {
        // Browser-local only. There is no server-side settings store, and the
        // settings hold API keys that should not leave the browser.
        try {
          await settingsDB.saveSettings(settings)
        } catch {
          try {
            localStorage.setItem('magicalAdventureSettings', JSON.stringify(settings))
          } catch (fallbackError) {
            console.error('Error saving settings to localStorage:', fallbackError)
          }
        }
      }
      
      saveSettings()
    }
  }, [settings, isLoading, dbInitialized])

  const updateDataGeneratorSettings = (updates) => {
    dispatch({ type: 'UPDATE_DATA_GENERATOR_SETTINGS', payload: updates })
  }

  const updateUISettings = (updates) => {
    dispatch({ type: 'UPDATE_UI_SETTINGS', payload: updates })
  }

  const resetSettings = async () => {
    try {
      await settingsDB.clearSettings()
      dispatch({ type: 'RESET_SETTINGS' })
    } catch (error) {
      console.error('Error clearing settings database:', error)
      dispatch({ type: 'RESET_SETTINGS' })
    }
  }

  const exportSettings = async () => {
    try {
      return await settingsDB.exportSettings()
    } catch (error) {
      console.error('Error exporting settings:', error)
      return null
    }
  }


  const value = {
    settings,
    updateDataGeneratorSettings,
    updateUISettings,
    resetSettings,
    exportSettings,
    isLoading,
    dbInitialized
  }

  return (
    <SettingsContext.Provider value={value}>
      {children}
    </SettingsContext.Provider>
  )
}

export function useSettings() {
  const context = useContext(SettingsContext)
  if (context === undefined) {
    throw new Error('useSettings must be used within a SettingsProvider')
  }
  return context
}