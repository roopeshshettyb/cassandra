import type { ErrorCode } from '../types/config';

// The only error a client is ever shown. message is safe to send as is; the real cause, if any, is in cause and has
// already gone to onError. invoke rejects with it, and connect sends it as the error event.
export class AgentError extends Error {
	constructor(
		readonly code: ErrorCode,
		message: string,
		options?: { cause?: unknown },
	) {
		super(message, options);
		this.name = 'AgentError';
	}
}
