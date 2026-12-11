import type { Awaitable, ToolCall } from './llm';

// Whatever id the storage uses. The agent passes it through unchanged, so clients keep today's numeric ids.
export type Id = string | number;

// Chats and messages reach clients exactly as storage returns them, so extra fields such as createdAt go through.
export interface Chat {
	id: Id;
	title: string | null;
	language: string | null;
}

export interface Message {
	id: Id;
	role: 'user' | 'assistant';
	content: string;
	toolCalls: ToolCall[] | null;
}

export type NewMessage = Omit<Message, 'id'>;

export interface Summary {
	summary: string;
	lastMessageId: Id;
}

export interface Note {
	subject: string;
	content: string;
	sourceMessageId: Id | null;
}

export interface Storage<Ctx = unknown> {
	saveChat(ctx: Ctx): Awaitable<Id>;
	// The client picks chatId, so this is the ownership check. Return null for a chat ctx may not see.
	readChat(chatId: Id, ctx: Ctx): Awaitable<Chat | null>;
	// Newest first. Called only by agents with chatHistory on.
	readChats(ctx: Ctx, limit: number): Awaitable<Chat[]>;
	updateChat(chatId: Id, changes: Partial<Pick<Chat, 'title' | 'language'>>, ctx: Ctx): Awaitable<void>;
	saveMessage(chatId: Id, message: NewMessage, ctx: Ctx): Awaitable<Id>;
	// Replaces the message's toolCalls with the full list.
	updateMessage(messageId: Id, changes: Pick<Message, 'toolCalls'>, ctx: Ctx): Awaitable<void>;
	// Oldest first, in insertion order with ties broken by id. { limit } keeps the newest that many.
	// { afterId } keeps every message after that one; afterId null means the whole chat.
	readMessages(chatId: Id, query: { limit: number } | { afterId: Id | null }, ctx: Ctx): Awaitable<Message[]>;
	saveSummary(chatId: Id, summary: Summary, ctx: Ctx): Awaitable<void>;
	// The latest summary saved for the chat.
	readSummary(chatId: Id, ctx: Ctx): Awaitable<Summary | null>;
	// The agent never calls this. Tools call it to write a note, and content '' clears a subject, so it must round-trip ''.
	saveNote(chatId: Id, note: Note, ctx: Ctx): Awaitable<void>;
	// The newest `limit` notes, oldest first, every revision. The agent keeps the newest content per subject itself.
	readNotes(chatId: Id, limit: number, ctx: Ctx): Awaitable<Note[]>;
	saveCache(key: string, value: string, ttlSeconds: number | null): Awaitable<void>;
	readCache(key: string): Awaitable<string | null>;
	deleteCache(key: string): Awaitable<void>;
}
