import type { ToolCall } from './llm';
import type { Chat, Id, Message } from './storage';

// Today's payloads on /chat, /voice, /reservation and /reservation-voice. Where namespaces differ, the union of
// their fields, since a client ignores fields it does not read. Audio is base64 of 24 kHz mono 16-bit PCM.

export interface ClientEvents {
	auth: { token: string } & Record<string, unknown>;
	get_chat_history: undefined;
	new_chat: undefined;
	open_chat: { chatId: Id };
	message: { content: string };
	voice_start: undefined;
	voice_client_chunk: { audio: string };
	voice_send_text: { text: string };
	voice_interrupt: undefined;
	voice_playback_done: undefined;
	voice_stop: undefined;
}

export interface ServerEvents {
	auth_required: { message: string };
	ready: { chatId: Id | null; messages: Message[]; languageCode: string | null };
	session: { chatId: Id; sessionToken: string };
	chat_history: { chats: Chat[]; currentChatId: Id | null };
	stream_chunk: { content: string };
	stream_end: { content: string; toolCalls: ToolCall[]; languageCode: string | null };
	voice_ready: undefined;
	voice_user_chunk: { delta: string; isFinal: boolean };
	voice_user_message: { text: string };
	voice_text_chunk: { delta: string };
	voice_text_end: { text: string; toolCalls: ToolCall[] };
	voice_audio_chunk: { delta: string };
	voice_audio_end: undefined;
	voice_turn_end: undefined;
	voice_interrupted: undefined;
	voice_call_ended: undefined;
	voice_closed: undefined;
	error: { message: string; code?: string };
}
