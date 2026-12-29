export interface ParsedSmartNumber {
  value: number;
  display: string;
}

const SUFFIX_MULTIPLIERS: Record<string, number> = {
  k: 1e3,
  m: 1e6,
  b: 1e9,
  t: 1e12,
};

/**
 * Parses human-friendly numeric estimates from a whiteboard input.
 * Supports:
 *  - integers, decimals, negatives (ASCII '-' and Unicode '−')
 *  - European single-comma decimals ('1,5') vs thousands separators ('1,000,000')
 *  - spaces and underscores as digit separators ('1 000', '1_000_000')
 *  - scientific notation ('1.5e6', '3*10^8', '3x10^8', '10^6')
 *  - magnitude suffixes ('1.5k', '3M', '2.1b', '0.5T')
 *  - trailing '%' (treated as plain numeric value, e.g., '71%' -> 71)
 */
export function parseSmartNumber(raw: string): ParsedSmartNumber | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Normalize Unicode minus and multiplication signs
  let s = trimmed.replace(/[−–]/g, '-').replace(/[×·x]/gi, '*').trim();

  // Remove digit-grouping spaces and underscores
  s = s.replace(/[\s_]+/g, '');
  if (!s) return null;

  // Handle "a*10^b" or "10^b" scientific notation
  const powMatch = s.match(/^([+-]?(?:\d+[.,]?\d*|[.,]\d+))\*?10\^([+-]?\d+)$/);
  if (powMatch && powMatch[1] !== undefined && powMatch[2] !== undefined) {
    const coeff = parsePlainDecimal(powMatch[1]);
    const exp = Number(powMatch[2]);
    if (coeff === null || !Number.isFinite(exp)) return null;
    const value = coeff * Math.pow(10, exp);
    return finalizeValue(value);
  }

  const purePowMatch = s.match(/^([+-]?)10\^([+-]?\d+)$/);
  if (purePowMatch && purePowMatch[2] !== undefined) {
    const sign = purePowMatch[1] === '-' ? -1 : 1;
    const exp = Number(purePowMatch[2]);
    if (!Number.isFinite(exp)) return null;
    return finalizeValue(sign * Math.pow(10, exp));
  }

  // Handle magnitude suffixes k/m/b/t
  const suffixMatch = s.match(/^([+-]?[\d.,]+)([kmbt])$/i);
  if (suffixMatch && suffixMatch[1] !== undefined && suffixMatch[2] !== undefined) {
    const base = parsePlainDecimal(suffixMatch[1]);
    const mult = SUFFIX_MULTIPLIERS[suffixMatch[2].toLowerCase()];
    if (base === null || mult === undefined) return null;
    return finalizeValue(base * mult);
  }

  // Handle scientific e-notation (1.5e6, -2,5e-3)
  const sciMatch = s.match(/^([+-]?[\d.,]+)e([+-]?\d+)$/i);
  if (sciMatch && sciMatch[1] !== undefined && sciMatch[2] !== undefined) {
    const base = parsePlainDecimal(sciMatch[1]);
    const exp = Number(sciMatch[2]);
    if (base === null || !Number.isFinite(exp)) return null;
    return finalizeValue(base * Math.pow(10, exp));
  }

  // Plain decimal / integer (allow trailing '%' only here, not on scientific notation)
  const plainToken = s.endsWith('%') ? s.slice(0, -1) : s;
  if (!plainToken) return null;
  const plain = parsePlainDecimal(plainToken);
  if (plain === null) return null;
  return finalizeValue(plain);
}

function parsePlainDecimal(token: string): number | null {
  if (!/^[+-]?(?:\d+(?:[.,]\d+)*|[.,]\d+)$/.test(token)) {
    return null;
  }

  let normalized = token;
  const hasDot = token.includes('.');
  const hasComma = token.includes(',');

  if (hasDot && hasComma) {
    const lastDot = token.lastIndexOf('.');
    const lastComma = token.lastIndexOf(',');
    if (lastComma > lastDot) {
      // European: 1.234,56
      normalized = token.replace(/\./g, '').replace(',', '.');
    } else {
      // US: 1,234.56
      normalized = token.replace(/,/g, '');
    }
  } else if (hasComma) {
    const commaCount = (token.match(/,/g) ?? []).length;
    if (commaCount > 1) {
      // Thousands separators: 1,000,000
      if (!/^[+-]?\d{1,3}(,\d{3})+$/.test(token)) return null;
      normalized = token.replace(/,/g, '');
    } else {
      const parts = token.split(',');
      const frac = parts[1] ?? '';
      // Treat single comma with exactly 3 trailing digits and >=1 leading digit as thousands sep (e.g. 1,500)
      if (frac.length === 3 && /^[+-]?\d{1,3}$/.test(parts[0] ?? '') && Number(parts[0]) !== 0) {
        normalized = token.replace(',', '');
      } else {
        // Otherwise European decimal (e.g. 1,5 or 0,125 or 12,34)
        normalized = token.replace(',', '.');
      }
    }
  } else if (hasDot) {
    const dotCount = (token.match(/\./g) ?? []).length;
    if (dotCount > 1) {
      // European thousands separators: 1.000.000
      if (!/^[+-]?\d{1,3}(\.\d{3})+$/.test(token)) return null;
      normalized = token.replace(/\./g, '');
    }
  }

  const num = Number(normalized);
  if (!Number.isFinite(num)) return null;
  // Normalize -0 to 0
  return Object.is(num, -0) ? 0 : num;
}

function finalizeValue(value: number): ParsedSmartNumber | null {
  if (!Number.isFinite(value)) return null;
  const clean = Object.is(value, -0) ? 0 : value;
  return {
    value: clean,
    display: formatNumberCompact(clean),
  };
}

export function formatNumberCompact(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const abs = Math.abs(value);
  if (abs === 0) return '0';
  if (abs >= 1e9) return trimDecimal((value / 1e9).toFixed(2)) + 'B';
  if (abs >= 1e6) return trimDecimal((value / 1e6).toFixed(2)) + 'M';
  if (abs >= 1e4) return Math.round(value).toLocaleString('en-US');
  if (Number.isInteger(value)) return value.toLocaleString('en-US');
  if (abs < 0.001) return value.toExponential(2);
  return trimDecimal(value.toFixed(4));
}

function trimDecimal(str: string): string {
  return str.replace(/\.?0+$/, '');
}
