import type { Runtime } from '../agent/create-agent';
import { AgentError } from '../agent/errors';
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
	if (rt.limits.maxMessagesPerIp > 0 && ip) await rt.lanes.serial(`ip:${ip}`, () => takeIpAllowance(rt, ip, input.ctx));
	return result.message;
}

// Serial per IP in this process, so two messages from one IP cannot both read the same count. Across servers sharing a
// cache they still can, until Storage has an atomic increment. Each accepted message re-arms the TTL, so the window
// slides, as it does today.
async function takeIpAllowance<Ctx>(rt: Runtime<Ctx>, ip: string, ctx: Ctx): Promise<void> {
	const key = `numa-ai:ip-messages:${ip}`;
	let used: number;
	try {
		used = Number(await rt.storage.readCache(key)) || 0;
	} catch (error) {
		// Fail open: a cache outage must not close a public line.
		rt.report.error(error, 'limits', null, ctx);
		return;
	}
	if (used >= rt.limits.maxMessagesPerIp) throw new AgentError('maxMessagesPerIp', rt.messages.maxMessagesPerIp);
	try {
		await rt.storage.saveCache(key, String(used + 1), rt.limits.ipWindowMinutes * 60);
	} catch (error) {
		rt.report.error(error, 'limits', null, ctx);
	}
}
