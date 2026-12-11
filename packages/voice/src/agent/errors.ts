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

// Record<ErrorCode, string>, so adding a code without its text fails the build.
export const DEFAULT_MESSAGES: Record<ErrorCode, string> = {
	messageRequired: 'Type a message to continue.',
	messageFailed: 'We could not send that message. Please try again.',
	chatNotFound: 'Chat not found.',
	setupFailed: 'We could not start the chat. Please try again.',
	unauthorized: 'Not authorized.',
	maxMessageLength: 'That message is too long. Please shorten it and try again.',
	maxMessagesPerSession: 'This chat has reached its limit. Please start a new one.',
	maxMessagesPerIp: 'You are sending messages too quickly. Please wait a moment and try again.',
	maxTurnsPerSession: 'This voice call has reached its limit.',
	maxTurnsPerIp: 'Too many voice requests from your connection. Please wait a little and try again.',
	maxConcurrentSessionsPerIp: 'You already have a voice call open. Please close it before starting another.',
	maxSessionSeconds: 'This voice call timed out. Please start a new one.',
	maxAudioSeconds: 'This voice call has reached its limit.',
	voiceFailed: 'We could not process that. Please try speaking again.',
};
