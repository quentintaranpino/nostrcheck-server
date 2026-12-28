import { describe, expect, it } from 'vitest';
import { fmtSize } from '../src/client/islands/tools/BlobHasher.js';

describe('blob size formatting', () => {
	it.each([
		[1, '1 B'],
		[1023, '1023 B'],
		[1023.49, '1023 B'],
		[1023.5, '1.0 KB'],
		[1023.6, '1.0 KB'],
		[1024, '1.0 KB'],
		[100000, '97.7 KB'],
		[1022976, '999 KB'],
		[1048063, '1023 KB'],
		[1048064, '1.0 MB'],
		[1048570, '1.0 MB'],
		[1048575, '1.0 MB'],
		[1048576, '1.0 MB'],
		[2621440, '2.5 MB'],
		[1073217535, '1023 MB'],
		[1073217536, '1.0 GB'],
		[1073741000, '1.0 GB'],
		[1073741824, '1.0 GB'],
		[5368709120, '5.0 GB'],
		[1099511627776, '1024 GB'],
		[1649267441664, '1536 GB'],
	] as Array<[number, string]>)('formats %s bytes', (value, expected) => {
		expect(fmtSize(value)).toBe(expected);
	});
});

describe('blob size edge values', () => {
	it('keeps zero and negative sizes unchanged', () => {
		expect(fmtSize(0)).toBe('0 B');
		expect(fmtSize(-1)).toBe('-1 B');
	});
});
