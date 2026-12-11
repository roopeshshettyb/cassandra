import WebSocket from 'ws';
import { OPENAI_REALTIME_DEFAULTS } from '../../constants/providers';
import { asError, guard, toolOutput, withDefaults } from '../../shared';
import type { ToolCall } from '../../types/llm';
import type { RealtimeProvider, SpeechToSpeechSession, SpeechTokens, SpeechTurn, SpeechUsage } from '../../types/speech';

/** USD per million tokens. Cached input, text or audio, bills at cachedInput instead of its own rate. */
export interface RealtimePrices {
	textInput: number;
	textOutput: number;
	audioInput: number;
	audioOutput: number;
	cachedInput: number;
}

export interface OpenaiRealtimeConfig {
	apiKey: string;
	url?: string;
	model?: string;
	/** For the caller's transcript: the model hears the audio itself. */
	transcribeModel?: string;
	voice?: string;
	/** How long OpenAI may take to accept the session settings before the call ends with onError. */
	setupTimeoutMs?: number;
	/** Leave out to report usage without a cost. */
	prices?: RealtimePrices;
}

/** response.usage as OpenAI sends it. */
interface RawUsage {
	input_tokens?: number;
	output_tokens?: number;
	input_token_details?: { text_tokens?: number; audio_tokens?: number; cached_tokens_details?: { text_tokens?: number; audio_tokens?: number } };
	output_token_details?: { text_tokens?: number; audio_tokens?: number };
}

export function realtimeUsage(raw: RawUsage, prices?: RealtimePrices): SpeechUsage {
	const tokens: SpeechTokens = {
		textIn: raw.input_token_details?.text_tokens ?? 0,
		audioIn: raw.input_token_details?.audio_tokens ?? 0,
		cachedTextIn: raw.input_token_details?.cached_tokens_details?.text_tokens ?? 0,
		cachedAudioIn: raw.input_token_details?.cached_tokens_details?.audio_tokens ?? 0,
		textOut: raw.output_token_details?.text_tokens ?? 0,
		audioOut: raw.output_token_details?.audio_tokens ?? 0,
	};
	const costUsd = prices
		? ((tokens.textIn - tokens.cachedTextIn) * prices.textInput +
				(tokens.audioIn - tokens.cachedAudioIn) * prices.audioInput +
				(tokens.cachedTextIn + tokens.cachedAudioIn) * prices.cachedInput +
				tokens.textOut * prices.textOutput +
				tokens.audioOut * prices.audioOutput) /
			1e6
		: undefined;
	return { provider: 'openai', kind: 'speech-to-speech', units: (raw.input_tokens ?? 0) + (raw.output_tokens ?? 0), unit: 'token', tokens, costUsd };
}

/** OpenAI transcription takes ISO-639-1; a region or a detection word ('auto', 'multi') is left to detection. */
export const isoLanguage = (value?: string | null) => (typeof value === 'string' && /^[a-z]{2}(-|$)/.test(value) ? value.slice(0, 2) : undefined);

/**
 * OpenAI Realtime, speech in and speech out over one socket, with tools.
 * Turns are committed by server VAD but answered only when nothing is playing:
 * a caller heard while the agent speaks is dropped, not answered over the top.
 */
export function openaiRealtime(config: OpenaiRealtimeConfig): RealtimeProvider {
	if (!config.apiKey) throw new Error('OpenAI Realtime needs an apiKey');
	const c = withDefaults(OPENAI_REALTIME_DEFAULTS, config);
	return {
		open(options): SpeechToSpeechSession {
			const h = guard(options);
			const ws = new WebSocket(`${c.url}?model=${encodeURIComponent(c.model)}`, { headers: { Authorization: `Bearer ${c.apiKey}` } });
			let configured = false;
			let ended = false;
			let failed = false;
			let responding = false;
			let pending: unknown[] = [];
			let toolRuns: Promise<void>[] = [];
			let latest: { instructions: string; language?: string | null } | undefined;
			let userTranscript: string | undefined;
			let assistantText: string | undefined;
			let toolCalls: ToolCall[] = [];

			const raw = (event: unknown) => {
				if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
			};
			// Everything waits for the session to be configured, or it would run on OpenAI's defaults.
			const send = (event: unknown) => {
				if (ended) return;
				if (configured) raw(event);
				else pending.push(event);
			};
			const stop = () => {
				ended = true;
				pending = [];
				clearTimeout(setupTimer);
				try {
					ws.close();
				} catch {
					// already closed
				}
			};
			const fail = (error: Error) => {
				if (ended) return;
				failed = true;
				h.onError?.(error);
				stop();
			};
			const setupTimer = setTimeout(() => fail(new Error(`OpenAI Realtime did not accept the session within ${c.setupTimeoutMs}ms`)), c.setupTimeoutMs);

			const transcription = (language?: string | null) => {
				const code = isoLanguage(language);
				return { model: c.transcribeModel, ...(code ? { language: code } : {}) };
			};

			const runTool = async (event: any) => {
				const name: string | undefined = event.name;
				const callId: string | undefined = event.call_id;
				if (!name || !callId) return h.onWarning?.(new Error('Realtime function call without name or call_id'));
				let args: Record<string, unknown> = {};
				try {
					args = event.arguments ? JSON.parse(event.arguments) : {};
				} catch {
					// the model sent broken JSON; the tool runs with no arguments and says what it misses
				}
				let output: unknown;
				try {
					output = await options.executeTool(name, args);
				} catch (err) {
					output = { error: asError(err).message };
				}
				const error = typeof output === 'object' && output !== null && 'error' in output ? String(output.error) : undefined;
				toolCalls.push({ toolName: name, toolCallId: callId, input: args, output, error });
				raw({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: toolOutput(output) } });
			};

			const endTurn = () => {
				const turn: SpeechTurn = { userTranscript, assistantText, toolCalls };
				userTranscript = undefined;
				assistantText = undefined;
				toolCalls = [];
				h.onTurn?.(turn);
			};

			const handle = async (event: any) => {
				switch (event.type) {
					case 'session.updated':
						if (configured) break;
						configured = true;
						clearTimeout(setupTimer);
						pending.forEach(raw);
						pending = [];
						h.onReady?.();
						break;
					case 'response.created':
						responding = true;
						raw({ type: 'input_audio_buffer.clear' });
						break;
					case 'response.output_audio.delta':
						if (event.delta) h.onAudio(Buffer.from(event.delta, 'base64'));
						break;
					case 'response.output_audio.done':
						h.onAudioEnd?.();
						break;
					case 'response.output_text.delta':
					case 'response.output_audio_transcript.delta':
						assistantText = (assistantText ?? '') + (event.delta ?? '');
						if (event.delta) h.onAssistantText?.(event.delta);
						break;
					case 'response.output_text.done':
						assistantText = event.text ?? assistantText;
						break;
					case 'response.output_audio_transcript.done':
						assistantText = event.transcript ?? assistantText;
						break;
					case 'conversation.item.input_audio_transcription.delta':
						userTranscript = (userTranscript ?? '') + (event.delta ?? '');
						break;
					case 'conversation.item.input_audio_transcription.completed':
						userTranscript = event.transcript ?? userTranscript;
						if (userTranscript) h.onUserText?.(userTranscript);
						break;
					case 'response.function_call_arguments.done':
						// Started here, in arrival order; response.done waits for every one of them.
						toolRuns.push(runTool(event));
						break;
					case 'response.done': {
						if (event.response?.usage) h.onUsage?.(realtimeUsage(event.response.usage, c.prices));
						const runs = toolRuns;
						toolRuns = [];
						if (runs.length > 0) {
							// One answer for all of this response's tool calls, not one per call.
							await Promise.all(runs);
							raw({ type: 'response.create' });
						} else {
							raw({ type: 'input_audio_buffer.clear' });
							endTurn();
						}
						break;
					}
					case 'input_audio_buffer.committed':
						if (!responding) raw({ type: 'response.create' });
						else if (event.item_id) raw({ type: 'conversation.item.delete', item_id: event.item_id });
						break;
					case 'error': {
						const error = new Error(event?.error?.message ?? 'Realtime error');
						// Refused settings leave the call silent: end it rather than buffer audio forever.
						if (!configured) fail(error);
						else h.onWarning?.(error);
						break;
					}
				}
			};

			ws.on('open', async () => {
				try {
					const instructions = latest?.instructions ?? (await options.instructions());
					raw({
						type: 'session.update',
						session: {
							type: 'realtime',
							model: c.model,
							instructions,
							tools: options.tools.map((tool) => ({ type: 'function', ...tool })),
							tool_choice: 'auto',
							output_modalities: ['audio'],
							audio: {
								input: {
									format: { type: 'audio/pcm', rate: 24000 },
									transcription: transcription(latest ? latest.language : options.language),
									noise_reduction: null,
									// Turns commit on silence but never answer or interrupt by themselves: input_audio_buffer.committed decides.
									turn_detection: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 400, idle_timeout_ms: 20000, create_response: false, interrupt_response: false },
								},
								output: { format: { type: 'audio/pcm', rate: 24000 }, voice: c.voice, speed: 1 },
							},
						},
					});
				} catch (err) {
					fail(asError(err));
				}
			});
			ws.on('message', async (data: WebSocket.RawData) => {
				let event: any;
				try {
					event = JSON.parse(data.toString());
				} catch {
					return;
				}
				try {
					await handle(event);
				} catch (err) {
					h.onWarning?.(asError(err));
				}
				h.onEvent?.(event);
			});
			ws.on('error', (err) => fail(asError(err)));
			ws.on('close', () => {
				// Closed by OpenAI, not by close(): the caller would otherwise wait in silence.
				if (!ended && !failed) h.onError?.(new Error(configured ? 'OpenAI Realtime connection dropped' : 'OpenAI Realtime closed before the session was ready'));
				ended = true;
				pending = [];
				clearTimeout(setupTimer);
				h.onClose?.();
			});

			return {
				sendAudio(audio) {
					if (responding) return;
					send({ type: 'input_audio_buffer.append', audio: audio.toString('base64') });
				},
				sendText(text) {
					userTranscript = text;
					send({ type: 'conversation.item.create', item: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
					if (!responding) send({ type: 'response.create' });
				},
				playbackDone() {
					responding = false;
					send({ type: 'input_audio_buffer.clear' });
				},
				update(change) {
					// Before the socket opens, the opening session.update carries it; after, it waits with the rest.
					latest = change;
					send({ type: 'session.update', session: { type: 'realtime', instructions: change.instructions, audio: { input: { transcription: transcription(change.language) } } } });
				},
				close: stop,
			};
		},
	};
}
