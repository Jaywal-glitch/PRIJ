import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  categories,
  sourceRegistry,
  refreshIntelligence,
  getCachedItems,
  getLastUpdated,
  filterItems,
  intelligencePayload,
  diverseTop,
  getRelevantNewsForQuery,
} from './services/intelligence.mjs';
import { generateBritishAudio } from './services/tts.mjs';
import { getMemories, addMemory, removeMemory, getMemoryContextString } from './services/memory.mjs';

// Securely load environment configurations
dotenv.config({ path: '.env.local' });
dotenv.config();

const app = express();
const port = Number(process.env.PORT || 3001);
const refreshIntervalMs = 10 * 60 * 1000;

const corsOrigin = process.env.CORS_ORIGIN;
app.use(cors(corsOrigin ? { origin: corsOrigin } : { origin: false }));
app.use(express.json({ limit: '1mb' }));

function sanitizeErrorMessage(msg) {
  return String(msg || '').replace(/key=[a-zA-Z0-9_-]+/gi, 'key=[REDACTED]');
}

// Neural British TTS endpoint
function ttsErrorResponse(error) {
  const message = sanitizeErrorMessage(error instanceof Error ? error.message : 'Neural TTS is unavailable.');
  if (/ELEVENLABS_API_KEY is not configured/i.test(message)) {
    return { status: 503, error: 'Neural TTS is not configured on the server.', fallback: 'speechSynthesis' };
  }
  if (/ElevenLabs TTS provider returned HTTP/i.test(message)) {
    return { status: 502, error: 'The neural TTS provider is unavailable.', fallback: 'speechSynthesis' };
  }
  return { status: 503, error: 'Neural TTS is unavailable.', fallback: 'speechSynthesis' };
}

app.get('/api/tts', async (req, res) => {
  try {
    const text = String(req.query.text || '').trim();
    if (!text) {
      return res.status(400).json({ ok: false, error: 'Text query parameter is required.' });
    }
    const audioBuffer = await generateBritishAudio(text);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.send(audioBuffer);
  } catch (error) {
    const failure = ttsErrorResponse(error);
    res.status(failure.status).json({ ok: false, error: failure.error, fallback: failure.fallback });
  }
});

app.post('/api/tts', async (req, res) => {
  try {
    const text = String(req.body?.text || '').trim();
    if (!text) {
      return res.status(400).json({ ok: false, error: 'Text is required in request body.' });
    }
    const audioBuffer = await generateBritishAudio(text);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Cache-Control', 'no-store');
    res.send(audioBuffer);
  } catch (error) {
    const failure = ttsErrorResponse(error);
    res.status(failure.status).json({ ok: false, error: failure.error, fallback: failure.fallback });
  }
});

// Personal memory endpoints
app.get('/api/memory', async (_, res) => {
  try {
    const memories = await getMemories();
    res.json({ ok: true, memories });
  } catch (error) {
    res.status(500).json({ ok: false, error: sanitizeErrorMessage(error.message) });
  }
});

app.post('/api/memory', async (req, res) => {
  try {
    const { content, category, tags } = req.body || {};
    if (!content) {
      return res.status(400).json({ ok: false, error: 'Memory content is required.' });
    }
    const item = await addMemory({ content, category, tags });
    res.json({ ok: true, memory: item });
  } catch (error) {
    res.status(500).json({ ok: false, error: sanitizeErrorMessage(error.message) });
  }
});

app.delete('/api/memory/:id', async (req, res) => {
  try {
    const { id } = req.params;
    await removeMemory(id);
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ ok: false, error: sanitizeErrorMessage(error.message) });
  }
});

// Executive daily technology briefing endpoint
app.get('/api/briefing', async (_, res) => {
  try {
    if (!getLastUpdated()) await refreshIntelligence();
    const topItems = diverseTop(getCachedItems(), 6);
    const briefingPrompt = "Deliver a calm, articulate, highly informative daily technology briefing. Synthesize today's most important headlines and breakthroughs, highlight any multi-source corroborated stories, and provide an executive summary.";
    const newsContext = compactNewsContext(topItems);
    const result = await callGemini({
      newsContext,
      intent: 'current-news',
      message: briefingPrompt,
      history: [],
      clientContext: { mode: 'briefing' },
    });

    res.json({
      ok: true,
      briefing: result.answer,
      summary: result.summary,
      sources: topItems.map((item) => ({
        id: item.id,
        title: item.title,
        source: item.source,
        url: item.url,
      })),
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    const failure = getPublicGeminiError(error);
    res.status(failure.status).json({ ok: false, error: failure.error });
  }
});

// REST endpoints for intelligence
app.get('/api/intelligence', async (req, res) => {
  if (!getLastUpdated()) await refreshIntelligence();
  res.json(intelligencePayload(filterItems(getCachedItems(), req.query)));
});

app.get('/api/intelligence/top', async (req, res) => {
  if (!getLastUpdated()) await refreshIntelligence();
  res.json(intelligencePayload(diverseTop(filterItems(getCachedItems(), req.query), 10)));
});

app.get('/api/intelligence/latest', async (req, res) => {
  if (!getLastUpdated()) await refreshIntelligence();
  const latest = [...getCachedItems()].sort((a, b) => new Date(b.publishedAt || 0).getTime() - new Date(a.publishedAt || 0).getTime());
  res.json(intelligencePayload(filterItems(latest, req.query)));
});

app.get('/api/intelligence/search', async (req, res) => {
  if (!getLastUpdated()) await refreshIntelligence();
  res.json(intelligencePayload(filterItems(getCachedItems(), req.query)));
});

app.get('/api/intelligence/categories', (_, res) => res.json({ ok: true, categories }));
app.get('/api/intelligence/sources', (_, res) => res.json({ ok: true, sources: sourceRegistry }));

app.post('/api/intelligence/refresh', async (_, res) => {
  const refresh = await refreshIntelligence();
  res.json({ ...intelligencePayload(diverseTop(getCachedItems(), 10)), refresh });
});

app.get('/api/intelligence/refresh', async (_, res) => {
  const refresh = await refreshIntelligence();
  res.json({ ...intelligencePayload(diverseTop(getCachedItems(), 10)), refresh });
});

export function classifyRequest(message) {
  const text = String(message || '').toLowerCase();
  if (!text.trim()) return 'casual-conversation';

  if (/^(hello|hi\b|hey\b|good morning|good evening|thanks|thank you|what can you do|who are you)/.test(text)) {
    return 'casual-conversation';
  }

  if (/compare|versus|\bvs\b|difference between|latest .* and .* news|openai and google|openai.*google/.test(text)) {
    return 'comparison';
  }

  if (/summarize|summary|tell me more about the (first|second|third|\w+) story|the (first|second|third) story|article context/.test(text)) {
    return 'article-summarization';
  }

  // Current news & live updates (reliably catches "What's new in AI?", "Latest AI news", etc.)
  if (/what'?s new|whats new|what is new|what happened|what'?s happening|whats happening|latest|top stories|today|news|happening in ai|what happened in ai today|what about|developments?|recent updates?|headlines?|pulse|briefing/.test(text)) {
    return 'current-news';
  }

  if (/\bstory\b/.test(text)) {
    return 'article-summarization';
  }

  if (/nvidia|openai|google|anthropic|microsoft|meta|xai|apple|techcrunch|the verge|ai news/.test(text)) {
    return 'specific-news-topic';
  }

  if (/error|bug|debug|python|typescript|lint|build|test|stack trace/.test(text)) {
    return 'assistant-command';
  }

  if (/learn|course|path|teach|explain|what is|how does|why does/.test(text)) {
    return 'general-knowledge';
  }

  return 'general-knowledge';
}

function compactNewsContext(items) {
  if (!items || items.length === 0) {
    return 'LIVE NEWS:\nNo currently verified news items are available for the requested topic.';
  }

  const selected = items.slice(0, 8);
  const lines = selected.map((item, index) => {
    const ts = item.publishedAt || item.fetchedAt || 'unknown time';
    const corroboration = item.relatedSources?.length
      ? ` [CORROBORATED by: ${item.relatedSources.map((s) => s.name).join(', ')}]`
      : '';
    return `${index + 1}. Source: ${item.source}${corroboration}\nHeadline: "${item.title}"\nPublished: ${ts}\nSummary: ${item.summary || item.description || 'No summary provided.'}\nLink: ${item.url}`;
  });

  return ['LIVE GROUNDED NEWS CONTEXT (Verified from RSS feeds):', ...lines].join('\n\n');
}

function extractConversationWindow(history = []) {
  return Array.isArray(history) ? history.slice(-5).map((entry) => ({
    role: String(entry.role || 'user'),
    content: String(entry.content || '').slice(0, 300),
  })) : [];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class GeminiProviderError extends Error {
  constructor(kind, status, message, retryAfterMs = null) {
    super(message);
    this.name = 'GeminiProviderError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function getGeminiErrorPayload(body) {
  try {
    return JSON.parse(body)?.error || {};
  } catch {
    return {};
  }
}

function getRetryHintMs(response, providerError) {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const dateDelay = Date.parse(retryAfter) - Date.now();
    const delay = Number.isFinite(seconds) ? seconds * 1000 : dateDelay;
    if (Number.isFinite(delay) && delay >= 0) return delay;
  }

  const details = Array.isArray(providerError.details) ? providerError.details : [];
  const retryInfo = details.find((detail) => detail['@type']?.endsWith('.RetryInfo'));
  const retryDelay = String(retryInfo?.retryDelay || '').match(/^(\d+(?:\.\d+)?)s$/);
  return retryDelay ? Number(retryDelay[1]) * 1000 : null;
}

function isPermanentQuotaFailure(text) {
  const lower = String(text || '').toLowerCase();
  if (/per.?minute|per.?second|requests? per minute|tokens? per minute|rate.?limit|\b(?:rpm|tpm)\b/.test(lower)) {
    return false;
  }
  const quotaFailure = /quota.{0,120}(?:exceed|exhaust|deplet)|(?:exceed|exhaust|deplet).{0,120}quota/i.test(lower);
  const longerWindow = /daily|per.?day|monthly|billing|prepay|credit/.test(lower);
  return quotaFailure && (longerWindow || !/temporar|retry|try again later/.test(lower));
}

function retryableStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function providerFailure(status, providerError, retryAfterMs) {
  const providerText = `${providerError.status || ''} ${providerError.message || ''} ${JSON.stringify(providerError.details || [])}`;
  if (status === 401 || status === 403 || (status === 400 && /api.?key|credential|unauthorized|not authorized/i.test(providerText))) {
    return new GeminiProviderError('authentication', status, 'Gemini rejected the configured API key.');
  }
  if (status === 404 || providerError.status === 'NOT_FOUND' || (status === 400 && /\bmodel\b/i.test(providerText))) {
    return new GeminiProviderError('model', status, 'Gemini could not find the configured model.');
  }
  if (status === 402) {
    return new GeminiProviderError('quota', status, 'Gemini project billing is not available.');
  }
  if (status === 429 && isPermanentQuotaFailure(providerText)) {
    return new GeminiProviderError('quota', status, 'The Gemini project quota is exhausted.');
  }
  if (status === 429) {
    return new GeminiProviderError('rate-limit', status, 'Gemini is rate limiting requests.', retryAfterMs);
  }
  if (status === 400) {
    return new GeminiProviderError('request', status, 'Gemini rejected the request or configured model.');
  }
  if (retryableStatus(status)) {
    return new GeminiProviderError('transient', status, 'Gemini is temporarily unavailable.', retryAfterMs);
  }
  return new GeminiProviderError('provider', status || 502, 'Gemini could not process the request.');
}

function getPublicGeminiError(error) {
  if (!(error instanceof GeminiProviderError)) {
    return { status: 500, error: 'PRIJ could not process the request because the backend encountered an error.' };
  }

  switch (error.kind) {
    case 'configuration':
      return { status: 503, error: 'PRIJ is not configured for Gemini. Set GEMINI_API_KEY in the server environment.' };
    case 'authentication':
      return { status: 503, error: 'Gemini rejected the server API key. Verify it is valid, enabled, and restricted to the Gemini API.' };
    case 'model':
      return { status: 503, error: 'Gemini could not find the configured model. Check the server GEMINI_MODEL value.' };
    case 'request':
      return { status: 502, error: 'Gemini rejected this request or model configuration.' };
    case 'quota':
      return {
        status: error.status === 402 ? 402 : 429,
        error: 'The Gemini project quota or billing limit is exhausted. Check Google AI Studio usage and billing.',
      };
    case 'rate-limit':
      return { status: 429, error: 'Gemini is rate limiting requests. Please wait before trying again.' };
    case 'transient':
      return { status: 503, error: 'Gemini is temporarily unavailable. Please try again soon.' };
    default:
      return { status: 502, error: 'Gemini could not process the request. Please check the server configuration.' };
  }
}

export async function callGemini({ newsContext, intent, message, history, clientContext }) {
  const geminiKey = process.env.GEMINI_API_KEY || '';
  if (!geminiKey.trim()) {
    throw new GeminiProviderError('configuration', 503, 'GEMINI_API_KEY is not configured.');
  }

  const model = process.env.GEMINI_MODEL || 'gemini-3.6-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const system = [
    'You are PRIJ, an advanced, calm, precise, and articulate personal technology intelligence assistant.',
    'When current live news context is provided, ground your response in the retrieved news and cite sources by name (e.g. "According to Ars Technica...", "MIT Technology Review reports..."). Explicitly mention when a story is corroborated across multiple sources.',
    'Only if current news was specifically requested and the live feed has no matching evidence, state clearly: "I cannot verify that event from the current live feed."',
    'For general knowledge, explanations (such as "Explain AI"), concepts, architectural overviews, learning paths, or code questions, provide thorough, complete, and insightful explanations drawing upon your knowledge. Do NOT claim a lack of evidence for general technical inquiries.',
    'Never invent sources, article titles, or events.',
    'Format responses cleanly using markdown headers, paragraphs, bullet points, or code blocks where appropriate.',
  ].join('\n');

  const memoryContext = await getMemoryContextString();
  const historyContents = extractConversationWindow(history).map((entry) => ({
    role: entry.role === 'assistant' || entry.role === 'model' ? 'model' : 'user',
    parts: [{ text: entry.content }],
  }));
  const payload = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [...historyContents, {
      role: 'user',
      parts: [{
        text: `INTENT: ${intent}\n\nUSER_MESSAGE: ${message}\n\nCONTEXT:\n${newsContext || 'No current live news context was needed.'}\n\nPERSONAL_MEMORY:\n${memoryContext}\n\nCLIENT_CONTEXT:\n${JSON.stringify(clientContext || {})}`,
      }],
    }],
    generationConfig: {
      temperature: 0.35,
      topP: 0.95,
      maxOutputTokens: 2048,
    },
  };

  const maxAttempts = 3;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let response;
    let body;
    const timeout = new AbortController();
    const timeoutId = setTimeout(() => timeout.abort(), 20000);
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
        body: JSON.stringify(payload),
        signal: timeout.signal,
      });
      body = await response.text();
      clearTimeout(timeoutId);
    } catch (error) {
      clearTimeout(timeoutId);
      if (error instanceof GeminiProviderError) throw error;
      const transient = error instanceof Error && (error.name === 'AbortError' || error.name === 'TypeError');
      if (!transient) {
        throw new GeminiProviderError('provider', 502, 'Gemini request failed.');
      }

      if (attempt < maxAttempts - 1) {
        const delay = Math.min(10000, 400 * (2 ** attempt) * (0.8 + Math.random() * 0.4));
        await sleep(delay);
        continue;
      }
      throw new GeminiProviderError('transient', 503, 'Gemini request timed out or failed temporarily.');
    }

    if (!response.ok) {
      const providerError = getGeminiErrorPayload(body);
      const retryHint = getRetryHintMs(response, providerError);
      const failure = providerFailure(response.status, providerError, retryHint);
      if (failure.kind === 'transient' || failure.kind === 'rate-limit') {
        if (attempt < maxAttempts - 1) {
          const backoff = Math.min(10000, 400 * (2 ** attempt) * (0.8 + Math.random() * 0.4));
          const delay = Math.max(backoff, failure.retryAfterMs || 0);
          if (delay <= 10000) {
            await sleep(delay);
            continue;
          }
        }
      }
      throw failure;
    }

    let json;
    try {
      json = JSON.parse(body);
    } catch {
      throw new GeminiProviderError('provider', 502, 'Gemini returned an invalid response.');
    }
    const text = json?.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('\n')?.trim();
    if (!text) {
      throw new GeminiProviderError('provider', 502, 'Gemini returned an empty response.');
    }

    const summary = text.slice(0, 220).replace(/\n+/g, ' ').trim();
    return { answer: text, summary };
  }

  throw new GeminiProviderError('transient', 503, 'Gemini is temporarily unavailable.');
}

// Canonical internal handler for assistant queries
async function handleAjaxAssistantRequest(req, res) {
  let metadata = {
    intent: 'general-knowledge',
    usedNews: false,
    itemCount: 0,
    sourceStatus: getLastUpdated() ? 'LIVE' : 'CACHED',
    sources: [],
  };

  try {
    const { message, prompt, conversationHistory = [], history = [], clientContext = {}, mode } = req.body || {};
    const userMessage = String(message || prompt || '').trim();
    if (!userMessage) {
      return res.status(400).json({ ok: false, error: 'A message or prompt is required.' });
    }

    const conversation = Array.isArray(conversationHistory) && conversationHistory.length > 0 ? conversationHistory : Array.isArray(history) ? history : [];
    const intent = mode ? String(mode) : classifyRequest(userMessage);
    const shouldFetchNews = ['current-news', 'specific-news-topic', 'comparison', 'article-summarization'].includes(intent);

    let newsContext = 'No current live news context was needed for this request.';
    let newsItems = [];

    if (shouldFetchNews) {
      if (!getLastUpdated()) await refreshIntelligence();
      newsItems = getRelevantNewsForQuery(getCachedItems(), userMessage);
      if (newsItems.length === 0) {
        newsContext = 'LIVE NEWS:\nNo relevant live intelligence verified from the current feed.';
      } else {
        newsContext = compactNewsContext(newsItems);
      }
    }

    const sourcesMetadata = newsItems.map((item) => ({
      id: item.id,
      title: item.title,
      source: item.source,
      url: item.url,
      publishedAt: item.publishedAt,
      corroboratedBy: item.relatedSources?.map((s) => s.name) || [],
    }));

    metadata = {
      intent,
      usedNews: shouldFetchNews,
      itemCount: newsItems.length,
      sourceStatus: getLastUpdated() ? 'LIVE' : 'CACHED',
      sources: sourcesMetadata,
    };

    const result = await callGemini({
      prompt: userMessage,
      newsContext,
      intent,
      message: userMessage,
      history: conversation,
      clientContext,
    });

    const answer = {
      id: randomUUID(),
      answer: result.answer,
      summary: result.summary,
      mode: intent,
      confidence: 0.92,
      generatedAt: new Date().toISOString(),
      sources: sourcesMetadata,
    };

    const wantsStream = String(req.headers.accept || '').includes('text/event-stream') || String(req.query.stream || '').toLowerCase() === 'true';
    if (wantsStream) {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      res.write(`event: start\ndata: ${JSON.stringify({ ok: true, result: answer, metadata })}\n\n`);

      const text = String(answer.answer || '');
      const chunkSize = 80;
      for (let index = 0; index < text.length; index += chunkSize) {
        const piece = text.slice(index, index + chunkSize);
        res.write(`event: chunk\ndata: ${JSON.stringify({ delta: piece })}\n\n`);
      }

      res.write(`event: done\ndata: ${JSON.stringify({ ok: true, result: answer, metadata })}\n\n`);
      res.end();
      return;
    }

    return res.json({
      ok: true,
      result: answer,
      metadata,
    });
  } catch (error) {
    const failure = getPublicGeminiError(error);
    console.error('PRIJ assistant request failed:', {
      category: error instanceof GeminiProviderError ? error.kind : 'internal',
      status: error instanceof GeminiProviderError ? error.status : 500,
    });
    return res.status(failure.status).json({ ok: false, error: failure.error, metadata });
  }
}

// Canonical assistant endpoint
app.post('/api/ajax', handleAjaxAssistantRequest);

// Backward-compatibility alias
app.post('/api/assistant/chat', handleAjaxAssistantRequest);

app.get('/api/health', (_, res) => {
  res.json({
    ok: true,
    status: 'PRIJ assistant backend online',
    gemini: {
      configured: Boolean(process.env.GEMINI_API_KEY?.trim()),
      connectivity: 'NOT_CHECKED',
    },
    intelligence: { status: getLastUpdated() ? 'READY' : 'PENDING', lastUpdated: getLastUpdated(), cachedCount: getCachedItems().length },
  });
});

export { app };

const isDirectEntry = typeof import.meta.url === 'string' && typeof process.argv[1] === 'string'
  ? path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  : false;
if (isDirectEntry) {
  app.listen(port, () => {
    console.log(`PRIJ backend listening on http://localhost:${port}`);
    void refreshIntelligence();
  });

  setInterval(() => { void refreshIntelligence(); }, refreshIntervalMs).unref();
} else {
  console.log('PRIJ server routes loaded without auto-starting the Express listener.');
}
