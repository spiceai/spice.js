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

/**
 * Arrow's limits for a decimal type, as arrow-rs enforces them: at most 38
 * digits for Decimal128 and 76 for Decimal256, and a signed 8-bit scale no
 * larger than the precision. The schema comes from the endpoint, so anything
 * outside these limits is rejected before it can size any arithmetic.
 */
const MAX_PRECISION = { 128: 38, 256: 76 } as const;
const MIN_SCALE = -128;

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

function validSpec(
  bitWidth: 128 | 256,
  precision: unknown,
  scale: unknown,
): DecimalSpec | null {
  if (
    typeof precision !== 'number' ||
    typeof scale !== 'number' ||
    !Number.isInteger(precision) ||
    !Number.isInteger(scale) ||
    precision < 1 ||
    precision > MAX_PRECISION[bitWidth] ||
    scale < MIN_SCALE ||
    scale > precision
  ) {
    return null;
  }
  return { bitWidth, precision, scale };
}

/** Whether a value is a non-array object, whose properties can be read by name. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads a declared decimal type: `{ Decimal128: [precision, scale] }`,
 * `{ Decimal256: [precision, scale] }`, or the string form
 * `Decimal128(38, 10)`. Returns `null` for any other type, and for a
 * precision or scale outside Arrow's limits.
 */
export function decimalSpecOf(dataType: unknown): DecimalSpec | null {
  if (dataType === null || dataType === undefined) return null;
  if (typeof dataType === 'string') {
    const match = /^Decimal(128|256)\(\s*(\d+)\s*,\s*(-?\d+)\s*\)$/i.exec(
      dataType.trim(),
    );
    if (!match) return null;
    return validSpec(
      Number(match[1]) as 128 | 256,
      Number(match[2]),
      Number(match[3]),
    );
  }
  if (isRecord(dataType)) {
    for (const bitWidth of [128, 256] as const) {
      const args = dataType[`Decimal${bitWidth}`];
      if (Array.isArray(args)) {
        const declared: readonly unknown[] = args;
        return validSpec(bitWidth, declared[0], declared[1]);
      }
    }
  }
  return null;
}

/** Whether a declared type is any decimal type (even one without precision). */
export function isDecimalDeclared(dataType: unknown): boolean {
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

/** Number of '0' characters at the start of `digits`, by a linear scan. */
function leadingZeros(digits: string): number {
  let n = 0;
  while (n < digits.length && digits.charCodeAt(n) === 48) n++;
  return n;
}

/**
 * Number of '0' characters at the end of `digits`, by a linear scan. A regex
 * such as `/0+$/` retries from every zero in a run and is quadratic on a long
 * run that ends in another digit.
 */
function trailingZeros(digits: string): number {
  let n = 0;
  while (n < digits.length && digits.charCodeAt(digits.length - 1 - n) === 48) {
    n++;
  }
  return n;
}

/**
 * Decodes decimal text (`-12.30`, `1e-7`, `5`) into the unscaled integer for
 * the given scale. Throws when the value has non-zero digits beyond `scale`,
 * rather than rounding, and when the unscaled integer has more than
 * `precision` digits. The digit count is checked before any BigInt work, so
 * neither a long literal nor a large exponent costs more than `precision`
 * allows.
 */
export function decimalTextToUnscaled(
  text: string,
  scale: number,
  precision: number = MAX_PRECISION[256],
): bigint {
  if (
    !Number.isInteger(precision) ||
    precision < 1 ||
    precision > MAX_PRECISION[256]
  ) {
    throw new Error(`Invalid decimal precision: ${precision}`);
  }
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(
    text.trim(),
  );
  if (!match || (match[2] === '' && (match[3] ?? '') === '')) {
    throw new Error(`Invalid decimal value: ${text}`);
  }
  const negative = match[1] === '-';
  const fracPart = match[3] ?? '';
  const allDigits = match[2] + fracPart;
  const start = leadingZeros(allDigits);
  if (start === allDigits.length) return ZERO;
  const zerosAfter = trailingZeros(allDigits);
  // The significant digits: no leading zeros, and a non-zero last digit.
  const significant = allDigits.slice(start, allDigits.length - zerosAfter);
  const exponent = match[4] ? Number(match[4]) : 0;
  // value = significant * 10^(exponent - fracPart.length + zerosAfter);
  // unscaled = value * 10^scale = significant * 10^shift
  const shift = exponent - fracPart.length + zerosAfter + scale;
  if (shift < 0) {
    // The last significant digit is non-zero, so 10^-shift cannot divide it.
    throw new Error(
      `Decimal value ${text} has more than ${scale} fractional digits`,
    );
  }
  if (significant.length + shift > precision) {
    throw new Error(
      `Decimal value ${text} does not fit Decimal(${precision}, ${scale})`,
    );
  }
  const unscaled = BigInt(significant) * pow10(shift);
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
  const int = intRaw.slice(Math.min(leadingZeros(intRaw), intRaw.length - 1));
  const frac = fracRaw.slice(0, fracRaw.length - trailingZeros(fracRaw));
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
  return decimalTextToUnscaled(text, spec.scale, spec.precision);
}
