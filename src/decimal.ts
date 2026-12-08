/**
 * Exact decimal helpers for HTTP query results.
 *
 * The runtime writes a Decimal128/Decimal256 value as an exact JSON number
 * literal (for example `9999999999999999.99`), but `JSON.parse` turns it into
 * a double. These helpers keep such values exact: they decode a literal into
 * the unscaled integer an Arrow Decimal vector stores, and format an unscaled
 * integer back into exact decimal text.
 */

const ZERO = BigInt(0);
const ONE = BigInt(1);
const TEN = BigInt(10);

/** A declared Decimal128 / Decimal256 column type. */
export interface DecimalSpec {
  bitWidth: 128 | 256;
  precision: number;
  scale: number;
}

/**
 * A number literal that a double cannot hold exactly, kept as its source text
 * by {@link parseJsonLossless} so a declared decimal column can be decoded
 * without losing digits. `valueOf()` and `toJSON()` give the double a plain
 * `JSON.parse` would have produced, so a value that escapes unresolved still
 * behaves like the previous (rounded) number.
 */
export class NumericLiteral {
  constructor(readonly literal: string) {}

  valueOf(): number {
    return Number(this.literal);
  }

  toString(): string {
    return this.literal;
  }

  toJSON(): number {
    return Number(this.literal);
  }
}

/**
 * Reads a declared decimal type: `{ Decimal128: [precision, scale] }`,
 * `{ Decimal256: [precision, scale] }`, or the string form
 * `Decimal128(38, 10)`. Returns `null` for any other type.
 */
export function decimalSpecOf(dataType: any): DecimalSpec | null {
  if (dataType === null || dataType === undefined) return null;
  if (typeof dataType === 'string') {
    const match = /^Decimal(128|256)\(\s*(\d+)\s*,\s*(-?\d+)\s*\)$/i.exec(
      dataType.trim(),
    );
    if (!match) return null;
    return {
      bitWidth: Number(match[1]) as 128 | 256,
      precision: Number(match[2]),
      scale: Number(match[3]),
    };
  }
  if (typeof dataType === 'object' && !Array.isArray(dataType)) {
    for (const bitWidth of [128, 256] as const) {
      const args = dataType[`Decimal${bitWidth}`];
      if (
        Array.isArray(args) &&
        Number.isInteger(args[0]) &&
        Number.isInteger(args[1])
      ) {
        return { bitWidth, precision: args[0], scale: args[1] };
      }
    }
  }
  return null;
}

/** Whether a declared type is any decimal type (even one without precision). */
export function isDecimalDeclared(dataType: any): boolean {
  if (decimalSpecOf(dataType)) return true;
  if (typeof dataType === 'string') return /^decimal|^numeric/i.test(dataType);
  return (
    dataType !== null &&
    typeof dataType === 'object' &&
    ('Decimal128' in dataType ||
      'Decimal256' in dataType ||
      'Decimal' in dataType)
  );
}

function pow10(n: number): bigint {
  return TEN ** BigInt(n);
}

/**
 * Decodes decimal text (`-12.30`, `1e-7`, `5`) into the unscaled integer for
 * the given scale. Throws when the value has non-zero digits beyond `scale`,
 * rather than rounding.
 */
export function decimalTextToUnscaled(text: string, scale: number): bigint {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(
    text.trim(),
  );
  if (!match || (match[2] === '' && (match[3] ?? '') === '')) {
    throw new Error(`Invalid decimal value: ${text}`);
  }
  const negative = match[1] === '-';
  const intPart = match[2];
  const fracPart = match[3] ?? '';
  const exponent = match[4] ? Number(match[4]) : 0;
  const digits = BigInt((intPart + fracPart).replace(/^0+(?=\d)/, '') || '0');
  // value = digits * 10^(exponent - fracPart.length); unscaled = value * 10^scale
  const shift = exponent - fracPart.length + scale;
  let unscaled: bigint;
  if (shift >= 0) {
    unscaled = digits * pow10(shift);
  } else {
    const divisor = pow10(-shift);
    if (digits % divisor !== ZERO) {
      throw new Error(
        `Decimal value ${text} has more than ${scale} fractional digits`,
      );
    }
    unscaled = digits / divisor;
  }
  return negative ? -unscaled : unscaled;
}

/** Formats an unscaled integer as exact decimal text with `scale` fractional digits. */
export function unscaledToDecimalText(unscaled: bigint, scale: number): string {
  const negative = unscaled < ZERO;
  const digits = (negative ? -unscaled : unscaled).toString();
  let text: string;
  if (scale <= 0) {
    text = digits + (scale < 0 ? '0'.repeat(-scale) : '');
  } else {
    const padded = digits.padStart(scale + 1, '0');
    text = padded.slice(0, -scale) + '.' + padded.slice(-scale);
  }
  return negative ? '-' + text : text;
}

/** Two's-complement little-endian 32-bit words, the layout Arrow decimals use. */
export function unscaledToWords(
  unscaled: bigint,
  bitWidth: number,
): Uint32Array {
  const limit = ONE << BigInt(bitWidth - 1);
  if (unscaled >= limit || unscaled < -limit) {
    throw new Error(`Decimal value overflows a ${bitWidth}-bit decimal`);
  }
  const words = new Uint32Array(bitWidth / 32);
  let v = BigInt.asUintN(bitWidth, unscaled);
  const mask = BigInt(0xffffffff);
  const shift = BigInt(32);
  for (let i = 0; i < words.length; i++) {
    words[i] = Number(v & mask);
    v >>= shift;
  }
  return words;
}

/**
 * Reads the signed unscaled integer out of an Arrow Decimal value (a
 * `Uint32Array`-backed BigNum). Reads the words directly because Arrow's own
 * `toString()` is wrong for Decimal256 values wider than 128 bits.
 */
export function wordsToUnscaled(words: ArrayLike<number>): bigint {
  let v = ZERO;
  const shift = BigInt(32);
  for (let i = words.length - 1; i >= 0; i--) {
    v = (v << shift) | BigInt(words[i] >>> 0);
  }
  return BigInt.asIntN(words.length * 32, v);
}

/** Number of significant digits of a plain decimal literal. */
function normalizedLiteral(literal: string): { text: string; digits: number } {
  const negative = literal.startsWith('-');
  const unsigned = negative ? literal.slice(1) : literal;
  const [intRaw, fracRaw = ''] = unsigned.split('.');
  const int = intRaw.replace(/^0+(?=\d)/, '');
  const frac = fracRaw.replace(/0+$/, '');
  const digits = (int === '0' ? '' : int).length + frac.length;
  return {
    text: (negative ? '-' : '') + int + (frac ? '.' + frac : ''),
    digits,
  };
}

/**
 * Whether the number literal survives a trip through a double: at most 15
 * significant digits always do; longer ones do only when the double prints
 * back as the same digits. Literals in exponent form are treated as exact (a
 * double is what the runtime emits for them).
 */
export function isNumberExact(literal: string): boolean {
  if (!/^-?\d+(?:\.\d+)?$/.test(literal)) return true;
  const normalized = normalizedLiteral(literal);
  if (normalized.digits <= 15) return true;
  const printed = String(Number(literal));
  if (/e/i.test(printed)) return false;
  return normalizedLiteral(printed).text === normalized.text;
}

/**
 * The JSON value for exact decimal text: a `number` when a double holds it
 * exactly, otherwise the exact text (so no digit is silently rounded).
 */
export function decimalJsValue(text: string): number | string {
  return isNumberExact(text) ? Number(text) : text;
}

/** Decodes a decimal cell value (number, bigint, text or literal) to its unscaled integer. */
export function decimalCellToUnscaled(
  value: unknown,
  spec: DecimalSpec,
): bigint {
  let text: string;
  if (typeof value === 'bigint') {
    text = value.toString();
  } else if (value instanceof NumericLiteral) {
    text = value.literal;
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new Error(`Invalid decimal value: ${value}`);
    text = String(value);
  } else if (typeof value === 'string') {
    text = value;
  } else {
    throw new Error(`Invalid decimal value: ${String(value)}`);
  }
  const unscaled = decimalTextToUnscaled(text, spec.scale);
  const bound = pow10(spec.precision);
  if (unscaled >= bound || unscaled <= -bound) {
    throw new Error(
      `Decimal value ${text} does not fit Decimal(${spec.precision}, ${spec.scale})`,
    );
  }
  return unscaled;
}
