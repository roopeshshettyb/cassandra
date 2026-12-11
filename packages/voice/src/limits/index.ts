import type { Runtime } from '../agent/create-agent';
import { AgentError } from '../agent/errors';
import { PCM_BYTES_PER_SECOND } from '../constants/voice';
import type { ErrorCode } from '../types/config';

// The checks that need no storage, in the backend's order: a non-empty string, then length, then the session's count.
// sent is null for invoke, which has no session.
export function checkMessage(
	limits: { maxMessageLength: number; maxMessagesPerSession: number },
	content: unknown,
	sent: number | null,
): { ok: true; message: string } | { ok: false; code: ErrorCode } {
	if (typeof content !== 'string' || content.trim() === '') return { ok: false, code: 'messageRequired' };
	const message = content.trim();
	if (limits.maxMessageLength > 0 && message.length > limits.maxMessageLength) return { ok: false, code: 'maxMessageLength' };
	if (sent !== null && limits.maxMessagesPerSession > 0 && sent >= limits.maxMessagesPerSession) return { ok: false, code: 'maxMessagesPerSession' };
	return { ok: true, message };
}

// Every check for one incoming text message, returning it trimmed. The per-IP allowance is taken last, so a message
// refused for any other reason does not spend it. Throws AgentError with the configured text.
export async function admitMessage<Ctx>(rt: Runtime<Ctx>, input: { content: unknown; ip: string | undefined; ctx: Ctx; sent: number | null }): Promise<string> {
	const result = checkMessage(rt.limits, input.content, input.sent);
	if (!result.ok) throw new AgentError(result.code, rt.messages[result.code]);
	const ip = input.ip;
	if (rt.limits.maxMessagesPerIp > 0 && ip && !(await takeAllowance(rt, `numa-ai:ip-messages:${ip}`, rt.limits.maxMessagesPerIp, input.ctx))) {
		throw new AgentError('maxMessagesPerIp', rt.messages.maxMessagesPerIp);
	}
	return result.message;
}

// One per-IP counter for messages, voice turns and open calls. false when max is used up. Serial per key in this process,
// so two takes cannot both read the same count. Across servers sharing a cache they still can, until Storage has an
// atomic increment. Each take re-arms the TTL, so the window slides, as it does today.
function takeAllowance<Ctx>(rt: Runtime<Ctx>, key: string, max: number, ctx: Ctx): Promise<boolean> {
	return rt.lanes.serial(key, async () => {
		let used: number;
		try {
			used = Number(await rt.storage.readCache(key)) || 0;
		} catch (error) {
			// Fail open: a cache outage must not close a public line.
			rt.report.error(error, 'limits', null, ctx);
			return true;
		}
		if (used >= max) return false;
		try {
			await rt.storage.saveCache(key, String(used + 1), rt.limits.ipWindowMinutes * 60);
		} catch (error) {
			rt.report.error(error, 'limits', null, ctx);
		}
		return true;
	});
}

// Hands one back, as a finished call gives back its place.
function giveBack<Ctx>(rt: Runtime<Ctx>, key: string, ctx: Ctx): void {
	rt.lanes.serial(key, async () => {
		const used = Number(await rt.storage.readCache(key)) || 0;
		await (used > 1 ? rt.storage.saveCache(key, String(used - 1), rt.limits.ipWindowMinutes * 60) : rt.storage.deleteCache(key));
	}).catch((error) => rt.report.error(error, 'limits', null, ctx));
}

export type CallLimit = 'maxTurnsPerSession' | 'maxTurnsPerIp' | 'maxConcurrentSessionsPerIp' | 'maxSessionSeconds' | 'maxAudioSeconds';

export interface CallLimits {
	// A turn may start: the call's own count first, then the IP's allowance, so a refused turn spends no allowance.
	// false: end has run.
	takeTurn(): Promise<boolean>;
	// Audio accepted for the STT or the vendor, in bytes. false: end has run.
	audio(bytes: number): boolean;
	// The call is over: stops the clock and gives the IP's place back. Idempotent, and a claim that lands later gives its
	// place straight back.
	release(): void;
}

// Every voice limit of one call. Made with the call: claims the IP's place and starts the call's clock, the one timer
// this owns. A limit that is hit calls end, which ends the call. 0 turns a limit off.
export function callLimits<Ctx>(rt: Runtime<Ctx>, input: { ctx: Ctx; ip: string | undefined; end(code: CallLimit): void }): CallLimits {
	const { limits } = rt;
	const { ctx, ip, end } = input;
	const placeKey = `numa-ai:ip-calls:${ip}`;
	let turns = 0;
	let bytes = 0;
	let claimed = false;
	let released = false;
	const clock = limits.maxSessionSeconds > 0 ? setTimeout(() => end('maxSessionSeconds'), limits.maxSessionSeconds * 1000) : undefined;
	if (limits.maxConcurrentSessionsPerIp > 0 && ip) {
		takeAllowance(rt, placeKey, limits.maxConcurrentSessionsPerIp, ctx).then((ok) => {
			if (!ok) return end('maxConcurrentSessionsPerIp');
			claimed = true;
			if (released) giveBack(rt, placeKey, ctx);
		});
	}
	return {
		async takeTurn() {
			if (limits.maxTurnsPerSession > 0 && turns >= limits.maxTurnsPerSession) {
				end('maxTurnsPerSession');
				return false;
			}
			turns += 1;
			if (limits.maxTurnsPerIp > 0 && ip && !(await takeAllowance(rt, `numa-ai:ip-turns:${ip}`, limits.maxTurnsPerIp, ctx))) {
				end('maxTurnsPerIp');
				return false;
			}
			return true;
		},
		audio(chunk) {
			bytes += chunk;
			if (limits.maxAudioSeconds === 0 || bytes <= limits.maxAudioSeconds * PCM_BYTES_PER_SECOND) return true;
			end('maxAudioSeconds');
			return false;
		},
		release() {
			if (released) return;
			released = true;
			clearTimeout(clock);
			if (claimed) giveBack(rt, placeKey, ctx);
		},
	};
}
