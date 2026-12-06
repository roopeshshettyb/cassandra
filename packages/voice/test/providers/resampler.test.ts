import { createPcmResampler } from '../../src/providers/sarvam';

const tone = (seconds: number) => {
	const buffer = Buffer.alloc(24000 * seconds * 2);
	for (let i = 0; i < buffer.length / 2; i += 1) buffer.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / 24000) * 16000), i * 2);
	return buffer;
};

test('24k audio comes out at 16k, the same whether sent whole or in 100ms chunks', () => {
	const input = tone(1);
	const whole = createPcmResampler(24000, 16000, 7600)(input);
	const chunked = createPcmResampler(24000, 16000, 7600);
	const parts: Buffer[] = [];
	for (let i = 0; i < input.length; i += 4800) parts.push(chunked(input.subarray(i, i + 4800)));

	expect(Math.abs(whole.length / 2 - 16000)).toBeLessThanOrEqual(1);
	expect(Buffer.concat(parts)).toEqual(whole);
});
