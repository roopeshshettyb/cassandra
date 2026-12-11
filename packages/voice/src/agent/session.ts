import { admitMessage, checkMessage } from '../limits';
import type { ConnectInput, Session } from '../types/config';
import type { ClientEvents, ServerEvents } from '../types/events';
import type { Id } from '../types/storage';
import { openCall, type Call, type Line, type Voice } from '../voice';
import type { Runtime } from './create-agent';
import { AgentError } from './errors';
import { runTurn } from './turn';

// Today's /chat and /reservation counts.
const READY_MESSAGES = 50;
const CHAT_HISTORY_LIMIT = 30;

type TextEvent = 'message' | 'new_chat' | 'open_chat' | 'get_chat_history';
// Only agents with chatHistory answer these, so an anonymous client cannot list or open chats.
const CHAT_HISTORY_EVENTS: ReadonlySet<string> = new Set(['new_chat', 'open_chat', 'get_chat_history']);
// From ClientEvents, so a voice event added there without a handler fails the build.
type VoiceEvent = Extract<keyof ClientEvents, `voice_${string}`>;

// One client connection. Text events are handled one at a time in arrival order, up to the moment a message enters its
// chat's lane, so a later message never overtakes an earlier one. Voice events are handled the moment they arrive, never
// queued behind those storage calls, so audio and barge-in keep up with the caller and keep their order.
export function connect<Ctx>(rt: Runtime<Ctx>, input: ConnectInput<Ctx>): Session {
	const { limits } = rt;
	const perIp = limits.maxMessagesPerIp > 0 || (rt.voice !== null && (limits.maxTurnsPerIp > 0 || limits.maxConcurrentSessionsPerIp > 0));
	if (perIp && !input.ip) throw new Error('numa-ai: connect needs ip while a per-IP limit is on');
	const { ctx } = input;
	let chatId: Id | null = null;
	// The first message's saveChat, shared by any message sent before it lands, so two quick messages create one chat.
	let creating: Promise<Id> | null = null;
	let sent = 0;
	let closed = false;

	const send = <E extends keyof ServerEvents>(event: E, data: ServerEvents[E]) => {
		if (closed) return;
		// A throwing send is the app's bug, and must not stop the reply from being saved.
		try {
			input.send(event, data);
		} catch {}
	};
	// A handler's own calls are storage calls, so anything but an AgentError is a storage failure.
	const fail = (error: unknown) => {
		if (error instanceof AgentError) return send('error', { message: error.message, code: error.code });
		rt.report.error(error, 'storage', chatId, ctx);
		send('error', { message: rt.messages.messageFailed, code: 'messageFailed' });
	};
	const notFound = () => new AgentError('chatNotFound', rt.messages.chatNotFound);

	const sendReady = async () => {
		if (chatId === null) return send('ready', { chatId: null, messages: [], languageCode: null });
		const [messages, chat] = await Promise.all([rt.storage.readMessages(chatId, { limit: READY_MESSAGES }, ctx), rt.storage.readChat(chatId, ctx)]);
		send('ready', { chatId, messages, languageCode: chat?.language ?? null });
	};
	const sendChatHistory = async () => {
		send('chat_history', { chats: await rt.storage.readChats(ctx, CHAT_HISTORY_LIMIT), currentChatId: chatId });
	};
	const currentOrNewChat = (): Promise<Id> => {
		if (chatId !== null) return Promise.resolve(chatId);
		creating ??= Promise.resolve(rt.storage.saveChat(ctx)).then(
			(id) => {
				chatId = id;
				send('session', { chatId: id });
				if (rt.chatHistory) sendChatHistory().catch(fail);
				return id;
			},
			(error) => {
				// The next message tries again rather than failing forever on this rejection.
				creating = null;
				throw error;
			},
		);
		return creating;
	};

	const open = async () => {
		try {
			if (input.chatId !== undefined && input.chatId !== null) chatId = (await rt.storage.readChat(input.chatId, ctx))?.id ?? null;
			await sendReady();
			if (rt.chatHistory) await sendChatHistory();
		} catch (error) {
			rt.report.error(error, 'storage', chatId, ctx);
			send('error', { message: rt.messages.setupFailed, code: 'setupFailed' });
		}
		// Both voice clients wait for this before their first turn.
		if (rt.voice) send('voice_ready', { bargeIn: rt.voice.bargeIn });
	};

	const handlers: Record<TextEvent, (data: unknown) => Promise<void>> = {
		async message(data) {
			const message = await admitMessage(rt, { content: (data as ClientEvents['message'] | undefined)?.content, ip: input.ip, ctx, sent });
			sent += 1;
			const id = await currentOrNewChat();
			// Not awaited: the chain moves on once the turn is in its lane, and the lane orders the replies.
			runTurn(rt, { ctx, chatId: id, message, onText: (content) => send('stream_chunk', { content }), onTitle: () => void sendChatHistory().catch(fail) }).then(
				(done) => send('stream_end', { content: done.reply, toolCalls: done.toolCalls, languageCode: done.languageCode }),
				fail,
			);
		},
		async new_chat() {
			chatId = await rt.storage.saveChat(ctx);
			creating = null;
			await sendReady();
			await sendChatHistory();
		},
		async open_chat(data) {
			const asked = (data as ClientEvents['open_chat'] | undefined)?.chatId;
			if (!isId(asked)) throw notFound();
			const chat = await rt.storage.readChat(asked, ctx);
			if (!chat) throw notFound();
			chatId = chat.id;
			creating = null;
			await sendReady();
			await sendChatHistory();
		},
		async get_chat_history() {
			await sendReady();
			await sendChatHistory();
		},
	};

	const opened = open();
	let chain: Promise<void> = opened;

	let call: Call | null = null;
	const line: Line<Ctx> = {
		ctx,
		ip: input.ip,
		send,
		// After open(), so a voice turn never races the chat the client asked to resume.
		chat: () => opened.then(currentOrNewChat),
		openedChat: () => opened.then(() => chatId),
		chatId: () => chatId,
		titled: () => void sendChatHistory().catch(fail),
		fail,
	};
	const callFor = (voice: Voice<Ctx>) => (call ??= openCall(rt, voice, line));
	// Parsed here, at the trust boundary. Malformed audio is dropped without an error: it arrives dozens of times a second.
	const voiceHandlers: Record<VoiceEvent, (voice: Voice<Ctx>, data: unknown) => void> = {
		voice_start: (voice) => callFor(voice).start(),
		voice_client_chunk(_, data) {
			const audio = (data as Partial<ClientEvents['voice_client_chunk']> | undefined)?.audio;
			if (typeof audio === 'string' && audio !== '') call?.audio(Buffer.from(audio, 'base64'));
		},
		// Checked like a text message, then counted as a voice turn.
		voice_send_text(voice, data) {
			const checked = checkMessage(limits, (data as Partial<ClientEvents['voice_send_text']> | undefined)?.text, null);
			if (!checked.ok) return send('error', { code: checked.code, message: rt.messages[checked.code] });
			callFor(voice).text(checked.message);
		},
		voice_interrupt: () => call?.interrupt(),
		voice_playback_done: () => call?.played(),
		voice_stop: () => call?.stop(),
	};

	return {
		receive(event, data) {
			if (closed) return;
			if (Object.hasOwn(voiceHandlers, event)) {
				if (!rt.voice) return;
				try {
					voiceHandlers[event as VoiceEvent](rt.voice, data);
				} catch (error) {
					// A provider that throws as it opens.
					rt.report.error(error, rt.voice.kind === 'cascade' ? 'stt' : 'realtime', chatId, ctx);
					send('error', { code: 'voiceFailed', message: rt.messages.voiceFailed });
				}
				return;
			}
			// Own keys only, so '__proto__' from a client is an unknown event rather than a storage error.
			if (!Object.hasOwn(handlers, event)) return;
			if (CHAT_HISTORY_EVENTS.has(event) && !rt.chatHistory) return;
			chain = chain.then(() => handlers[event as TextEvent](data)).catch(fail);
		},
		close() {
			// A queued or running turn still finishes and saves; nothing more is sent. A call stops its timers and
			// providers, cuts a reply mid-speech, and gives back its place.
			closed = true;
			call?.close();
		},
	};
}

function isId(value: unknown): value is Id {
	return (typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && value !== '');
}
