// A speech-to-speech call (OpenAI Realtime, Deepgram's agent) through the RealtimeProvider contract. The vendor hears,
// thinks and speaks; the core still owns the chat. Each vendor reply is one runTurn answered by the vendor instead of the
// LLM loop, so it saves, reports and runs afterTurn like a text turn, and its tools run through runTool with that turn's
// TurnContext.
//
// A reply's turn enters the chat's lane lazily, at its first tool call (the tool needs a TurnContext) or at onTurn, and
// holds the lane until onTurn or until the session goes. Timers: wordsTimer (a turn waiting for the caller's words),
// cleared when they arrive or the session goes; the call's clock belongs to callLimits. Handlers act only while their
// session is the current one, except onUsage, which Deepgram sends on close.
import type { Runtime } from '../agent/create-agent';
import { describeTool, runTool, type ToolOutcome } from '../agent/tool';
import { runTurn, systemOf, type Answer } from '../agent/turn';
import { callLimits, type CallLimit } from '../limits';
import { readMemory } from '../memory';
import type { PromptContext, Tool, ToolCall, TurnContext } from '../types/llm';
import type { SpeechToSpeechSession, SpeechTurn } from '../types/speech';
import type { Call, Line, RealtimeVoice } from '.';

// One vendor reply whose turn is in the chat's lane.
interface OpenTurn {
	// null when the turn could not start; its error has gone to the client.
	context: Promise<TurnContext | null>;
	runs: Promise<ToolOutcome | null>[];
	// Hands runTurn what the vendor said and every tool it ran, once they have all finished. Called once.
	finish(text: string): Promise<ToolCall[]>;
}

export function realtimeCall<Ctx>(rt: Runtime<Ctx>, voice: RealtimeVoice, line: Line<Ctx>): Call {
	const { ctx, send } = line;
	const limits = callLimits(rt, { ctx, ip: line.ip, end });
	let over = false;
	let session: SpeechToSpeechSession | null = null;
	let opening: Promise<SpeechToSpeechSession | null> | null = null;
	let isReady = false;
	// Counts sessions ended, so an opening that finishes after its session was ended is dropped.
	let ends = 0;
	let instructions = '';
	let language: string | null = null;
	// The caller's words not yet given to a turn, and a turn waiting for them.
	let words: string | null = null;
	let waiting: ((words: string) => void) | null = null;
	let wordsTimer: ReturnType<typeof setTimeout> | undefined;
	// The agent's words so far in this reply.
	let said = '';
	let turn: Promise<OpenTurn> | null = null;

	const ready = () => send('voice_ready', { bargeIn: null });

	async function openSession(): Promise<SpeechToSpeechSession | null> {
		const since = ends;
		try {
			const opened = await openingContext();
			const [tools, system] = await Promise.all([rt.tools(ctx), systemOf(rt, ctx, opened)]);
			if (over || since !== ends) return null;
			instructions = system.join('\n\n');
			language = opened.language;
			const byName = new Map(tools.map((t) => [t.name, t]));
			const mine =
				<A extends unknown[]>(handler: (...args: A) => void) =>
				(...args: A) => {
					if (s === session) handler(...args);
				};
			const s: SpeechToSpeechSession = voice.realtime.open({
				instructions: async () => instructions,
				tools: tools.map(describeTool),
				language,
				executeTool: (name, args) => executeTool(s, byName, name, args),
				onReady: mine(() => {
					isReady = true;
					ready();
				}),
				onAudio: mine((pcm) => send('voice_audio_chunk', { delta: pcm.toString('base64') })),
				onAudioEnd: mine(() => send('voice_audio_end', undefined)),
				onAssistantText: mine((delta) => {
					said += delta;
					send('voice_text_chunk', { delta });
				}),
				onUserText: mine((text) => {
					heardWords(text);
					send('voice_user_message', { text });
				}),
				// Deepgram's own barge-in: the client stops its player.
				onInterrupt: mine(() => send('voice_interrupted', undefined)),
				onTurn: mine(answered),
				onUsage: (usage) => rt.report.speech(usage, line.chatId(), ctx),
				onError: mine((error) => {
					rt.report.error(error, 'realtime', line.chatId(), ctx);
					send('error', { code: 'voiceFailed', message: rt.messages.voiceFailed });
				}),
				onWarning: (error) => rt.report.error(error, 'realtime', line.chatId(), ctx),
				onClose: mine(() => {
					endSession();
					send('voice_closed', undefined);
				}),
			});
			session = s;
			return s;
		} catch (error) {
			rt.report.error(error, 'realtime', line.chatId(), ctx);
			send('error', { code: 'voiceFailed', message: rt.messages.voiceFailed });
			if (since === ends) opening = null;
			return null;
		}
	}

	// What prompt reads for the vendor's instructions: the chat as it stands, without creating one.
	async function openingContext(): Promise<PromptContext> {
		const chatId = await line.openedChat();
		const memory = chatId === null ? null : await readMemory(rt, ctx, chatId);
		return { chatId, message: '', messageId: null, history: memory?.history ?? [], summary: memory?.summary ?? null, notes: memory?.notes ?? [], language: memory?.chat?.language ?? null };
	}

	// The vendor called a tool: run like the LLM loop runs it, with the reply's TurnContext. The model reads what the
	// loop's model would.
	async function executeTool(s: SpeechToSpeechSession, tools: Map<string, Tool<Ctx>>, name: string, args: Record<string, unknown>): Promise<unknown> {
		if (s !== session) throw new Error('The call has ended.');
		const open = await (turn ??= openTurn(words));
		const call = { toolCallId: `call_${open.runs.length}`, toolName: name, input: args };
		// A tool still waiting for its turn when the session goes is not run: nobody would hear its result.
		const run = open.context.then((t) => (t && s === session ? runTool(tools.get(name), call, ctx, t) : null));
		open.runs.push(run);
		const outcome = await run;
		if (!outcome) throw new Error(rt.messages.messageFailed);
		if (outcome.record.error) rt.report.error(new Error(`${name}: ${outcome.record.error}`), 'tool', line.chatId(), ctx);
		return outcome.modelText;
	}

	function heardWords(text: string): void {
		if (waiting) waiting(text);
		else words = text;
	}

	// The reply's turn, begun with the caller's words: now if known, else when they arrive, else with '' once
	// transcriptGraceMs has passed (OpenAI can call a tool before it has transcribed the caller).
	function openTurn(known: string | null): Promise<OpenTurn> {
		if (known !== null) return Promise.resolve(beginTurn(known));
		// Two replies before one transcript: the older one goes without words rather than wait forever.
		waiting?.('');
		return new Promise((resolve) => {
			const begin = (text: string) => {
				clearTimeout(wordsTimer);
				waiting = null;
				resolve(beginTurn(text));
			};
			waiting = begin;
			wordsTimer = setTimeout(() => begin(''), voice.transcriptGraceMs);
		});
	}

	function beginTurn(message: string): OpenTurn {
		words = null;
		let toContext!: (turn: TurnContext | null) => void;
		let toAnswer!: (answer: Promise<Answer>) => void;
		const context = new Promise<TurnContext | null>((resolve) => (toContext = resolve));
		const answer = new Promise<Answer>((resolve) => (toAnswer = resolve));
		const runs: OpenTurn['runs'] = [];
		line
			.chat()
			.then((chatId) =>
				runTurn(rt, {
					ctx,
					chatId,
					message,
					onTitle: line.titled,
					answer(t) {
						toContext(t);
						return answer;
					},
				}),
			)
			.then(
				(done) => follow(done.languageCode),
				(error) => {
					toContext(null);
					line.fail(error);
				},
			);
		return {
			context,
			runs,
			finish(text) {
				const toolCalls = Promise.all(runs).then((outcomes) => outcomes.flatMap((o) => (o ? [o.record] : [])));
				toAnswer(toolCalls.then((calls) => ({ text, toolCalls: calls })));
				return toolCalls;
			},
		};
	}

	// The vendor finished a reply.
	function answered(t: SpeechTurn): void {
		const text = t.assistantText ?? said;
		said = '';
		const known = t.userTranscript ?? words;
		// Words that came after this reply's turn began are this reply's, late.
		words = null;
		if (!turn && !text && known === null) return;
		const open = turn ?? openTurn(known);
		turn = null;
		open.then((o) => o.finish(text)).then((toolCalls) => send('voice_text_end', { text, toolCalls }));
		// The vendor answers before the core sees a turn, so the reply past the limit is heard and saved, then the call ends.
		void limits.takeTurn();
	}

	// The caller's language changed: the vendor's transcription follows it.
	function follow(code: string | null): void {
		if (code === language) return;
		language = code;
		session?.update({ instructions, language });
	}

	// The session is gone (voice_stop, the vendor, hang-up). A reply in progress is finished with what was said so far and
	// every tool that ran, so a tool's side effect is never left unsaved.
	function endSession(): void {
		const s = session;
		session = null;
		opening = null;
		isReady = false;
		ends += 1;
		s?.close();
		waiting?.('');
		const open = turn;
		const text = said;
		turn = null;
		words = null;
		said = '';
		open?.then((o) => o.finish(text));
	}

	function end(code: CallLimit): void {
		if (over) return;
		send('error', { code, message: rt.messages[code] });
		send('voice_call_ended', undefined);
		close();
	}

	function close(): void {
		if (over) return;
		over = true;
		endSession();
		limits.release();
	}

	return {
		// The concierge sends voice_start for every recording, and waits for voice_ready each time.
		start() {
			if (over) return;
			if (isReady) ready();
			opening ??= openSession();
		},
		audio(pcm) {
			if (over || !session || !limits.audio(pcm.length)) return;
			session.sendAudio(pcm);
		},
		text(message) {
			if (over) return;
			send('voice_turn_end', undefined);
			send('voice_user_message', { text: message });
			heardWords(message);
			(opening ??= openSession()).then((s) => s?.sendText(message));
		},
		// No barge-in of our own on speech to speech in v1: acknowledged only.
		interrupt() {
			if (!over) send('voice_interrupted', undefined);
		},
		played() {
			if (over) return;
			session?.playbackDone();
			ready();
		},
		stop() {
			if (over) return;
			endSession();
			send('voice_closed', undefined);
		},
		close,
	};
}
