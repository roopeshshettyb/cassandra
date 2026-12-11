import { admitMessage } from '../limits';
import { memoryStorage } from '../storage/memory-storage';
import type { AfterTurnOptions, Agent, AgentConfig, ErrorCode, InvokeInput, InvokeResult, LimitOptions } from '../types/config';
import type { Awaitable, LlmProvider, PromptContext, Tool } from '../types/llm';
import type { Storage } from '../types/storage';
import { resolveVoice, type Voice } from '../voice';
import { LANGUAGE_SCRIPTS } from './chat';
import { AGENT_DEFAULTS, DEFAULT_MESSAGES, LIMIT_DEFAULTS, SUMMARY_DEFAULTS } from '../constants/agent';
import { AgentError } from './errors';
import { createLanes, type Lanes } from './lanes';
import type { LoopPolicy } from './loop';
import { createReporter, type Reporter } from './report';
import { connect } from './session';
import { describeTool } from './tool';
import { runTurn } from './turn';


// The config with every default applied, checked once in createAgent and trusted after.
export interface Runtime<Ctx> {
	llm: LlmProvider;
	storage: Storage<Ctx>;
	prompt(ctx: Ctx, turn: PromptContext): Awaitable<string | string[]>;
	tools(ctx: Ctx): Awaitable<Tool<Ctx>[]>;
	policy: LoopPolicy;
	chatHistory: boolean;
	languages: readonly string[];
	afterTurn: AfterTurnOptions<Ctx> | null;
	historyLimit: number;
	summary: { model: string; instructions: string; triggerTokens: number } | null;
	limits: LimitOptions;
	messages: Record<ErrorCode, string>;
	eval: { sampleRate: number; taskSampleRate: number; judgeModel: string } | null;
	lanes: Lanes;
	report: Reporter<Ctx>;
	// null for a text-only agent.
	voice: Voice<Ctx> | null;
}

export function createAgent<Ctx = unknown>(config: AgentConfig<Ctx>): Agent<Ctx> {
	const rt = resolveConfig(config);
	return {
		config,
		invoke: (input) => invoke(rt, input),
		connect: (input) => connect(rt, input),
	};
}

// The config is developer input, so a bad option throws here at startup rather than on some later turn.
export function resolveConfig<Ctx>(config: AgentConfig<Ctx>): Runtime<Ctx> {
	if (typeof config.llm?.stream !== 'function') throw new Error('numa-ai: llm must be an LlmProvider');
	const { prompt } = config;
	if (!(typeof prompt === 'function' || (typeof prompt === 'string' && prompt.trim() !== ''))) throw new Error('numa-ai: prompt must be a non-empty string or a function');
	if (Array.isArray(config.tools)) checkTools(config.tools);
	if (config.afterTurn) checkTools(config.afterTurn.tools);
	const counts = { maxToolRounds: config.maxToolRounds ?? AGENT_DEFAULTS.maxToolRounds, maxToolCalls: config.maxToolCalls ?? AGENT_DEFAULTS.maxToolCalls, historyLimit: config.memory?.historyLimit ?? AGENT_DEFAULTS.historyLimit };
	for (const [name, value] of Object.entries({ ...counts, ...config.limits })) {
		if (!Number.isInteger(value) || value < 0 || (name === 'maxToolRounds' && value < 1)) throw new Error(`numa-ai: ${name} must be a whole number${name === 'maxToolRounds' ? ' of at least 1' : ' of 0 or more'}`);
	}
	const languages = config.languages ?? AGENT_DEFAULTS.languages;
	for (const language of languages) if (!LANGUAGE_SCRIPTS[language]) throw new Error(`numa-ai cannot detect language '${language}'`);
	const evalOptions = config.eval && { sampleRate: config.eval.sampleRate, taskSampleRate: config.eval.taskSampleRate ?? config.eval.sampleRate, judgeModel: config.eval.judgeModel ?? config.llm.model };
	if (evalOptions && ![evalOptions.sampleRate, evalOptions.taskSampleRate].every((rate) => rate >= 0 && rate <= 1)) throw new Error('numa-ai: eval sample rates must be between 0 and 1');
	const tools = config.tools;
	const summary = config.memory?.summary;
	return {
		llm: config.llm,
		storage: config.storage ?? memoryStorage<Ctx>(),
		prompt: typeof prompt === 'string' ? () => prompt : prompt,
		tools: typeof tools === 'function' ? tools : () => tools ?? [],
		policy: {
			maxToolRounds: counts.maxToolRounds,
			maxToolCalls: counts.maxToolCalls,
			stopAfterSpokenToolCall: config.stopAfterSpokenToolCall ?? AGENT_DEFAULTS.stopAfterSpokenToolCall,
			silenceNudge: config.silenceNudge || null,
		},
		chatHistory: config.chatHistory ?? AGENT_DEFAULTS.chatHistory,
		languages,
		afterTurn: config.afterTurn ?? null,
		historyLimit: counts.historyLimit,
		summary: summary
			? { model: summary.model ?? SUMMARY_DEFAULTS.model, instructions: summary.instructions ?? SUMMARY_DEFAULTS.instructions, triggerTokens: summary.triggerTokens ?? SUMMARY_DEFAULTS.triggerTokens }
			: null,
		limits: { ...LIMIT_DEFAULTS, ...config.limits },
		messages: { ...DEFAULT_MESSAGES, ...config.messages },
		eval: evalOptions || null,
		lanes: createLanes(),
		report: createReporter(config),
		voice: resolveVoice(config),
	};
}

// Names the model can call, and schemas that convert to JSON Schema, checked now so a typo fails at startup.
function checkTools(tools: Tool<any>[]): void {
	const names = new Set<string>();
	for (const t of tools) {
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(t.name) || names.has(t.name)) throw new Error(`numa-ai: tool name '${t.name}' must be unique and match [A-Za-z0-9_-]{1,64}`);
		names.add(t.name);
		describeTool(t);
	}
}

// Text over any request/response transport. Rejects with AgentError only, whose message is safe to show the caller.
async function invoke<Ctx>(rt: Runtime<Ctx>, input: InvokeInput<Ctx>): Promise<InvokeResult> {
	const ctx = input.ctx as Ctx;
	// A programming error, so a plain Error rather than something to show the client.
	if (rt.limits.maxMessagesPerIp > 0 && !input.ip) throw new Error('numa-ai: invoke needs ip while limits.maxMessagesPerIp is on');
	const message = await admitMessage(rt, { content: input.message, ip: input.ip, ctx, sent: null });
	let chatId = input.chatId;
	if (chatId === undefined) {
		try {
			chatId = await rt.storage.saveChat(ctx);
		} catch (error) {
			rt.report.error(error, 'storage', null, ctx);
			throw new AgentError('messageFailed', rt.messages.messageFailed, { cause: error });
		}
	}
	const onText = (text: string) => {
		try {
			input.onChunk?.(text);
		} catch {}
	};
	const done = await runTurn(rt, { ctx, chatId, message, onText });
	return { chatId, ...done };
}
