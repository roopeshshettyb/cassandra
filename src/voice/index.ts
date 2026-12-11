// Voice in the core: the resolved voice config, what a call needs from its connection (Line), and what the connection asks
// of a call (Call). Nothing here is exported from the package: apps turn voice on through AgentConfig and talk to it
// through connect() or attachSocketIo.
import type { Runtime } from '../agent/create-agent';
import { BARGE_IN_DEFAULTS, FILLER_DEFAULTS, SENTENCE_TERMINATORS, TURN_DEFAULTS } from '../constants/voice';
import { withDefaults } from '../shared';
import type { AgentConfig, BargeInOptions, TurnOptions } from '../types/config';
import type { ServerEvents } from '../types/events';
import type { Awaitable } from '../types/llm';
import type { Pcm, RealtimeProvider, SttProvider, TtsProvider } from '../types/speech';
import type { Id } from '../types/storage';
import { cascadeCall } from './cascade';
import { realtimeCall } from './realtime';
import { sentenceBoundary } from './speaker';

export type Voice<Ctx> = CascadeVoice<Ctx> | RealtimeVoice;

export interface CascadeVoice<Ctx> {
	kind: 'cascade';
	stt: SttProvider;
	tts: TtsProvider;
	turn: TurnOptions;
	bargeIn: BargeInOptions;
	greeting: ((ctx: Ctx) => Awaitable<string>) | null;
	fillers: Record<string, string[]>;
	sentenceEnd: RegExp;
}

// The vendor hears, takes turns and speaks; the core keeps the chat, the tools and the limits.
export interface RealtimeVoice {
	kind: 'realtime';
	realtime: RealtimeProvider;
	bargeIn: null;
	// How long a reply waits for the caller's transcript before it is saved without one.
	transcriptGraceMs: number;
}

export type Send = <E extends keyof ServerEvents>(event: E, data: ServerEvents[E]) => void;

// The connection, as a call sees it.
export interface Line<Ctx> {
	ctx: Ctx;
	ip: string | undefined;
	// A no-op once the connection has closed.
	send: Send;
	// The connection's chat for a turn, shared with its text messages: created on first use, which sends session.
	chat(): Promise<Id>;
	// The chat once the connection has opened, without creating one.
	openedChat(): Promise<Id | null>;
	chatId(): Id | null;
	// A voice turn saved a title: chat_history goes out again, as after a text turn.
	titled(): void;
	// The session's failure path: an AgentError goes out as it is, anything else as a storage failure.
	fail(error: unknown): void;
}

// One connection's voice call, made by the first voice_start or voice_send_text and alive until the connection closes.
// Its counters belong to it, so voice_stop then voice_start cannot reset a limit, and once a limit ends it, it ignores
// everything.
export interface Call {
	start(): void;
	audio(pcm: Pcm): void;
	// voice_send_text, already checked like a text message.
	text(message: string): void;
	interrupt(): void;
	played(): void;
	stop(): void;
	close(): void;
}

// AgentConfig to Voice, or null for a text-only agent. A bad option throws, so it fails at startup.
export function resolveVoice<Ctx>(config: AgentConfig<Ctx>): Voice<Ctx> | null {
	const { stt, tts, realtime } = config;
	if (!stt && !tts && !realtime) return null;
	if (realtime && (stt || tts)) throw new Error('numa-ai: pass realtime, or stt and tts, not both');
	const turn = withDefaults(TURN_DEFAULTS, config.turn ?? {});
	const bargeIn = withDefaults(BARGE_IN_DEFAULTS, config.bargeIn ?? {});
	const { affirmationWords, danglingWords, noiseWords, partialNumberDigits, ...waits } = turn;
	for (const [name, value] of Object.entries({ ...waits, ...partialNumberDigits, frames: bargeIn.frames, prerollFrames: bargeIn.prerollFrames })) {
		if (!Number.isInteger(value) || value < 0) throw new Error(`numa-ai: ${name} must be a whole number of 0 or more`);
	}
	if (!(bargeIn.rms > 0 && bargeIn.rms <= 1)) throw new Error('numa-ai: bargeIn.rms must be above 0 and at most 1');
	if (realtime) {
		if (typeof realtime.open !== 'function') throw new Error('numa-ai: realtime must be a provider');
		return { kind: 'realtime', realtime, bargeIn: null, transcriptGraceMs: turn.finalTranscriptGraceMs };
	}
	if (typeof stt?.open !== 'function' || typeof tts?.open !== 'function') throw new Error('numa-ai: stt and tts go together, and each must be a provider');
	const terminators = config.sentenceTerminators ?? SENTENCE_TERMINATORS;
	if (terminators.length === 0 || terminators.some((t) => t.length !== 1)) throw new Error('numa-ai: sentenceTerminators must be single characters, at least one');
	const { greeting } = config;
	return {
		kind: 'cascade',
		stt,
		tts,
		turn,
		bargeIn,
		greeting: typeof greeting === 'function' ? greeting : greeting ? () => greeting : null,
		fillers: config.fillers ?? FILLER_DEFAULTS,
		sentenceEnd: sentenceBoundary(terminators),
	};
}

export function openCall<Ctx>(rt: Runtime<Ctx>, voice: Voice<Ctx>, line: Line<Ctx>): Call {
	return voice.kind === 'cascade' ? cascadeCall(rt, voice, line) : realtimeCall(rt, voice, line);
}
