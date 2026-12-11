import WebSocket from 'ws';
import { DEEPGRAM_AGENT_DEFAULTS } from '../../constants/providers';
import { asError, guard, priced, toolOutput, withDefaults } from '../../shared';
import type { ToolCall } from '../../types/llm';
import type { RealtimeProvider, SpeechToSpeechSession, SpeechTurn } from '../../types/speech';

export interface DeepgramAgentConfig {
	apiKey: string;
	url?: string;
	listenModel?: string;
	/** Who thinks: 'open_ai' with thinkOpenaiApiKey sends the step to our own OpenAI account. */
	thinkProvider?: string;
	thinkModel?: string;
	thinkOpenaiApiKey?: string;
	speakModel?: string;
	/** How long Deepgram may take to apply the settings before the call ends with onError. */
	setupTimeoutMs?: number;
	/** Deepgram bills the agent by connection time. Leave out to report usage without a cost. */
	pricePerMinute?: number;
}

/**
 * Deepgram Voice Agent: Deepgram listens and speaks, the think step calls our tools.
 * Usage is the connection's length, reported once on close.
 */
export function deepgramAgent(config: DeepgramAgentConfig): RealtimeProvider {
	if (!config.apiKey) throw new Error('Deepgram Voice Agent needs an apiKey');
	const c = withDefaults(DEEPGRAM_AGENT_DEFAULTS, config);
	return {
		open(options): SpeechToSpeechSession {
			const h = guard(options);
			const ws = new WebSocket(c.url, { headers: { Authorization: `Token ${c.apiKey}` } });
			let configured = false;
			let ended = false;
			let failed = false;
			let openedAt: number | undefined;
			let pending: (Buffer | string)[] = [];
			let think: any = null;
			let latestPrompt: string | undefined;
			let userTranscript: string | undefined;
			let assistantText: string | undefined;
			let toolCalls: ToolCall[] = [];

			const send = (data: Buffer | string) => {
				if (ws.readyState === WebSocket.OPEN) ws.send(data);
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
			const setupTimer = setTimeout(() => fail(new Error(`Deepgram Voice Agent did not apply the settings within ${c.setupTimeoutMs}ms`)), c.setupTimeoutMs);

			const runTool = async (fn: any) => {
				let args: Record<string, unknown> = {};
				try {
					args = fn.arguments ? JSON.parse(fn.arguments) : {};
				} catch {
					h.onWarning?.(new Error(`Deepgram sent unreadable arguments for ${fn.name}`));
				}
				let output: unknown;
				try {
					output = await options.executeTool(fn.name, args);
				} catch (err) {
					output = { error: asError(err).message };
				}
				const error = typeof output === 'object' && output !== null && 'error' in output ? String(output.error) : undefined;
				toolCalls.push({ toolName: fn.name, toolCallId: fn.id, input: args, output, error });
				send(JSON.stringify({ type: 'FunctionCallResponse', id: fn.id, name: fn.name, content: toolOutput(output) }));
			};

			const handle = async (event: any) => {
				switch (event.type) {
					case 'SettingsApplied':
						if (configured) break;
						configured = true;
						clearTimeout(setupTimer);
						for (const audio of pending) send(audio);
						pending = [];
						h.onReady?.();
						break;
					case 'ConversationText':
						if (event.role === 'user') {
							userTranscript = event.content;
							if (event.content) h.onUserText?.(event.content);
						} else if (event.role === 'assistant') {
							assistantText = assistantText ? `${assistantText} ${event.content}` : event.content;
							if (event.content) h.onAssistantText?.(event.content);
						}
						break;
					case 'UserStartedSpeaking':
						h.onInterrupt?.();
						break;
					case 'AgentAudioDone': {
						h.onAudioEnd?.();
						const turn: SpeechTurn = { userTranscript, assistantText, toolCalls };
						userTranscript = undefined;
						assistantText = undefined;
						toolCalls = [];
						h.onTurn?.(turn);
						break;
					}
					case 'FunctionCallRequest':
						for (const fn of event.functions ?? []) await runTool(fn);
						break;
					case 'Error':
					case 'error': {
						const error = new Error(event.description ?? event.message ?? 'Deepgram Voice Agent error');
						// Refused settings leave the call silent: end it rather than buffer audio forever.
						if (!configured) fail(error);
						else h.onWarning?.(error);
						break;
					}
				}
			};

			ws.on('open', async () => {
				openedAt = Date.now();
				try {
					think = {
						provider: { type: c.thinkProvider, model: c.thinkModel },
						prompt: latestPrompt ?? (await options.instructions()),
						functions: options.tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
						...(c.thinkOpenaiApiKey && c.thinkProvider === 'open_ai'
							? { endpoint: { url: 'https://api.openai.com/v1/chat/completions', headers: { authorization: `Bearer ${c.thinkOpenaiApiKey}` } } }
							: {}),
					};
					send(JSON.stringify({
						type: 'Settings',
						audio: {
							input: { encoding: 'linear16', sample_rate: 24000 },
							output: { encoding: 'linear16', sample_rate: 24000, container: 'none' },
						},
						agent: {
							listen: { provider: { type: 'deepgram', model: c.listenModel } },
							think,
							speak: { provider: { type: 'deepgram', model: c.speakModel } },
						},
					}));
				} catch (err) {
					fail(asError(err));
				}
			});
			ws.on('message', async (data: WebSocket.RawData, isBinary: boolean) => {
				if (isBinary) return h.onAudio(data as Buffer);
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
				// Closed by Deepgram, not by close(): the caller would otherwise wait in silence.
				if (!ended && !failed) h.onError?.(new Error(configured ? 'Deepgram Voice Agent connection dropped' : 'Deepgram Voice Agent closed before the session was ready'));
				ended = true;
				pending = [];
				clearTimeout(setupTimer);
				if (openedAt !== undefined) {
					const seconds = (Date.now() - openedAt) / 1000;
					h.onUsage?.({ provider: 'deepgram', kind: 'speech-to-speech', units: seconds, unit: 'second', costUsd: priced(seconds / 60, c.pricePerMinute) });
				}
				h.onClose?.();
			});

			return {
				sendAudio(audio) {
					if (ended) return;
					if (configured) send(audio);
					else pending.push(audio);
				},
				sendText(text) {
					if (ended) return;
					userTranscript = text;
					const message = JSON.stringify({ type: 'InjectUserMessage', content: text });
					if (configured) send(message);
					else pending.push(message);
				},
				// Deepgram tracks its own playback.
				playbackDone() {},
				// Deepgram's listen step picks its own language; only the prompt changes.
				update({ instructions }) {
					latestPrompt = instructions;
					if (!think) return;
					think = { ...think, prompt: instructions };
					send(JSON.stringify({ type: 'UpdateThink', think }));
				},
				close: stop,
			};
		},
	};
}
