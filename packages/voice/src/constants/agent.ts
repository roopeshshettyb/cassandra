// Every default of the text core and the OpenRouter provider. Options an app leaves out take these values.
import type { ErrorCode, LimitOptions } from '../types/config';

export const AGENT_DEFAULTS = {
	maxToolRounds: 8,
	// 0 means no cap.
	maxToolCalls: 0,
	historyLimit: 50,
	languages: ['en', 'hi', 'kn', 'ta', 'te'],
	stopAfterSpokenToolCall: false,
	chatHistory: false,
};

// 0 turns a limit off.
export const LIMIT_DEFAULTS: LimitOptions = {
	maxTurnsPerSession: 0,
	maxTurnsPerIp: 0,
	maxConcurrentSessionsPerIp: 0,
	maxSessionSeconds: 0,
	maxAudioSeconds: 0,
	maxMessagesPerSession: 0,
	maxMessagesPerIp: 0,
	ipWindowMinutes: 60,
	maxMessageLength: 1000,
};

export const SUMMARY_DEFAULTS = {
	model: 'openai/gpt-4o-mini',
	triggerTokens: 4000,
	instructions:
	'You maintain the long-term memory of an AI chat. Write one consolidated summary of about 300 words that keeps every ' +
		'fact the assistant must remember. Merge the existing summary, if any, with the new messages, and prefer newer ' +
		'information when they disagree. Skip small talk. Plain prose only.',
};

export const OPENROUTER_DEFAULTS = {
	model: 'google/gemini-3.1-flash-lite',
	baseUrl: 'https://openrouter.ai/api/v1',
	// With default routing one upstream took 3 to 15 s for a tool call that another answered in about 1 s.
	routing: { sort: 'latency' } as Record<string, unknown> | null,
	// Uncapped requests asked for 65,536 tokens and were refused whole when the balance ran low.
	maxOutputTokens: 1000,
};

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
