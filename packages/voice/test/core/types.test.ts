import { z } from 'zod';
import type { Agent, AgentConfig, LlmProvider, Storage, Tool } from '../../src';

interface Ctx {
	accountId: number;
	propertyName: string;
}

const llm: LlmProvider = {
	model: 'google/gemini-3.1-flash-lite',
	async *stream() {
		yield { type: 'text', text: 'Hello' };
	},
};

const bookTable: Tool<Ctx> = {
	name: 'book_table',
	description: 'Book a table at the restaurant',
	schema: z.object({ date: z.string(), guests: z.number().int().min(1) }),
	run: async (args: { date: string; guests: number }, ctx) => ({ accountId: ctx.accountId, ...args }),
};

test('the spec example fits AgentConfig', () => {
	const config = {
		llm,
		auth: async (handshake) => (handshake.auth.token ? { accountId: 1, propertyName: 'Numa' } : null),
		prompt: (ctx) => `You are the front desk for ${ctx.propertyName}.`,
		tools: [bookTable],
		greeting: (ctx) => `Hello, thanks for calling ${ctx.propertyName}.`,
		languages: ['en', 'hi', 'kn', 'ta', 'te'],
		turn: { utteranceEndMs: 1000 },
		memory: { historyLimit: 50 },
		limits: { maxTurnsPerSession: 40 },
		messages: { maxTurnsPerSession: 'This voice call has reached its limit.' },
		onUsage: (usage) => {
			if (usage.kind === 'llm') expect(usage.inputTokens).toBeGreaterThanOrEqual(0);
		},
	} satisfies AgentConfig<Ctx>;
	expect(config.tools[0].name).toBe('book_table');
});

// Compiled, never run: these lines fail the test run through ts-jest's typecheck.
export function typeChecks(agent: Agent<Ctx>, anonymous: Agent<undefined>, storage: Storage<Ctx>, ctx: Ctx) {
	agent.invoke({ ctx, message: 'hi' });
	agent.invoke({ ctx, chatId: 42, message: 'numeric ids from storage work here too' });
	// @ts-expect-error an agent with a ctx type needs ctx on invoke
	agent.invoke({ message: 'hi' });
	anonymous.invoke({ message: 'hi' });
	agent.connect({ ctx, send: (event, data) => [event, data] });
	// @ts-expect-error storage callbacks are all required
	const partial: Storage<Ctx> = { saveChat: storage.saveChat };
	return partial;
}
