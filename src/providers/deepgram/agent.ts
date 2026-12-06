import WebSocket from 'ws';
import type { ToolCall } from '../../types/llm';
import type { SpeechToSpeechOptions, SpeechTurn } from '../../types/speech';

export interface DeepgramAgentConfig {
	apiKey: string;
	url: string;
	listenModel: string;
	/** Who thinks: 'open_ai' with thinkOpenaiApiKey sends the step to our own OpenAI account. */
	thinkProvider: string;
	thinkModel: string;
	thinkOpenaiApiKey?: string;
	speakModel: string;
}

export interface DeepgramAgentSession {
	/** 24kHz linear16, held until Deepgram has applied the settings. */
	sendAudio(audio: Buffer): void;
	update(change: { instructions: string }): void;
	consumeTurn(): SpeechTurn;
	close(): void;
}

const asError = (err: any) => (err instanceof Error ? err : new Error(err?.message ?? String(err)));

/**
 * Deepgram Voice Agent: Deepgram listens and speaks, the think step calls our tools.
 * Agent audio arrives as onEvent({ type: 'audio_chunk', audio }). Deepgram bills by connection time.
 */
export function deepgramAgent(config: DeepgramAgentConfig) {
	if (!config.apiKey) throw new Error('Deepgram Voice Agent needs an apiKey');
	return {
		open(options: SpeechToSpeechOptions): DeepgramAgentSession {
			const ws = new WebSocket(config.url, { headers: { Authorization: `Token ${config.apiKey}` } });
			let open = false;
			let configured = false;
			let pending: Buffer[] = [];
			let think: any = null;
			let userTranscript: string | undefined;
			let assistantText: string | undefined;
			let toolCalls: ToolCall[] = [];

			const runTool = async (fn: any) => {
				let args: Record<string, unknown> = {};
				try {
					args = fn.arguments ? JSON.parse(fn.arguments) : {};
				} catch {
					options.onWarning?.(new Error(`Deepgram sent unreadable arguments for ${fn.name}`));
				}
				let output: unknown;
				try {
					output = await options.executeTool(fn.name, args);
				} catch (err) {
					output = { error: asError(err).message };
				}
				const error = typeof output === 'object' && output !== null && 'error' in output ? String(output.error) : undefined;
				toolCalls.push({ toolName: fn.name, toolCallId: fn.id, input: args, output, error });
				ws.send(JSON.stringify({ type: 'FunctionCallResponse', id: fn.id, name: fn.name, content: typeof output === 'string' ? output : JSON.stringify(output) }));
			};

			const handle = async (event: any) => {
				switch (event.type) {
					case 'SettingsApplied':
						configured = true;
						for (const audio of pending) ws.send(audio);
						pending = [];
						break;
					case 'ConversationText':
						if (event.role === 'user') userTranscript = event.content;
						else if (event.role === 'assistant') assistantText = event.content;
						break;
					case 'FunctionCallRequest':
						for (const fn of event.functions ?? []) await runTool(fn);
						break;
					case 'Error':
					case 'error':
						options.onWarning?.(new Error(event.description ?? event.message ?? 'Deepgram Voice Agent error'));
						break;
				}
			};

			ws.on('open', async () => {
				open = true;
				try {
					think = {
						provider: { type: config.thinkProvider, model: config.thinkModel },
						prompt: await options.instructions(),
						functions: options.tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
						...(config.thinkOpenaiApiKey && config.thinkProvider === 'open_ai'
							? { endpoint: { url: 'https://api.openai.com/v1/chat/completions', headers: { authorization: `Bearer ${config.thinkOpenaiApiKey}` } } }
							: {}),
					};
					ws.send(JSON.stringify({
						type: 'Settings',
						audio: {
							input: { encoding: 'linear16', sample_rate: 24000 },
							output: { encoding: 'linear16', sample_rate: 24000, container: 'none' },
						},
						agent: {
							listen: { provider: { type: 'deepgram', model: config.listenModel } },
							think,
							speak: { provider: { type: 'deepgram', model: config.speakModel } },
						},
					}));
				} catch (err) {
					options.onError?.(asError(err));
				}
				options.onEvent?.({ type: 'session.client_opened' });
			});
			ws.on('message', async (data: WebSocket.RawData, isBinary: boolean) => {
				if (isBinary) return options.onEvent?.({ type: 'audio_chunk', audio: data as Buffer });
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
				sendAudio(audio) {
					if (!open || !configured) pending.push(audio);
					else ws.send(audio);
				},
				update({ instructions }) {
					if (!think) return;
					think = { ...think, prompt: instructions };
					ws.send(JSON.stringify({ type: 'UpdateThink', think }));
				},
				consumeTurn() {
					const turn = { userTranscript, assistantText, toolCalls };
					userTranscript = undefined;
					assistantText = undefined;
					toolCalls = [];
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
