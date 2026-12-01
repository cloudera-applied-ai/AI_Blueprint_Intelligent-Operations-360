import { useState, useRef, useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Send, Bot, User, Loader2, AlertCircle, Zap } from 'lucide-react'
import { useSettings } from '../contexts/SettingsContext'
import { apiGet, apiFetch } from '../services/api'
import ChartRenderer from './ChartRenderer'
import VectorSearch from './VectorSearch'

/**
 * Grounded chat over /api/ai/chat. The server picks the analytics to include
 * from keywords in the question and holds the LLM credentials, so the browser
 * sends only the question and recent turns. Without an LLM chosen in Settings,
 * the chat reports itself unavailable rather than guessing an answer.
 */
export default function AIChat() {
  const { settings } = useSettings()
  const [activeTab, setActiveTab] = useState('chat')
  const [messages, setMessages] = useState([
    {
      id: 1,
      type: 'assistant',
      content: "Hello! I'm your AI analytics assistant. I can help you understand visitor patterns, revenue insights, and operational recommendations. You can also use vector search to find similar visitors.",
      timestamp: new Date()
    }
  ])
  const [input, setInput] = useState('')
  const [isLoading, setIsLoading] = useState(false)

  const messagesEndRef = useRef(null)

  const { data: aiStatus } = useQuery({
    queryKey: ['aiStatus'],
    queryFn: ({ signal }) => apiGet(settings, '/api/ai/status', { signal }),
    staleTime: 60000
  })
  const llmConfigured = !!aiStatus?.configured

  const scrollToBottom = () => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }

  useEffect(() => {
    scrollToBottom()
  }, [messages])

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!input.trim() || isLoading || !llmConfigured) return

    const userMessage = {
      id: Date.now(),
      type: 'user',
      content: input.trim(),
      timestamp: new Date()
    }

    // The greeting is UI chrome, not conversation; the server keeps the last six turns.
    const history = messages.slice(1).map((m) => ({
      role: m.type === 'user' ? 'user' : 'assistant',
      content: m.content
    }))

    setMessages(prev => [...prev, userMessage])
    setInput('')
    setIsLoading(true)

    const res = await apiFetch(settings, '/api/ai/chat', {
      method: 'POST',
      body: { message: userMessage.content, period: 'week', history },
      timeoutMs: 90000
    })

    if (!res.ok) console.error('Error calling AI:', res.error)
    setMessages(prev => [...prev, {
      id: Date.now() + 1,
      type: 'assistant',
      content: res.ok
        ? (res.data?.response || 'The model returned an empty response.')
        : res.status === 503
          ? 'AI chat is unavailable: the Application service has no LLM configured.'
          : `I couldn't answer that: ${res.error}`,
      timestamp: new Date()
    }])
    setIsLoading(false)
  }

  const suggestedQuestions = [
    "Show me a bar chart of revenue by area",
    "Create a line chart of attraction popularity by hour", 
    "What's the current sentiment analysis breakdown?",
    "Show visitor distribution across park areas",
    "Generate a pie chart of purchase categories",
    "Which attractions have the longest wait times?",
    "Create a chart showing hourly visitor trends"
  ]

  return (
    <div className="flex flex-col h-[500px]">
      {/* Tab Navigation */}
      <div className="mb-3 flex gap-1 border-b border-slate-200" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'chat'}
          onClick={() => setActiveTab('chat')}
          className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium transition-colors ${
            activeTab === 'chat'
              ? 'border-brand-500 text-brand-700'
              : 'border-transparent text-slate-600 hover:text-slate-900'
          }`}
        >
          <Bot className="h-3.5 w-3.5" aria-hidden="true" />
          AI Chat
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'search'}
          onClick={() => setActiveTab('search')}
          className={`-mb-px flex items-center gap-1.5 border-b-2 px-3 py-2 text-xs font-medium transition-colors ${
            activeTab === 'search'
              ? 'border-brand-500 text-brand-700'
              : 'border-transparent text-slate-600 hover:text-slate-900'
          }`}
        >
          <Zap className="h-3.5 w-3.5" aria-hidden="true" />
          Vector Search
        </button>
      </div>

      {activeTab === 'chat' ? (
        <>
          {/* Messages */}
          <div className="mb-3 flex-1 space-y-3 overflow-y-auto scrollbar-thin">
            {messages.map((message) => (
              <div
                key={message.id}
                className={`flex gap-3 ${message.type === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                <div className={`flex gap-2 max-w-[85%] ${message.type === 'user' ? 'flex-row-reverse' : 'flex-row'}`}>
                  <div className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md border ${
                    message.type === 'user'
                      ? 'border-brand-500/40 bg-brand-500/15 text-brand-700'
                      : 'border-slate-300 bg-slate-200 text-slate-700'
                  }`}>
                    {message.type === 'user' ? <User className="w-4 h-4" /> : <Bot className="w-4 h-4" />}
                  </div>
                  
                  <div className={`chat-message ${message.type === 'user' ? 'user' : 'assistant'}`}>
                    {message.type === 'assistant' ? (
                      <ChartRenderer content={message.content} />
                    ) : (
                      <p className="text-sm whitespace-pre-wrap">{message.content}</p>
                    )}
                    <p className="mt-1 font-mono text-[10px] opacity-70">
                      {message.timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </p>
                  </div>
                </div>
              </div>
            ))}
            
            {isLoading && (
              <div className="flex gap-3 justify-start">
                <div className="flex gap-2">
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-slate-300 bg-slate-200 text-slate-700">
                    <Bot className="w-4 h-4" />
                  </div>
                  <div className="chat-message assistant flex items-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span className="text-sm text-slate-600">Analyzing data…</span>
                  </div>
                </div>
              </div>
            )}
            
            <div ref={messagesEndRef} />
          </div>

          {/* Suggested Questions */}
          {messages.length === 1 && (
            <div className="mb-3">
              <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">Try asking</p>
              <div className="flex flex-wrap gap-1">
                {suggestedQuestions.map((question, index) => (
                  <button
                    key={index}
                    type="button"
                    onClick={() => setInput(question)}
                    className="rounded border border-slate-300 bg-slate-200/60 px-2 py-1 text-xs text-slate-700 transition-colors hover:border-brand-500/50 hover:text-slate-900"
                  >
                    {question}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Configuration Warning */}
          {aiStatus && !llmConfigured && (
            <div className="mb-3 flex items-center gap-2 rounded border border-amber-400/30 bg-amber-400/10 px-2.5 py-2">
              <AlertCircle className="h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
              <span className="text-xs text-amber-800">
                AI chat unavailable: choose an LLM provider in Settings
              </span>
            </div>
          )}

          {/* Input Form */}
          <form onSubmit={handleSubmit} className="flex gap-2">
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask about park analytics..."
              className="input-field flex-1"
              disabled={isLoading || !llmConfigured}
            />
            <button
              type="submit"
              disabled={!input.trim() || isLoading || !llmConfigured}
              className="btn-primary px-3"
              aria-label="Send"
            >
              <Send className="h-4 w-4" />
            </button>
          </form>
        </>
      ) : (
        <div className="flex-1 overflow-y-auto scrollbar-thin">
          <VectorSearch />
        </div>
      )}
    </div>
  )
}