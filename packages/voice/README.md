# Voice providers

Speech-to-text, text-to-speech and speech-to-speech adapters behind one set of types (`src/types/speech.ts`). Audio is mono 16-bit PCM throughout; the pipeline runs at 24kHz.

Each vendor has its own import path, so an app loads only the vendors it uses. `@deepgram/sdk` is an optional peer dependency: install it only if you import `numa-ai/deepgram`. Nothing reads `process.env`: every key and URL is passed in. Needs Node 20.3+.

| Import | Exports |
| --- | --- |
| `numa-ai` | `createAgent`, `tool`, `memoryStorage` and the types |
| `numa-ai/deepgram` | `deepgramStt`, `deepgramAgent` |
| `numa-ai/openai` | `openaiStt`, `openaiTts`, `openaiRealtime` |
| `numa-ai/sarvam` | `sarvamStt`, `sarvamTts` |
| `numa-ai/elevenlabs` | `elevenlabsTts` |
| `numa-ai/lightning` | `lightningTts` |
| `numa-ai/huggingface` | `huggingfaceTts` |

## Voice calls through the agent

Give `createAgent` a speech to text and a text to speech for a cascade, or one speech-to-speech provider. Leave all three out for a text-only agent. Voice then works on the same `connect()` session (or `attachSocketIo` namespace) and in the same chat as text.

```ts
const agent = createAgent({
	llm, prompt, tools, storage,
	stt: sarvamStt({ apiKey }), tts: sarvamTts({ apiKey }), // or realtime: openaiRealtime({ apiKey })
	greeting: 'Hello, how can I help with your booking?', // cascade only: spoken once on an empty chat, never saved
	fillers: {}, // cascade only: phrases played while the model thinks; omitted, the reservation line's are used
	limits: { maxTurnsPerSession: 30, maxAudioSeconds: 600, maxSessionSeconds: 900 },
	onUsage: (usage) => {}, // llm, stt, tts and realtime spend
	onTurnEnd: (turn) => {}, // cascade latency: final transcript, first token, first audio
});
```

Client events: `voice_start`, `voice_client_chunk { audio }` (base64 PCM), `voice_send_text { text }`, `voice_interrupt`, `voice_playback_done`, `voice_stop`. The server answers with `voice_ready { bargeIn }`, `voice_user_chunk`, `voice_turn_end`, `voice_user_message`, `voice_text_chunk`, `voice_audio_chunk`, `voice_audio_end`, `voice_text_end { text, toolCalls }`, `voice_interrupted`, `voice_call_ended` and `voice_closed`.

- Every voice turn is a normal turn: it saves both messages, runs the tools with a `TurnContext`, and runs `afterTurn`, the title and the summary.
- In a cascade, turn-taking follows the reservation line. Change it with `turn` (waits and word lists) and `bargeIn` (rms, frames and pre-roll that the client applies). When the caller talks over the agent, the reply is saved as far as it streamed.
- With `realtime`, `prompt` runs once per call as the vendor's instructions, with `turn.message` set to `''`.
- A voice limit ends the call: the client gets `error { code }` and then `voice_call_ended`. Text still works afterwards.

## Speech to text

```ts
const stt = sarvamStt({ apiKey }); // every other setting defaults to the backend's tuned value (src/constants/providers.ts)
const session = stt.open(
	{ onTranscript: (text, isFinal) => {}, onEndOfSpeech: () => {}, onError: console.warn, onUsage: (usage) => {} },
	{ keyterms: ['Taj Cidade De Goa'] },
);
session.write(pcm); // as audio arrives
session.end();
session.close(); // reports onUsage once, in seconds heard
```

The final transcript can arrive after `onEndOfSpeech` (Sarvam: about 120ms later). Wait for it, as the backend does for up to 1500ms, before treating the turn as empty.

A session that cannot hear the caller (refused, never set up, dropped, or out of reconnects) calls `onError` and takes no more audio. A callback that throws goes to `onWarning`: it never crashes the process.

## Text to speech

```ts
const tts = openaiTts({ apiKey, pricePerMillionCharacters });
const session = tts.open({ onUsage: (usage) => {} }); // one per call: Sarvam keeps its connection open until close
const bargeIn = new AbortController();
await session.speak('Your room is ready.', { language: 'en', onAudio: (chunk) => socket.emit('audio', chunk), signal: bargeIn.signal });
session.close(); // stops anything still speaking; opens nothing more
```

Audio streams as it arrives, cut at whole samples. Aborting `signal` stops the utterance's audio and resolves `speak`; its characters are still reported. Prices are optional: without one, `onUsage` reports units and no `costUsd`.

## Speech to speech

`openaiRealtime` and `deepgramAgent` are both a `RealtimeProvider`: the same options, the same handlers and the same session, so the core drives either without knowing which.

```ts
const session = openaiRealtime({ apiKey }).open({ // or deepgramAgent({ apiKey, thinkOpenaiApiKey })
	instructions: async () => prompt, // built when the socket opens
	tools, // JSON Schema
	executeTool: async (name, args) => result, // a throw goes back to the model as { error }
	onReady, onAudio, onAudioEnd, onUserText, onAssistantText, onInterrupt,
	onTurn: ({ userTranscript, assistantText, toolCalls }) => {},
	onUsage, onError, onWarning, onClose,
});
session.sendAudio(pcm); // held until the vendor has taken the settings
session.sendText('A room for two nights'); // the caller typed instead
session.playbackDone();
session.update({ instructions, language });
session.close();
```

Usage: OpenAI reports tokens per reply, split into text, audio and cached, priced with `prices` (per million tokens) when given. Deepgram reports the connection's seconds on close, priced with `pricePerMinute`. If the vendor refuses the settings or never takes them (`setupTimeoutMs`, 10s), the call ends with `onError` instead of hanging.

## Example: a call over Socket.IO

`examples/socket-io-server.mjs` runs a call on any pipeline (`gpt`, `deepgram`, `cascade`) with our voice gateway's events, and `CASCADE_STT=openai|deepgram|sarvam` picks the cascade's speech to text; `examples/call.mjs <pipeline>` speaks one recorded turn to it. Every model and voice in it is a default to change.

## Rules

- `providers/` imports only `types/`, `shared/`, `constants/` and its own folder; nothing else imports `providers/`; nothing imports `@nestjs`, `sequelize` or `backend/`. `test/boundaries.test.ts` enforces it.
- `npm test` runs offline. Vendor tests run when their keys are set:
  `node --env-file=../../backend/dev.env node_modules/jest/bin/jest.js test/providers`

## Publishing

`private: true` stays in `package.json` until the license and the public repo are decided; nothing can be published before then.

1. `npm run pack:check` lists exactly what would ship: `dist/`, `package.json`, `README.md`.
2. `npm publish` runs the tests and the build first (`prepublishOnly`), and asks for the npm 2FA code.
