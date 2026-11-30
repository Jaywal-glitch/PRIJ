# PRIJ

PRIJ is a voice-capable personal technology intelligence assistant. This project is an independent codebase derived from the verified AJAX source commit `a0768a999c82d86c772b5630f677f220befd2cb2`.

## Technology

- React, TypeScript, and Vite frontend
- Express API backend adapted for Netlify Functions
- Google Gemini `generateContent` integration
- Browser SpeechRecognition and SpeechSynthesis, with optional ElevenLabs neural TTS

## Local development

1. Use Node.js compatible with the lockfile and npm.
2. Copy `.env.example` to `.env.local`.
3. Configure `GEMINI_API_KEY` and, if needed, `GEMINI_MODEL`. `ELEVENLABS_API_KEY` is optional; when absent, the frontend falls back to browser speech synthesis.
4. Run `npm ci` and then `npm run dev`.

The development command starts the Express backend on port 3001 and Vite on port 5175. Vite proxies `/api/*` requests to the local backend.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `GEMINI_API_KEY` | Yes for AI generation | Server-side Gemini authentication. Never use a `VITE_` prefix. |
| `GEMINI_MODEL` | Recommended | Server-side model name; defaults to `gemini-3.6-flash`. |
| `ELEVENLABS_API_KEY` | No | Optional server-side neural TTS. Browser speech synthesis is the fallback. |
| `PORT` | No | Local Express port; defaults to `3001`. |
| `CORS_ORIGIN` | No | Optional explicit CORS origin. Same-origin Netlify requests do not need it. |

Keep `.env.local` private and out of Git. Configure production variables in the independent PRIJ Netlify site, not in the original AJAX site.

## API architecture

The React app calls same-origin `/api/*` routes. In development Vite proxies these requests to Express; in production `netlify.toml` rewrites them to the Netlify Function adapter in `netlify/functions/api.mjs`. Gemini credentials and provider calls stay on the server.

Existing routes include:

- `POST /api/ajax` — compatible assistant request/response contract.
- `POST` and `GET /api/tts` — neural TTS; returns an explicit `speechSynthesis` fallback when unavailable.
- `GET /api/health` — backend status, Gemini key-presence status, and intelligence status. It does not probe Gemini connectivity.
- Existing memory, briefing, and intelligence routes are also served by the backend.

See [API_MAINTENANCE.md](./API_MAINTENANCE.md) before changing providers or deploying API changes.

## Commands

| Command | Purpose |
|---|---|
| `npm run dev` | Start local frontend and backend |
| `npm test -- --reporter=dot` | Run unit and mocked API tests |
| `npm run lint` | Run ESLint |
| `npm run build` | Type-check and create the production frontend build |
| `npm run preview` | Preview the built frontend |

## Netlify deployment

Connect the independent PRIJ GitHub repository to a new Netlify site and use:

- Build command: `npm run build`
- Publish directory: `dist`
- Functions directory: `netlify/functions`

Set `GEMINI_API_KEY` as a private Netlify environment variable and `GEMINI_MODEL=gemini-3.6-flash`. Add `ELEVENLABS_API_KEY` only if neural TTS is wanted. This project does not create, connect, or modify any Netlify site automatically.

## Project structure

- `src/` — React UI, speech state, API client, and frontend tests
- `server.mjs` — Express API and server-side Gemini integration
- `services/` — intelligence, memory, and optional neural TTS services
- `netlify/functions/` — serverless Express adapter
- `server.test.mjs` — mocked API and provider tests
- `netlify.toml` — Netlify build, functions, and API rewrite configuration
