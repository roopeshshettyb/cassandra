import type { Chat, Id, Message, Note, Storage, Summary } from '../types/storage';

// Every Storage callback in this process's memory, for trying the package and for tests. A restart loses it all, and
// each server sees only its own data. A chat belongs to the ctx that created it, compared as JSON, so a ctx must be
// plain data.
export function memoryStorage<Ctx = unknown>(): Storage<Ctx> {
	let nextId = 1;
	const chats = new Map<Id, Chat & { owner: string }>();
	const order: Id[] = [];
	const messages = new Map<Id, Message[]>();
	const summaries = new Map<Id, Summary>();
	const notes = new Map<Id, Note[]>();
	const cache = new Map<string, { value: string; expiresAt: number | null }>();
	const owner = (ctx: Ctx) => JSON.stringify(ctx ?? null);
	const copy = <T>(value: T): T => structuredClone(value);
	const publicChat = ({ owner: _, ...chat }: Chat & { owner: string }): Chat => ({ ...chat });

	return {
		saveChat(ctx) {
			const id = nextId++;
			chats.set(id, { id, title: null, language: null, owner: owner(ctx) });
			order.push(id);
			return id;
		},
		readChat(chatId, ctx) {
			const chat = chats.get(chatId);
			return chat && chat.owner === owner(ctx) ? publicChat(chat) : null;
		},
		readChats(ctx, limit) {
			const mine = owner(ctx);
			return [...order]
				.reverse()
				.map((id) => chats.get(id)!)
				.filter((chat) => chat.owner === mine)
				.slice(0, limit)
				.map(publicChat);
		},
		updateChat(chatId, changes) {
			const chat = chats.get(chatId);
			if (chat) Object.assign(chat, changes);
		},
		saveMessage(chatId, message) {
			const id = nextId++;
			messages.set(chatId, [...(messages.get(chatId) ?? []), { id, ...copy(message) }]);
			return id;
		},
		updateMessage(messageId, changes) {
			for (const list of messages.values()) {
				const message = list.find((m) => m.id === messageId);
				if (message) message.toolCalls = copy(changes.toolCalls);
			}
		},
		readMessages(chatId, query) {
			const all = messages.get(chatId) ?? [];
			if ('limit' in query) return copy(query.limit > 0 ? all.slice(-query.limit) : []);
			if (query.afterId === null) return copy(all);
			return copy(all.slice(all.findIndex((m) => m.id === query.afterId) + 1));
		},
		saveSummary(chatId, summary) {
			summaries.set(chatId, { ...summary });
		},
		readSummary(chatId) {
			const summary = summaries.get(chatId);
			return summary ? { ...summary } : null;
		},
		saveNote(chatId, note) {
			notes.set(chatId, [...(notes.get(chatId) ?? []), { ...note }]);
		},
		readNotes(chatId, limit) {
			return copy((notes.get(chatId) ?? []).slice(-limit));
		},
		saveCache(key, value, ttlSeconds) {
			cache.set(key, { value, expiresAt: ttlSeconds === null ? null : Date.now() + ttlSeconds * 1000 });
		},
		readCache(key) {
			const entry = cache.get(key);
			if (!entry) return null;
			if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
				cache.delete(key);
				return null;
			}
			return entry.value;
		},
		deleteCache(key) {
			cache.delete(key);
		},
	};
}
