# API maintenance

PRIJ keeps provider credentials and provider requests on the server. The frontend calls same-origin routes and should not be coupled to Gemini or ElevenLabs directly.

## Where settings and code live

- Model: `GEMINI_MODEL` in the server environment; default is `gemini-3.6-flash`.
- Gemini key: `GEMINI_API_KEY` in `.env.local` for local work and in Netlify environment variables for production.
- Optional neural TTS key: `ELEVENLABS_API_KEY`, also server-only. Browser `speechSynthesis` is the fallback.
- API routes, payload, response contract, Gemini request, timeout, and bounded retry policy: `server.mjs`.
- Optional neural audio provider: `services/tts.mjs`.
- Frontend route calls: `src/services/api.ts` and `src/hooks/useVoiceState.ts`.
- Local API proxy: `vite.config.ts`.
- Production adapter and routes: `netlify/functions/api.mjs` and `netlify.toml`.
- Mocked provider/API regression tests: `server.test.mjs`.

## Updating the model or provider

To update Gemini models, change the server-side `GEMINI_MODEL` setting and run the mocked API tests, lint, and build. Verify the selected model and `generateContent` compatibility against current Google documentation before deploying. Do not silently fall back to another model.

To use a different AI provider, isolate its request and error translation on the backend, then preserve the existing `/api/ajax` request and response contract. Update the server tests for success, missing configuration, permanent failures, transient retry limits, timeout behavior, and sanitized responses. Frontend components should continue calling `/api/ajax`.

To add another provider, add a server-side implementation and select it through a documented environment setting only when there is a concrete product requirement. Keep secrets out of client-prefixed build variables, URLs, logs, test fixtures, and error responses.

## Updating TTS

`services/tts.mjs` contains the optional neural audio integration and voice configuration. Keep `/api/tts` response semantics stable: audio responses must have an audio content type; failures should return JSON with the `speechSynthesis` fallback indicator. Update the mocked valid-audio, missing-key, provider-error, and empty-text tests. Do not interpret a JSON fallback response as audio.

## Local validation

1. Configure `.env.local` without committing it.
2. Run `npm run dev`.
3. Check `GET /api/health` and test the compatible `/api/ajax` contract.
4. Use mocked tests for provider errors and retries; a live AI request is optional and consumes provider quota.
5. Run `npm test -- --reporter=dot`, `npm run lint`, and `npm run build`.

## Safe deployment

Deploy only from the independent PRIJ repository and Netlify site. Set private production environment variables in Netlify, deploy a verified commit, then check `/api/health` and make a deliberate minimal `/api/ajax` test. Health confirms backend status and key presence only; it does not verify provider connectivity. Never change or reuse the original AJAX site's credentials or deployment.
