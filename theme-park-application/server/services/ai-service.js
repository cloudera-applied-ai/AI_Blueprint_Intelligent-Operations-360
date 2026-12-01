'use strict';

/**
 * LLM service.
 *
 * Ported from the original ai-service.js, which was already provider-agnostic
 * (raw fetch against an OpenAI-compatible /chat/completions). Both providers
 * the Settings page offers speak that API: Cloudera AI Inference and Mistral AI
 * (whose function calling takes the same tools/tool_calls shapes). The
 * connection comes from llm-settings.js and can change while the server runs.
 * What changed from the original:
 *
 *   * Context comes from SQL over the warehouse rather than from a live
 *     simulator object, so the model can answer questions about history instead
 *     of only about the current process.
 *
 *   * The `/api/ai/chat` keyword fast-path is gone. It sniffed the message for
 *     "customer" plus "negative"/"social" and bypassed the model entirely — and
 *     it threw a ReferenceError every single time, because the handler computed
 *     `balancedPosts` while the templates referenced an undeclared
 *     `negativePosts`. Those questions are now answered by giving the model real
 *     query results.
 *
 *   * The cache key no longer includes a coarsened snapshot of live park state,
 *     which made it miss constantly.
 */

const crypto = require('crypto');
const config = require('../config');
const { LlmSettings } = require('./llm-settings');

const CHART_INSTRUCTIONS = `
When a chart would help, emit a fenced \`\`\`json block containing a Chart.js-style config:
{"type":"bar|line|pie","title":"...","data":{"labels":[...],"datasets":[{"label":"...","data":[...]}]}}
Use at most three charts. Put prose outside the fences.`.trim();

class AiService {
  constructor({ queryEngine = null, analytics = null, settings = null } = {}) {
    this.engine = queryEngine;
    this.analytics = analytics;
    this.settings = settings || new LlmSettings();
    this.active = null;
    this.configured = false;
    this.cache = new Map();
    this.stats = { calls: 0, cacheHits: 0, errors: 0, tokensIn: 0, tokensOut: 0 };
  }

  initialize() {
    return this.use(this.settings.active());
  }

  /** Switch to a connection from LlmSettings (null turns the LLM off). */
  use(active) {
    // The original accepted the placeholder from .env.example and then failed on
    // the first request; reject obviously-unset keys up front.
    const key = active?.apiKey || '';
    const unset = !key || key.length < 10 || key === 'your_openai_api_key_here';
    this.active = unset ? null : active;
    this.configured = Boolean(this.active);
    this.cache.clear();
    if (this.configured) {
      console.log(`LLM: ${this.active.label}, ${this.active.model} via ${this.active.endpoint}`);
    } else {
      console.warn('Warning: LLM not configured (Settings > LLM) — AI routes will return 503');
    }
    return this.configured;
  }

  /** Save settings from the browser and switch to them. */
  saveSettings(patch) {
    this.use(this.settings.save(patch));
    return this.settings.view();
  }

  get model() {
    return this.active?.model || null;
  }

  isConfigured() {
    return this.configured;
  }

  cacheKey(messages, contextDigest) {
    const last = messages[messages.length - 1]?.content || '';
    return crypto.createHash('md5').update(`${last}::${contextDigest}`).digest('hex');
  }

  getCached(key) {
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > config.ai.cacheTtlSeconds * 1000) {
      this.cache.delete(key);
      return null;
    }
    this.stats.cacheHits += 1;
    return hit.value;
  }

  setCached(key, value) {
    if (this.cache.size > 200) {
      const oldest = [...this.cache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.cache.delete(oldest[0]);
    }
    this.cache.set(key, { value, at: Date.now() });
  }

  /**
   * Raw completion call.
   *
   * With `tools` (OpenAI function-calling schema, which Cloudera AI Inference
   * also speaks) the reply may be tool calls instead of text; the result then
   * carries `toolCalls` and the assistant `message` to append to the transcript.
   */
  async complete(messages, { temperature = 0.4, maxTokens = config.ai.maxTokens, tools = null } = {}) {
    if (!this.configured) {
      throw Object.assign(new Error('LLM is not configured'), { code: 'LLM_UNCONFIGURED', status: 503 });
    }
    this.stats.calls += 1;
    try {
      const result = await this.request(this.active, { messages, temperature, maxTokens, tools });
      const usage = result.usage;
      this.stats.tokensIn += usage.prompt_tokens || 0;
      this.stats.tokensOut += usage.completion_tokens || 0;
      return result;
    } catch (err) {
      this.stats.errors += 1;
      throw err;
    }
  }

  /** One /chat/completions call against a given connection. */
  async request(active, { messages, temperature, maxTokens, tools = null, timeoutMs = 60_000 }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${active.endpoint}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${active.apiKey}`,
        },
        body: JSON.stringify({
          model: active.model,
          messages,
          temperature,
          max_tokens: maxTokens,
          ...(tools && tools.length ? { tools, tool_choice: 'auto' } : {}),
        }),
      });

      if (!res.ok) {
        const detail = await res.text();
        throw new Error(`LLM ${res.status}: ${detail.slice(0, 300)}`);
      }

      const payload = await res.json();
      const usage = payload.usage || {};
      const message = payload.choices?.[0]?.message || {};
      const content = message.content || '';
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      if (!content && toolCalls.length === 0) throw new Error('LLM returned no content');
      return { content, toolCalls, message, usage, model: payload.model || active.model };
    } catch (err) {
      if (err.name === 'AbortError') throw new Error(`LLM request timed out after ${timeoutMs / 1000}s`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Try settings from the browser before saving them: one short completion.
   * Unsaved fields are merged over the saved ones, so a blank key field tests
   * the key already on the server.
   */
  async testSettings(patch) {
    const active = LlmSettings.resolve(this.settings.merge(patch));
    const started = Date.now();
    try {
      const result = await this.request(active, {
        messages: [{ role: 'user', content: 'Reply with the single word: ready' }],
        temperature: 0,
        maxTokens: 10,
        timeoutMs: 20_000,
      });
      return {
        ok: true, provider: active.label, model: result.model,
        reply: result.content.slice(0, 80), latencyMs: Date.now() - started,
      };
    } catch (err) {
      return { ok: false, provider: active.label, model: active.model, error: err.message };
    }
  }

  /**
   * Answer a question about the park, grounded in query results.
   *
   * `context` is assembled by the caller (routes/ai.js) from real analytics, so
   * the model is summarising data rather than inventing it.
   */
  async chat(message, context, { history = [] } = {}) {
    const contextJson = JSON.stringify(context);
    const key = this.cacheKey([...history, { content: message }], contextJson.slice(0, 2000));
    const cached = this.getCached(key);
    if (cached) return { ...cached, cached: true };

    const messages = [
      {
        role: 'system',
        content: [
          'You are an analyst for the Magical Adventure theme park.',
          'Answer only from the DATA block. If the data does not contain the answer, say so plainly.',
          'Never invent figures. Quote numbers exactly as given.',
          'Be concise: a short paragraph, or a few bullets.',
          CHART_INSTRUCTIONS,
        ].join('\n'),
      },
      ...history.slice(-6),
      { role: 'user', content: `DATA:\n${contextJson}\n\nQUESTION: ${message}` },
    ];

    const result = await this.complete(messages);
    const value = {
      response: result.content,
      model: result.model,
      usage: result.usage,
      contextKeys: Object.keys(context),
    };
    this.setCached(key, value);
    return { ...value, cached: false };
  }

  /** Narrative insight over a supplied data block. */
  async insight(topic, data, { instruction = null } = {}) {
    const messages = [
      {
        role: 'system',
        content: [
          'You are an analyst for a theme park operator.',
          'Produce two or three specific, actionable observations from the DATA.',
          'Reference concrete figures. Do not speculate beyond the data.',
          CHART_INSTRUCTIONS,
        ].join('\n'),
      },
      {
        role: 'user',
        content: `TOPIC: ${topic}\n${instruction ? `FOCUS: ${instruction}\n` : ''}DATA:\n${JSON.stringify(data)}`,
      },
    ];
    const result = await this.complete(messages, { temperature: 0.5 });
    return { topic, insight: result.content, model: result.model };
  }

  /** Embeddings, for the vector index. */
  async embed(texts) {
    if (!this.configured) {
      throw Object.assign(new Error('LLM is not configured'), { code: 'LLM_UNCONFIGURED', status: 503 });
    }
    if (!this.active.embeddingModel) {
      throw Object.assign(new Error(`No embedding model set for ${this.active.label} (Settings > LLM)`),
        { code: 'LLM_UNCONFIGURED', status: 503 });
    }
    const input = Array.isArray(texts) ? texts : [texts];

    const res = await fetch(`${this.active.endpoint}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.active.apiKey}`,
      },
      body: JSON.stringify({ model: this.active.embeddingModel, input }),
    });

    if (!res.ok) {
      const detail = await res.text();
      throw new Error(`Embeddings ${res.status}: ${detail.slice(0, 300)}`);
    }

    const payload = await res.json();
    const vectors = (payload.data || []).map((d) => d.embedding);

    // Catch the dimension mismatch that silently broke every upsert in the
    // original: it configured a 768-dimension index while using
    // text-embedding-ada-002, which emits 1536.
    if (vectors.length && vectors[0].length !== config.pinecone.dimension) {
      throw new Error(
        `Embedding dimension ${vectors[0].length} does not match PINECONE_DIMENSION `
        + `${config.pinecone.dimension} — the index and the model disagree`,
      );
    }
    return vectors;
  }

  report() {
    return {
      configured: this.configured,
      provider: this.active?.provider || 'none',
      providerLabel: this.active?.label || null,
      model: this.active?.model || null,
      endpoint: this.active?.endpoint || null,
      embeddingModel: this.active?.embeddingModel || null,
      ...this.stats,
      cacheSize: this.cache.size,
    };
  }
}

module.exports = { AiService, CHART_INSTRUCTIONS };
