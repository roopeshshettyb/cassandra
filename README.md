# Voice providers

Speech-to-text, text-to-speech and speech-to-speech adapters behind one set of types (`src/types/speech.ts`). Audio is mono 16-bit PCM throughout; the pipeline runs at 24kHz.

Each vendor has its own import path, so an app loads only the SDKs it uses:

| Import | Exports |
| --- | --- |
| `numa-ai` | the types |
| `numa-ai/deepgram` | `deepgramStt`, `deepgramAgent` |
| `numa-ai/openai` | `openaiStt`, `openaiTts`, `openaiRealtime` |
| `numa-ai/sarvam` | `sarvamStt`, `sarvamTts` |
| `numa-ai/elevenlabs` | `elevenlabsTts` |
| `numa-ai/lightning` | `lightningTts` |
| `numa-ai/huggingface` | `huggingfaceTts` |

## Speech to text

```ts
const stt = sarvamStt({ apiKey, url, model: 'saaras:v4', language: 'auto', mode: 'codemix', encoding: 'linear16', sampleRate: 24000, sarvamSampleRate: 16000, resampleCutoffHz: 7000, silenceDurationMs: 2000, reconnectMs: 1000, reconnectMaxMs: 8000, pricePerMinute });
const session = stt.open(
	{ onTranscript: (text, isFinal) => {}, onEndOfSpeech: () => {}, onError: console.warn, onUsage: (usage) => {} },
	{ keyterms: ['Taj Cidade De Goa'] },
);
session.write(pcm); // as audio arrives
session.end();
session.close(); // reports onUsage once, in seconds heard
```

## Text to speech

```ts
const tts = openaiTts({ apiKey, model: 'tts-1', voice: 'alloy', responseFormat: 'pcm', trimInitialBytes: 0, pricePerMillionCharacters });
const session = tts.open({ onUsage: (usage) => {} }); // one per call: Sarvam keeps its connection open until close
await session.speak('Your room is ready.', { language: 'en', onAudio: (chunk) => socket.emit('audio', chunk) });
session.close();
```

Chunks are cut at whole samples. Prices are optional: without one, `onUsage` reports units and no `costUsd`.

## Speech to speech

`openaiRealtime` and `deepgramAgent` take the instructions as a function (built when the socket opens), the tools as JSON Schema, and `executeTool`, whose result or thrown error goes back to the model. `consumeTurn()` returns what was said and which tools ran since the last call; OpenAI's also returns summed token usage. Deepgram bills by connection time, so its cost is the caller's to time.

## Example: a call over Socket.IO

`examples/socket-io-server.mjs` runs a call on any pipeline (`gpt`, `deepgram`, `cascade`) with our voice gateway's events, and `CASCADE_STT=openai|deepgram|sarvam` picks the cascade's speech to text; `examples/call.mjs <pipeline>` speaks one recorded turn to it. Every model and voice in it is a default to change.

## Rules

- `providers/` imports only `types/` and its own folder; nothing else imports `providers/`; nothing imports `@nestjs`, `sequelize` or `backend/`. `test/boundaries.test.ts` enforces it.
- `npm test` runs offline. Vendor tests run when their keys are set:
  `node --env-file=../../backend/.env node_modules/jest/bin/jest.js test/providers`

## Publishing

`private: true` stays in `package.json` until the license and the public repo are decided; nothing can be published before then.

1. `npm run pack:check` lists exactly what would ship: `dist/`, `package.json`, `README.md`.
2. `npm publish` runs the tests and the build first (`prepublishOnly`), and asks for the npm 2FA code.
