import { describe, expect, it } from 'vitest';
import { formatNumberCompact, parseSmartNumber } from '../src/engine/numberParser';

describe('parseSmartNumber', () => {
  it('parses integers, decimals, and negatives', () => {
    expect(parseSmartNumber('42')?.value).toBe(42);
    expect(parseSmartNumber('-40')?.value).toBe(-40);
    expect(parseSmartNumber('−12.5')?.value).toBe(-12.5);
    expect(parseSmartNumber('3.1415')?.value).toBe(3.1415);
    expect(parseSmartNumber('-0')?.value).toBe(0);
  });

  it('handles magnitude suffixes (k, M, B, T)', () => {
    expect(parseSmartNumber('1.5k')?.value).toBe(1500);
    expect(parseSmartNumber('3M')?.value).toBe(3_000_000);
    expect(parseSmartNumber('2.1b')?.value).toBe(2_100_000_000);
    expect(parseSmartNumber('0.5T')?.value).toBe(500_000_000_000);
  });

  it('handles scientific notation and exponents', () => {
    expect(parseSmartNumber('1e9')?.value).toBe(1e9);
    expect(parseSmartNumber('2.5e-3')?.value).toBeCloseTo(0.0025);
    expect(parseSmartNumber('3*10^8')?.value).toBe(3e8);
    expect(parseSmartNumber('3×10^8')?.value).toBe(3e8);
    expect(parseSmartNumber('10^6')?.value).toBe(1e6);
  });

  it('handles grouping separators, European decimals, and %', () => {
    expect(parseSmartNumber('1,000,000')?.value).toBe(1_000_000);
    expect(parseSmartNumber('1 500')?.value).toBe(1500);
    expect(parseSmartNumber('1_000_000')?.value).toBe(1_000_000);
    expect(parseSmartNumber('1,5')?.value).toBe(1.5);
    expect(parseSmartNumber('1.234,56')?.value).toBe(1234.56);
    expect(parseSmartNumber('1,500')?.value).toBe(1500);
    expect(parseSmartNumber('71%')?.value).toBe(71);
  });

  it('rejects empty and non-numeric strings', () => {
    expect(parseSmartNumber('')).toBeNull();
    expect(parseSmartNumber('   ')).toBeNull();
    expect(parseSmartNumber('about ten')).toBeNull();
    expect(parseSmartNumber('NaN')).toBeNull();
    expect(parseSmartNumber('Infinity')).toBeNull();
    expect(parseSmartNumber('3*10^8%')).toBeNull();
    expect(parseSmartNumber('210^3')).toBeNull();
  });

  it('formats numbers compactly', () => {
    expect(formatNumberCompact(0)).toBe('0');
    expect(formatNumberCompact(1500)).toBe('1,500');
    expect(formatNumberCompact(3_500_000)).toBe('3.5M');
    expect(formatNumberCompact(2_000_000_000)).toBe('2B');
    expect(formatNumberCompact(1_000_000_000_000)).toBe('1T');
  });
});
