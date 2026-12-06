import WebSocket from 'ws';
import type { ToolCall } from '../../types/llm';
import type { SpeechToSpeechOptions, SpeechTurn } from '../../types/speech';

/** OpenAI Realtime's response.usage, summed over every response in a turn. */
export interface RealtimeUsage {
	input_tokens?: number;
	output_tokens?: number;
	input_token_details?: { text_tokens?: number; audio_tokens?: number; cached_tokens?: number; cached_tokens_details?: { text_tokens?: number; audio_tokens?: number } };
	output_token_details?: { text_tokens?: number; audio_tokens?: number };
}

export interface OpenaiRealtimeConfig {
	apiKey: string;
	url: string;
	model: string;
	transcribeModel: string;
}

export interface OpenaiRealtimeSession {
	/** A client event; audio is dropped while the agent speaks, and everything waits for the session to be configured. */
	send(event: any): void;
	/** The caller's words when they typed instead of speaking. */
	setUserTranscript(text: string): void;
	/** The caller's player finished the agent's audio: listen again from a clean buffer. */
	playbackDone(): void;
	/** New instructions, and the transcription language with them. */
	update(change: { instructions: string; language?: string | null }): void;
	consumeTurn(): SpeechTurn<RealtimeUsage>;
	close(): void;
}

const add = (a?: number, b?: number) => (a ?? 0) + (b ?? 0);

function sumUsage(prev: RealtimeUsage | undefined, next: RealtimeUsage): RealtimeUsage {
	return {
		input_tokens: add(prev?.input_tokens, next.input_tokens),
		output_tokens: add(prev?.output_tokens, next.output_tokens),
		input_token_details: {
			text_tokens: add(prev?.input_token_details?.text_tokens, next.input_token_details?.text_tokens),
			audio_tokens: add(prev?.input_token_details?.audio_tokens, next.input_token_details?.audio_tokens),
			cached_tokens_details: {
				text_tokens: add(prev?.input_token_details?.cached_tokens_details?.text_tokens, next.input_token_details?.cached_tokens_details?.text_tokens),
				audio_tokens: add(prev?.input_token_details?.cached_tokens_details?.audio_tokens, next.input_token_details?.cached_tokens_details?.audio_tokens),
			},
		},
		output_token_details: {
			text_tokens: add(prev?.output_token_details?.text_tokens, next.output_token_details?.text_tokens),
			audio_tokens: add(prev?.output_token_details?.audio_tokens, next.output_token_details?.audio_tokens),
		},
	};
}

const asError = (err: any) => (err instanceof Error ? err : new Error(err?.message ?? String(err)));

/**
 * OpenAI Realtime, speech in and speech out over one socket, with tools.
 * Turns are committed by server VAD but answered only when nothing is playing:
 * a caller heard while the agent speaks is dropped, not answered over the top.
 */
export function openaiRealtime(config: OpenaiRealtimeConfig) {
	if (!config.apiKey) throw new Error('OpenAI Realtime needs an apiKey');
	return {
		open(options: SpeechToSpeechOptions): OpenaiRealtimeSession {
			const ws = new WebSocket(`${config.url}?model=${encodeURIComponent(config.model)}`, { headers: { Authorization: `Bearer ${config.apiKey}` } });
			let open = false;
			let configured = false;
			let responding = false;
			let pendingToolResponse = false;
			let pending: unknown[] = [];
			let userTranscript: string | undefined;
			let assistantText: string | undefined;
			let toolCalls: ToolCall[] = [];
			let usage: RealtimeUsage | undefined;

			const raw = (event: unknown) => {
				try {
					ws.send(JSON.stringify(event));
				} catch {
					// the socket closed under us; close tells the caller
				}
			};

			const runTool = async (event: any) => {
				const name: string | undefined = event.name;
				const callId: string | undefined = event.call_id;
				if (!name || !callId) return options.onWarning?.(new Error('Realtime function call without name or call_id'));
				pendingToolResponse = true;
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
				raw({ type: 'conversation.item.create', item: { type: 'function_call_output', call_id: callId, output: typeof output === 'string' ? output : JSON.stringify(output) } });
				raw({ type: 'response.create' });
			};

			const handle = async (event: any) => {
				switch (event.type) {
					case 'session.updated':
						configured = true;
						pending.forEach(raw);
						pending = [];
						break;
					case 'response.created':
						responding = true;
						raw({ type: 'input_audio_buffer.clear' });
						break;
					case 'response.done':
						// A tool round and the final answer each end in response.done before the turn is consumed: sum them.
						if (event.response?.usage) usage = sumUsage(usage, event.response.usage);
						if (pendingToolResponse) {
							pendingToolResponse = false;
							event._skipVoiceTextEnd = true;
						} else {
							raw({ type: 'input_audio_buffer.clear' });
						}
						break;
					case 'input_audio_buffer.committed':
						if (!responding) raw({ type: 'response.create' });
						else if (event.item_id) raw({ type: 'conversation.item.delete', item_id: event.item_id });
						break;
					case 'response.output_text.delta':
					case 'response.output_audio_transcript.delta':
						assistantText = (assistantText ?? '') + (event.delta ?? '');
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
						break;
					case 'response.function_call_arguments.done':
						await runTool(event);
						break;
					case 'error':
						options.onWarning?.(new Error(event?.error?.message ?? 'Realtime error'));
						break;
				}
			};

			ws.on('open', async () => {
				open = true;
				try {
					raw({
						type: 'session.update',
						session: {
							type: 'realtime',
							model: config.model,
							instructions: await options.instructions(),
							tools: options.tools.map((tool) => ({ type: 'function', ...tool })),
							tool_choice: 'auto',
							output_modalities: ['audio'],
							audio: {
								input: {
									format: { type: 'audio/pcm', rate: 24000 },
									transcription: { model: config.transcribeModel, ...(options.language ? { language: options.language } : {}) },
									noise_reduction: null,
									// Turns commit on silence but never answer or interrupt by themselves: input_audio_buffer.committed decides.
									turn_detection: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 400, idle_timeout_ms: 20000, create_response: false, interrupt_response: false },
								},
								output: { format: { type: 'audio/pcm', rate: 24000 }, voice: 'marin', speed: 1 },
							},
						},
					});
				} catch (err) {
					options.onError?.(asError(err));
				}
				options.onEvent?.({ type: 'session.client_opened' });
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
					options.onWarning?.(asError(err));
				}
				options.onEvent?.(event);
			});
			ws.on('error', (err) => options.onError?.(err));
			ws.on('close', () => options.onClose?.());

			return {
				send(event) {
					if (responding && event?.type === 'input_audio_buffer.append') return;
					if (!open || !configured) pending.push(event);
					else raw(event);
				},
				setUserTranscript(text) {
					userTranscript = text;
				},
				playbackDone() {
					responding = false;
					raw({ type: 'input_audio_buffer.clear' });
				},
				update({ instructions, language }) {
					raw({
						type: 'session.update',
						session: { type: 'realtime', instructions, audio: { input: { transcription: { model: config.transcribeModel, ...(language ? { language } : {}) } } } },
					});
				},
				consumeTurn() {
					const turn = { userTranscript, assistantText, toolCalls, usage };
					userTranscript = undefined;
					assistantText = undefined;
					toolCalls = [];
					usage = undefined;
					return turn;
				},
				close() {
					try {
						ws.close();
					} catch {
						// already closed
					}
				},
			};
		},
	};
}
