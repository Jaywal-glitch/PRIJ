import http from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from './server.mjs';

let server;
let baseUrl;
let originalApiKey;
let originalModel;
let originalElevenLabsKey;

function requestJson(path, body) {
  return new Promise((resolve, reject) => {
    const request = http.request(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        body: JSON.parse(Buffer.concat(chunks).toString()),
      }));
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}

function providerResponse(status, payload, headers = {}) {
  const text = JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] || null },
    text: async () => text,
    json: async () => payload,
  };
}

const successfulResponse = () => providerResponse(200, {
  candidates: [{ content: { parts: [{ text: 'A useful answer.' }] } }],
});

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${address.port}`;
});

beforeEach(() => {
  originalApiKey = process.env.GEMINI_API_KEY;
  originalModel = process.env.GEMINI_MODEL;
  originalElevenLabsKey = process.env.ELEVENLABS_API_KEY;
  process.env.GEMINI_API_KEY = 'mock-only-key';
  process.env.GEMINI_MODEL = 'gemini-3.6-flash';
  delete process.env.ELEVENLABS_API_KEY;
});

afterEach(() => {
  if (originalApiKey === undefined) delete process.env.GEMINI_API_KEY;
  else process.env.GEMINI_API_KEY = originalApiKey;
  if (originalModel === undefined) delete process.env.GEMINI_MODEL;
  else process.env.GEMINI_MODEL = originalModel;
  if (originalElevenLabsKey === undefined) delete process.env.ELEVENLABS_API_KEY;
  else process.env.ELEVENLABS_API_KEY = originalElevenLabsKey;
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

function requestRaw(path, body) {
  return new Promise((resolve, reject) => {
    const request = http.request(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        contentType: response.headers['content-type'] || '',
        body: Buffer.concat(chunks),
      }));
    });
    request.on('error', reject);
    request.end(JSON.stringify(body));
  });
}

describe('Gemini API requests', () => {
  it('generates responses server-side and keeps the key out of the URL', async () => {
    let calledUrl;
    let calledOptions;
    vi.stubGlobal('fetch', vi.fn(async (url, options) => {
      calledUrl = String(url);
      calledOptions = options;
      return successfulResponse();
    }));

    const response = await requestJson('/api/ajax', { message: 'Explain model context windows.' });

    expect(response.status).toBe(200);
    expect(response.body.result.answer).toBe('A useful answer.');
    expect(calledUrl).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent');
    expect(calledUrl).not.toContain('mock-only-key');
    expect(calledOptions.headers['x-goog-api-key']).toBe('mock-only-key');
  });

  it('returns a clear configuration error without calling Google when the key is missing', async () => {
    delete process.env.GEMINI_API_KEY;
    const providerFetch = vi.fn();
    vi.stubGlobal('fetch', providerFetch);

    const response = await requestJson('/api/ajax', { message: 'Explain AI.' });

    expect(response.status).toBe(503);
    expect(response.body.error).toContain('GEMINI_API_KEY');
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it('does not retry permanent authentication and model errors', async () => {
    for (const [status, providerError, message] of [
      [403, { status: 'PERMISSION_DENIED', message: 'invalid key: do not expose' }, 'API key'],
      [404, { status: 'NOT_FOUND', message: 'model unavailable' }, 'configured model'],
      [400, { status: 'INVALID_ARGUMENT', message: 'API key not valid' }, 'API key'],
      [400, { status: 'INVALID_ARGUMENT', message: 'Unknown model name' }, 'configured model'],
    ]) {
      const providerFetch = vi.fn(async () => providerResponse(status, { error: providerError }));
      vi.stubGlobal('fetch', providerFetch);

      const response = await requestJson('/api/ajax', { message: 'Explain AI.' });

      expect(response.status).toBe(503);
      expect(response.body.error).toContain(message);
      expect(JSON.stringify(response.body)).not.toContain('do not expose');
      expect(providerFetch).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    }
  });

  it('reports exhausted quota without retrying it', async () => {
    const providerFetch = vi.fn(async () => providerResponse(429, {
      error: { status: 'RESOURCE_EXHAUSTED', message: 'Per-day quota limit exhausted' },
    }));
    vi.stubGlobal('fetch', providerFetch);

    const response = await requestJson('/api/ajax', { message: 'Explain AI.' });

    expect(response.status).toBe(429);
    expect(response.body.error).toContain('quota or billing limit is exhausted');
    expect(providerFetch).toHaveBeenCalledTimes(1);
  });

  it('reports depleted prepaid billing without retrying it', async () => {
    const providerFetch = vi.fn(async () => providerResponse(402, {
      error: { status: 'PAYMENT_REQUIRED', message: 'Prepay credits are depleted' },
    }));
    vi.stubGlobal('fetch', providerFetch);

    const response = await requestJson('/api/ajax', { message: 'Explain AI.' });

    expect(response.status).toBe(402);
    expect(response.body.error).toContain('billing limit');
    expect(providerFetch).toHaveBeenCalledTimes(1);
  });

  it('retries a transient per-minute rate limit using the provider retry hint', async () => {
    const providerFetch = vi.fn()
      .mockResolvedValueOnce(providerResponse(429, {
        error: { status: 'RESOURCE_EXHAUSTED', message: 'Requests per minute limit reached' },
      }, { 'retry-after': '0' }))
      .mockResolvedValueOnce(successfulResponse());
    vi.stubGlobal('fetch', providerFetch);

    const response = await requestJson('/api/ajax', { message: 'Explain AI.' });

    expect(response.status).toBe(200);
    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  it('retries transient provider failures and succeeds within the bounded retry window', async () => {
    const providerFetch = vi.fn()
      .mockResolvedValueOnce(providerResponse(503, { error: { message: 'temporarily unavailable' } }))
      .mockResolvedValueOnce(successfulResponse());
    vi.stubGlobal('fetch', providerFetch);

    const response = await requestJson('/api/ajax', { message: 'Explain AI.' });

    expect(response.status).toBe(200);
    expect(response.body.result.answer).toBe('A useful answer.');
    expect(providerFetch).toHaveBeenCalledTimes(2);
  });

  it('stops after the maximum number of transient attempts and sanitizes the response', async () => {
    const providerFetch = vi.fn(async () => providerResponse(503, {
      error: { message: 'Sensitive provider diagnostics and prompt contents' },
    }));
    vi.stubGlobal('fetch', providerFetch);

    const response = await requestJson('/api/ajax', { message: 'Explain AI.' });

    expect(response.status).toBe(503);
    expect(response.body.error).toContain('temporarily unavailable');
    expect(JSON.stringify(response.body)).not.toContain('Sensitive');
    expect(providerFetch).toHaveBeenCalledTimes(3);
  });

  it('reports backend health separately from Gemini connectivity', async () => {
    const response = await new Promise((resolve, reject) => {
      http.get(`${baseUrl}/api/health`, (result) => {
        const chunks = [];
        result.on('data', (chunk) => chunks.push(chunk));
        result.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString())));
      }).on('error', reject);
    });

    expect(response.ok).toBe(true);
    expect(response.gemini).toEqual({ configured: true, connectivity: 'NOT_CHECKED' });
  });
});

describe('Neural TTS endpoint', () => {
  it('rejects empty text', async () => {
    const response = await requestRaw('/api/tts', { text: '' });
    expect(response.status).toBe(400);
    expect(JSON.parse(response.body.toString()).error).toBe('Text is required in request body.');
  });

  it('reports missing configuration and enables browser fallback', async () => {
    delete process.env.ELEVENLABS_API_KEY;
    const response = await requestRaw('/api/tts', { text: 'PRIJ fallback test' });

    expect(response.status).toBe(503);
    const payload = JSON.parse(response.body.toString());
    expect(payload.fallback).toBe('speechSynthesis');
    expect(payload.error).toBe('Neural TTS is not configured on the server.');
  });

  it('returns provider failure as a sanitized fallback response', async () => {
    process.env.ELEVENLABS_API_KEY = 'mock-elevenlabs-key';
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: false,
      status: 401,
    })));

    const response = await requestRaw('/api/tts', { text: 'PRIJ provider failure test' });

    expect(response.status).toBe(502);
    const payload = JSON.parse(response.body.toString());
    expect(payload.fallback).toBe('speechSynthesis');
    expect(payload.error).toBe('The neural TTS provider is unavailable.');
  });

  it('returns real audio bytes for valid provider response', async () => {
    process.env.ELEVENLABS_API_KEY = 'mock-elevenlabs-key';
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new TextEncoder().encode('mock-mp3-audio').buffer,
    })));

    const response = await requestRaw('/api/tts', { text: 'PRIJ valid audio test' });

    expect(response.status).toBe(200);
    expect(response.contentType).toContain('audio/mpeg');
    expect(response.body.length).toBeGreaterThan(0);
    expect(response.body.toString()).toBe('mock-mp3-audio');
  });
});
