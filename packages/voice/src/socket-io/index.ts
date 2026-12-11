import { DEFAULT_MESSAGES } from '../constants/agent';
import { reportError } from '../agent/report';
import type { Agent, Handshake, Session } from '../types/config';
import type { Awaitable } from '../types/llm';
import type { Id } from '../types/storage';

// The parts of socket.io this file uses, typed structurally so the package has no socket.io dependency.
interface SocketLike {
	handshake: Handshake;
	emit(event: string, data: unknown): unknown;
	onAny(listener: (event: string, data: unknown) => void): unknown;
	on(event: 'disconnect', listener: () => void): unknown;
	disconnect(close?: boolean): unknown;
}
interface ServerLike {
	of(namespace: string): { on(event: 'connection', listener: (socket: SocketLike) => void): unknown };
}

export interface AttachOptions<Ctx> {
	namespace: string;
	// The chat to open, from the handshake and the checked ctx. connect still checks it through readChat.
	// Default: none, so the first message creates a chat.
	chatId?(handshake: Handshake, ctx: Ctx): Awaitable<Id | null | undefined>;
	// The caller's IP for the per-IP limit. Default handshake.address. Behind a proxy, read the header your proxy sets.
	ip?(handshake: Handshake): string | undefined;
}

// Today's event names on one namespace, over agent.connect. auth runs once per connection; null refuses it with an error
// event and a disconnect.
export function attachSocketIo<Ctx>(io: ServerLike, agent: Agent<Ctx>, options: AttachOptions<Ctx>): void {
	const auth = agent.config.auth;
	if (!auth) throw new Error('numa-ai: attachSocketIo needs config.auth');
	io.of(options.namespace).on('connection', async (socket) => {
		// Nothing the client sends while auth runs is lost.
		const early: [string, unknown][] = [];
		let session: Session | null = null;
		let closed = false;
		socket.onAny((event, data) => (session ? session.receive(event, data) : early.push([event, data])));
		socket.on('disconnect', () => {
			closed = true;
			session?.close();
		});
		const refuse = () => {
			socket.emit('error', { code: 'unauthorized', message: agent.config.messages?.unauthorized ?? DEFAULT_MESSAGES.unauthorized });
			socket.disconnect(true);
		};
		try {
			const ctx = await auth(socket.handshake);
			if (!ctx) return refuse();
			const chatId = (await options.chatId?.(socket.handshake, ctx)) ?? null;
			if (closed) return;
			session = agent.connect({ ctx, chatId, ip: options.ip?.(socket.handshake) ?? socket.handshake.address, send: (event, data) => socket.emit(event, data) });
			for (const [event, data] of early) session.receive(event, data);
		} catch (error) {
			reportError(agent.config, error, 'auth', null, undefined as Ctx);
			refuse();
		}
	});
}
