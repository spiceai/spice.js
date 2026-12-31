/**
 * ADBC-style client implementation for parameterized queries
 * Implements Flight SQL prepared statement protocol for server-side parameter binding
 */

import { ParameterRangeError, markParameterEncodingError } from '../param';
import {
  DataType,
  Table,
  tableFromArrays,
  tableToIPC,
  vectorFromArray,
  TimeUnit,
  Binary,
  Bool,
  DateDay,
  DateMillisecond,
  Decimal,
  DurationMicrosecond,
  DurationMillisecond,
  DurationNanosecond,
  DurationSecond,
  FixedSizeBinary,
  Float16,
  Float32,
  Float64,
  Int16,
  Int32,
  Int64,
  Int8,
  LargeBinary,
  LargeUtf8,
  TimeMicrosecond,
  TimeMillisecond,
  TimeNanosecond,
  TimeSecond,
  TimestampMicrosecond,
  TimestampMillisecond,
  TimestampNanosecond,
  TimestampSecond,
  Uint16,
  Uint32,
  Uint64,
  Uint8,
  Utf8,
  Vector,
} from 'apache-arrow';

/**
 * Maps the public {@link Param} type identifiers (`src/param.ts`, PascalCase)
 * onto the lowercase names used internally by {@link buildParameterColumns}.
 *
 * Without this, a `Param.int32(5)` reaches the serializer looking like an
 * untyped `{ value }` wrapper and its explicit type is silently inferred away.
 */
const PARAM_TYPE_IDS: { [key: string]: string } = {
  Int8: 'int8',
  Int16: 'int16',
  Int32: 'int32',
  Int64: 'int64',
  UInt8: 'uint8',
  UInt16: 'uint16',
  UInt32: 'uint32',
  UInt64: 'uint64',
  Float16: 'float16',
  Float32: 'float32',
  Float64: 'float64',
  String: 'utf8',
  LargeString: 'large_utf8',
  Binary: 'binary',
  LargeBinary: 'large_binary',
  FixedSizeBinary: 'fixed_size_binary',
  Boolean: 'bool',
  Date32: 'date32',
  Date64: 'date64',
  Time32: 'time32',
  Time64: 'time64',
  Timestamp: 'timestamp',
  Duration: 'duration',
  Decimal128: 'decimal128',
  Decimal256: 'decimal256',
  Null: 'null',
};

/** A parameter in the internal shape the column builder works with. */
export interface NormalizedParam {
  value: unknown;
  /** Internal type name (`int32`, `timestamp`, ...); absent means infer it. */
  dataType?: string;
  /** Type options (precision and scale, unit, byte width) as the caller gave them. */
  options?: unknown;
}

/**
 * An object carrying a `value`: a {@link Param} (`{ value, type, options }`)
 * or the internal `{ value, dataType, options }` shape. The other fields are
 * read without trusting their types.
 */
interface ParamLike {
  value: unknown;
  dataType?: unknown;
  type?: unknown;
  options?: unknown;
}

/**
 * Normalizes a parameter into the `{ value, dataType }` shape the column
 * builder expects, whatever form the caller supplied.
 *
 * Accepts a raw value, a {@link Param} (`{ value, type, options }`), or an
 * already-internal `{ value, dataType }` object.
 */
export function normalizeParam(param: unknown): NormalizedParam {
  if (param === null || param === undefined || typeof param !== 'object') {
    return { value: param };
  }

  if (!('value' in param)) {
    return { value: param };
  }

  const wrapped: ParamLike = param;

  // Internal shape already.
  if (typeof wrapped.dataType === 'string') {
    return {
      value: wrapped.value,
      dataType: wrapped.dataType,
      options: wrapped.options,
    };
  }

  // Public Param: { value, type: ArrowTypeId, options }.
  if (typeof wrapped.type === 'string') {
    const mapped = PARAM_TYPE_IDS[wrapped.type];
    if (mapped) {
      return { value: wrapped.value, dataType: mapped, options: wrapped.options };
    }
  }

  return { value: wrapped.value, options: wrapped.options };
}

/**
 * The option fields {@link arrowTypeFor} reads. Each is checked before use,
 * since options come from the caller untyped.
 */
interface TypeOptionFields {
  byteWidth?: unknown;
  precision?: unknown;
  scale?: unknown;
  unit?: unknown;
}

/**
 * The options as an object whose fields can be read. Absent options read as
 * no fields, as `options?.field` did; a primitive has none of these fields.
 */
function typeOptionFields(options: unknown): TypeOptionFields {
  return (typeof options === 'object' && options !== null) ||
    typeof options === 'function'
    ? options
    : {};
}

/**
 * Resolves an internal type name to an Arrow type, so an explicitly typed
 * parameter is bound as that type instead of whatever Arrow infers from the
 * JavaScript value.
 *
 * Returns undefined when the type needs options that were not supplied, in
 * which case the caller falls back to inference rather than guessing.
 */
export function arrowTypeFor(
  dataType: string | undefined,
  options?: unknown,
): DataType | undefined {
  const fields = typeOptionFields(options);
  switch (dataType) {
    case 'int8':
      return new Int8();
    case 'int16':
      return new Int16();
    case 'int32':
      return new Int32();
    case 'int64':
      return new Int64();
    case 'uint8':
      return new Uint8();
    case 'uint16':
      return new Uint16();
    case 'uint32':
      return new Uint32();
    case 'uint64':
      return new Uint64();
    case 'float16':
      return new Float16();
    case 'float32':
      return new Float32();
    case 'float64':
      return new Float64();
    case 'utf8':
      return new Utf8();
    case 'large_utf8':
      return new LargeUtf8();
    case 'binary':
      return new Binary();
    case 'large_binary':
      return new LargeBinary();
    case 'bool':
      return new Bool();
    case 'date32':
      return new DateDay();
    case 'date64':
      return new DateMillisecond();
    case 'fixed_size_binary': {
      const width = fields.byteWidth;
      return typeof width === 'number' ? new FixedSizeBinary(width) : undefined;
    }
    case 'decimal128':
    case 'decimal256': {
      const { precision, scale } = fields;
      if (typeof precision !== 'number' || typeof scale !== 'number') {
        return undefined;
      }
      const bitWidth = dataType === 'decimal256' ? 256 : 128;
      const maxPrecision = bitWidth === 256 ? 76 : 38;
      if (
        !Number.isInteger(precision) ||
        !Number.isInteger(scale) ||
        precision < 1 ||
        precision > maxPrecision ||
        scale < 0 ||
        scale > precision
      ) {
        throw new ParameterRangeError(
          `Decimal${bitWidth} parameter has precision ${precision} and scale ${scale}: precision is a whole number from 1 to ${maxPrecision}, and scale one from 0 to the precision`,
        );
      }
      return new Decimal(scale, precision, bitWidth);
    }
    case 'timestamp':
      switch (fields.unit) {
        case 'Second':
          return new TimestampSecond();
        case 'Millisecond':
          return new TimestampMillisecond();
        case 'Nanosecond':
          return new TimestampNanosecond();
        default:
          // The value converter emits microseconds.
          return new TimestampMicrosecond();
      }
    case 'time32':
    case 'time64':
      switch (fields.unit) {
        case 'Second':
          return new TimeSecond();
        case 'Millisecond':
          return new TimeMillisecond();
        case 'Nanosecond':
          return new TimeNanosecond();
        case 'Microsecond':
          return new TimeMicrosecond();
        default:
          return undefined;
      }
    case 'duration':
      switch (fields.unit) {
        case 'Second':
          return new DurationSecond();
        case 'Millisecond':
          return new DurationMillisecond();
        case 'Nanosecond':
          return new DurationNanosecond();
        case 'Microsecond':
          return new DurationMicrosecond();
        default:
          return undefined;
      }
    default:
      return undefined;
  }
}

const TIMESTAMP_UNIT_PER_SECOND: Record<number, bigint> = {
  [TimeUnit.SECOND]: 1n,
  [TimeUnit.MILLISECOND]: 1_000n,
  [TimeUnit.MICROSECOND]: 1_000_000n,
  [TimeUnit.NANOSECOND]: 1_000_000_000n,
};

/** Converts a Date to an integer count of `unit` since the epoch. */
function dateToUnit(value: Date, unit: TimeUnit): bigint {
  const scaled = BigInt(value.getTime()) * TIMESTAMP_UNIT_PER_SECOND[unit];
  // Floor division: BigInt `/` truncates toward zero, which would move a
  // pre-epoch instant with a sub-unit remainder to the wrong side of the epoch.
  const q = scaled / 1_000n;
  return scaled % 1_000n < 0n ? q - 1n : q;
}

/**
 * Parses a decimal given as a string, number or bigint into its unscaled integer
 * at `scale`, without going through floating point. Extra fractional digits are
 * rejected rather than silently rounded.
 */
export function toUnscaledDecimal(value: unknown, scale: number): bigint {
  if (typeof value === 'bigint') {
    return value * 10n ** BigInt(scale);
  }
  const text = typeof value === 'number' ? numberToPlainString(value) : String(value).trim();
  const match = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match || (match[2] === '' && (match[3] ?? '') === '')) {
    throw new ParameterRangeError(`Invalid decimal parameter value: ${text}`);
  }
  const [, sign, intPart, fracRaw = ''] = match;
  const frac = fracRaw.replace(/0+$/, '');
  if (frac.length > scale) {
    throw new ParameterRangeError(
      `Decimal parameter ${text} has more than ${scale} fractional digits`,
    );
  }
  const digits = `${intPart || '0'}${frac.padEnd(scale, '0')}`;
  const unscaled = BigInt(digits);
  return sign === '-' ? -unscaled : unscaled;
}

function numberToPlainString(value: number): string {
  if (!Number.isFinite(value)) {
    throw new ParameterRangeError(`Invalid decimal parameter value: ${value}`);
  }
  // Shortest round-trip representation; expand exponent notation.
  const text = String(value);
  if (!/e/i.test(text)) return text;
  return value.toLocaleString('en-US', {
    useGrouping: false,
    maximumFractionDigits: 100,
  });
}

/** Two's-complement little-endian 32-bit words, the layout Arrow decimals use. */
function decimalWords(unscaled: bigint, bitWidth: number): Uint32Array {
  const words = new Uint32Array(bitWidth / 32);
  const limit = 1n << BigInt(bitWidth - 1);
  if (unscaled >= limit || unscaled < -limit) {
    throw new ParameterRangeError(
      `Decimal parameter overflows a ${bitWidth}-bit decimal`,
    );
  }
  let v = BigInt.asUintN(bitWidth, unscaled);
  for (let i = 0; i < words.length; i++) {
    words[i] = Number(v & 0xffffffffn);
    v >>= 32n;
  }
  return words;
}

/**
 * `BigInt(value)` for a parameter value of any type. BigInt itself accepts any
 * value: it converts an object through ToPrimitive and throws for one that does
 * not yield a valid integer. TypeScript's declaration lists only the primitive
 * argument types, so the value is passed as one of them; it reaches BigInt
 * unchanged, with the same result or error as before.
 */
function toBigInt(value: unknown): bigint {
  return BigInt(value as bigint | boolean | number | string);
}

/**
 * A parameter value as error-message text: `String(value)`, whatever the
 * value's type, so the message shows the value as the caller passed it.
 */
function parameterText(value: unknown): string {
  return String(value);
}

/**
 * Builds a vector for an explicitly typed parameter. Arrow's builders take epoch
 * milliseconds for temporal types and raw words for decimals, so values the SDK
 * accepts (Date, bigint in the declared unit, day counts, decimal strings) are
 * converted here instead of being handed to vectorFromArray as-is.
 */
function buildTypedVector(
  values: readonly unknown[],
  arrowType: DataType,
  dataType?: string,
): Vector {
  if (DataType.isTimestamp(arrowType)) {
    const unit = arrowType.unit;
    const raw = values.map((v) =>
      v === null || v === undefined
        ? null
        : v instanceof Date
          ? dateToUnit(v, unit)
          : toBigInt(v),
    );
    const vector = vectorFromArray(raw.map((v) => (v === null ? null : 0)), arrowType);
    const data = vector.data[0];
    raw.forEach((v, i) => {
      if (v === null) return;
      if (v !== BigInt.asIntN(64, v)) {
        throw new ParameterRangeError(
          `Timestamp parameter ${v} is outside the signed 64-bit range for its unit`,
        );
      }
      data.values[i] = v;
    });
    return vector;
  }
  if (DataType.isDate(arrowType) && dataType === 'date32') {
    // Numbers are days since the epoch. Dates are floored to their UTC day
    // (pre-epoch included). Arrow's builder takes milliseconds.
    return vectorFromArray(
      values.map((v) => {
        const days =
          v instanceof Date ? Math.floor(v.getTime() / 86_400_000) : v;
        return typeof days === 'number'
          ? Number(toWholeCount(days, 'Date32', INT32_RANGE, v)) * 86_400_000
          : days;
      }),
      arrowType,
    );
  }
  if (DataType.isDate(arrowType)) {
    return vectorFromArray(
      values.map((v) => {
        if (typeof v === 'number' || typeof v === 'bigint') {
          toWholeCount(v, 'Date64', INT64_RANGE);
        } else if (v instanceof Date) {
          toWholeCount(v.getTime(), 'Date64', INT64_RANGE, v);
        }
        return v;
      }),
      arrowType,
    );
  }
  if (dataType === 'float16') {
    // Each value was read as a number by convertValue; anything else is left
    // to Arrow's builder, which reports it.
    if (values.every((v) => v === null || v === undefined || typeof v === 'number')) {
      const vector = vectorFromArray(
        values.map((v) => (typeof v === 'number' ? 0 : null)),
        new Float16(),
      );
      const bits = vector.data[0].values;
      values.forEach((v, i) => {
        if (typeof v === 'number') {
          bits[i] = float16Bits(v);
        }
      });
      return vector;
    }
  }
  if (DataType.isDecimal(arrowType)) {
    const { scale, precision, bitWidth } = arrowType;
    const bound = 10n ** BigInt(precision);
    return vectorFromArray(
      values.map((v) => {
        if (v === null || v === undefined) return null;
        const unscaled = toUnscaledDecimal(v, scale);
        if (unscaled >= bound || unscaled <= -bound) {
          throw new ParameterRangeError(
            `Decimal parameter ${parameterText(v)} does not fit Decimal(${precision}, ${scale})`,
          );
        }
        return decimalWords(unscaled, bitWidth);
      }),
      arrowType,
    );
  }
  if (DataType.isDuration(arrowType)) {
    return vectorFromArray(
      values.map((v) => toInt64Count(v, 'Duration')),
      arrowType,
    );
  }
  if (DataType.isTime(arrowType)) {
    const is64Bit = arrowType.bitWidth === 64;
    const typeName = is64Bit ? 'Time64' : 'Time32';
    const range = [
      0n,
      86_400n * TIMESTAMP_UNIT_PER_SECOND[arrowType.unit] - 1n,
    ] as const;
    return vectorFromArray(
      values.map((v) => {
        if (v === null || v === undefined) {
          return v;
        }
        const count = toWholeCount(
          typeof v === 'number' || (is64Bit && typeof v === 'bigint') ? v : NaN,
          typeName,
          range,
          v,
        );
        return is64Bit ? count : Number(count);
      }),
      arrowType,
    );
  }
  if (DataType.isFixedSizeBinary(arrowType)) {
    const { byteWidth } = arrowType;
    for (const v of values) {
      if (v === null || v === undefined) continue;
      if (!(v instanceof Uint8Array)) {
        throw new ParameterRangeError(
          `Parameter value is not a FixedSizeBinary(${byteWidth}) value: it is not a Uint8Array or Buffer`,
        );
      }
      if (v.byteLength !== byteWidth) {
        throw new ParameterRangeError(
          `Parameter value of ${v.byteLength} bytes is not a FixedSizeBinary(${byteWidth}) value`,
        );
      }
    }
  }
  return vectorFromArray(values, arrowType);
}

/**
 * A Date32, Date64 or Time value as the whole count Arrow stores. The builders
 * keep only the low bits of a count and read NaN as 0, and a time of day is
 * less than one day (format/Schema.fbs: Time), so any other count is refused.
 * `given` is the caller's value when the count was derived from it.
 */
function toWholeCount(
  value: number | bigint,
  typeName: string,
  [min, max]: readonly [bigint, bigint],
  given: unknown = value,
): bigint {
  if (typeof value === 'bigint' || Number.isInteger(value)) {
    const count = BigInt(value);
    if (count >= min && count <= max) {
      return count;
    }
  }
  let text = String(given);
  if (text.length > 64) {
    text = `${text.slice(0, 64)}...`;
  }
  throw new ParameterRangeError(
    `Parameter value ${text} is not a whole ${typeName} count (${min} to ${max})`,
  );
}

/**
 * A Duration value as the 64-bit integer Arrow stores. The builder
 * takes only a bigint and keeps its low 64 bits, so a number is converted here
 * and a fraction or an out-of-range count is refused. Other values reach the
 * builder as given.
 */
function toInt64Count(value: unknown, typeName: string): unknown {
  if (typeof value !== 'number' && typeof value !== 'bigint') {
    return value;
  }
  if (typeof value === 'bigint' || Number.isInteger(value)) {
    const count = BigInt(value);
    if (count >= INT64_RANGE[0] && count <= INT64_RANGE[1]) {
      return count;
    }
  }
  let text = String(value);
  if (text.length > 64) {
    text = `${text.slice(0, 64)}...`;
  }
  throw new ParameterRangeError(
    `Parameter value ${text} is not a whole 64-bit count for ${typeName}`,
  );
}

/**
 * Builds a single-row Arrow table, honouring explicit types where they resolve
 * and leaving the rest to Arrow's inference.
 */
function buildParameterTable(
  columns: Record<string, unknown[]>,
  types: Record<string, string>,
  optionsByField: Record<string, unknown>,
): Table {
  const explicit: Record<string, Vector> = {};
  const inferred: Record<string, unknown[]> = {};

  for (const [name, values] of Object.entries(columns)) {
    const arrowType = arrowTypeFor(types[name], optionsByField[name]);
    if (arrowType) {
      explicit[name] = buildTypedVector(values, arrowType, types[name]);
    } else {
      inferred[name] = values;
    }
  }

  if (Object.keys(explicit).length === 0) {
    return tableFromArrays(inferred);
  }

  // tableFromArrays infers from raw arrays; explicitly typed vectors go
  // through the Table constructor. Merge so field order follows `columns`.
  const merged: Record<string, Vector> = {};
  const inferredTable =
    Object.keys(inferred).length > 0 ? tableFromArrays(inferred) : null;
  for (const name of Object.keys(columns)) {
    // Every column is either explicit or in inferredTable, so one is found.
    const column = explicit[name] ?? inferredTable?.getChild(name);
    if (!column) {
      throw new Error(`No vector was built for parameter ${name}`);
    }
    merged[name] = column;
  }
  return new Table(merged);
}

/**
 * Param represents a query parameter with an optional explicit Arrow type.
 * If dataType is undefined, the type will be inferred from the value.
 */
export interface Param {
  value: unknown;
  dataType?: string;
}

/**
 * Creates a new parameter with inferred type
 */
export function newParam(value: unknown): Param {
  return { value };
}

/**
 * Creates a new parameter with explicit type
 */
export function newTypedParam(value: unknown, dataType: string): Param {
  return { value, dataType };
}

// Common type constructors for convenience

export function int8Param(value: number): Param {
  return { value, dataType: 'int8' };
}

export function int16Param(value: number): Param {
  return { value, dataType: 'int16' };
}

export function int32Param(value: number): Param {
  return { value, dataType: 'int32' };
}

export function int64Param(value: bigint | number): Param {
  return {
    value: typeof value === 'bigint' ? value : BigInt(value),
    dataType: 'int64',
  };
}

export function uint8Param(value: number): Param {
  return { value, dataType: 'uint8' };
}

export function uint16Param(value: number): Param {
  return { value, dataType: 'uint16' };
}

export function uint32Param(value: number): Param {
  return { value, dataType: 'uint32' };
}

export function uint64Param(value: bigint | number): Param {
  return {
    value: typeof value === 'bigint' ? value : BigInt(value),
    dataType: 'uint64',
  };
}

export function float32Param(value: number): Param {
  return { value, dataType: 'float32' };
}

export function float64Param(value: number): Param {
  return { value, dataType: 'float64' };
}

export function stringParam(value: string): Param {
  return { value, dataType: 'utf8' };
}

export function boolParam(value: boolean): Param {
  return { value, dataType: 'bool' };
}

export function binaryParam(value: Uint8Array): Param {
  return { value, dataType: 'binary' };
}

export function dateParam(value: Date | number): Param {
  const numValue =
    value instanceof Date ? Math.floor(value.getTime() / 86400000) : value;
  return { value: numValue, dataType: 'date32' };
}

export function timestampParam(value: Date | bigint | number): Param {
  let numValue: bigint;
  if (value instanceof Date) {
    numValue = BigInt(value.getTime()) * BigInt(1000); // Convert ms to microseconds
  } else if (typeof value === 'bigint') {
    numValue = value;
  } else {
    numValue = BigInt(value);
  }
  return { value: numValue, dataType: 'timestamp' };
}

export function nullParam(): Param {
  return { value: null, dataType: 'utf8' };
}

/**
 * Infers the Arrow data type string from a JavaScript value
 */
export function inferArrowType(value: unknown): string {
  if (value === null || value === undefined) {
    return 'utf8'; // Use string for null values
  }

  if (typeof value === 'boolean') {
    return 'bool';
  }

  if (typeof value === 'number') {
    // A whole number past the Int64 range is still a double.
    if (
      Number.isInteger(value) &&
      BigInt(value) >= INT64_RANGE[0] &&
      BigInt(value) <= INT64_RANGE[1]
    ) {
      return 'int64';
    }
    return 'float64';
  }

  if (typeof value === 'bigint') {
    return 'int64';
  }

  if (typeof value === 'string') {
    return 'utf8';
  }

  if (value instanceof Date) {
    return 'timestamp';
  }

  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return 'binary';
  }

  // Default to string
  return 'utf8';
}

const INTEGER_RANGES = new Map<string, readonly [bigint, bigint]>([
  ['int8', [-(2n ** 7n), 2n ** 7n - 1n]],
  ['int16', [-(2n ** 15n), 2n ** 15n - 1n]],
  ['int32', [-(2n ** 31n), 2n ** 31n - 1n]],
  ['int64', [-(2n ** 63n), 2n ** 63n - 1n]],
  ['uint8', [0n, 2n ** 8n - 1n]],
  ['uint16', [0n, 2n ** 16n - 1n]],
  ['uint32', [0n, 2n ** 32n - 1n]],
  ['uint64', [0n, 2n ** 64n - 1n]],
]);
const INT64_RANGE: readonly [bigint, bigint] = [-(2n ** 63n), 2n ** 63n - 1n];
const INT32_RANGE: readonly [bigint, bigint] = [-(2n ** 31n), 2n ** 31n - 1n];

/**
 * The integer Arrow's builder would be handed for `value`, before it keeps
 * only the low bits: 64-bit builders convert as BigInt does and take a number
 * rounded (see convertValue), narrower ones convert as Number does and drop
 * the fraction. `null` for a value with no integer reading (NaN, Infinity);
 * `undefined` for one the conversion itself refuses, which the builder then
 * reports as it always has.
 */
function integerToBind(value: unknown, is64Bit: boolean): bigint | null | undefined {
  if (typeof value === 'bigint') {
    return value;
  }
  try {
    if (is64Bit && typeof value !== 'number') {
      return toBigInt(value);
    }
    const n = Number(value);
    if (!Number.isFinite(n)) {
      return null;
    }
    return BigInt(is64Bit ? Math.round(n) : Math.trunc(n));
  } catch {
    return undefined;
  }
}

/**
 * Arrow's integer builders keep only the low bits of a value, so one outside
 * the type's range would be bound as a different number.
 */
function checkIntegerRange(
  value: unknown,
  dataType: string,
  [min, max]: readonly [bigint, bigint],
): void {
  const integer = integerToBind(value, dataType.endsWith('64'));
  if (integer === undefined || (integer !== null && integer >= min && integer <= max)) {
    return;
  }
  let text: string;
  try {
    text = parameterText(value);
  } catch {
    text = typeof value;
  }
  if (text.length > 64) {
    text = `${text.slice(0, 64)}...`;
  }
  throw new ParameterRangeError(
    `Parameter value ${text} does not fit ${dataType} (${min} to ${max})`,
  );
}

const FLOAT16_MAX = 65504;
const FLOAT32_MAX = 3.4028234663852886e38;
/** The least magnitude that rounds to Infinity as a Float16 (IEEE 754 binary16). */
const FLOAT16_OVERFLOW = 65520;

/**
 * The number a Float32 or Float16 builder is handed for `value`: the builder
 * reads a value as Number does and rounds it to the type's width, so a finite
 * number past the type's largest value would be bound as Infinity. The value
 * is read once here and the builder gets the number that was checked. A bigint
 * or Date is returned as given, for the builder to report as it always has.
 */
function floatToBind(value: unknown, dataType: string): unknown {
  if (typeof value === 'bigint' || value instanceof Date) {
    return value;
  }
  let wide: number;
  try {
    wide = Number(value);
  } catch {
    return value;
  }
  if (!Number.isFinite(wide)) {
    return wide;
  }
  const overflows =
    dataType === 'float32'
      ? !Number.isFinite(Math.fround(wide))
      : Math.abs(wide) >= FLOAT16_OVERFLOW;
  if (overflows) {
    throw new ParameterRangeError(
      `Parameter value ${wide} does not fit ${dataType} (largest finite value ${
        dataType === 'float32' ? FLOAT32_MAX : FLOAT16_MAX
      })`,
    );
  }
  return wide;
}

/** `value` rounded to a whole number, a tie going to the even one. */
function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  const rest = value - floor;
  if (rest !== 0.5) {
    return rest < 0.5 ? floor : floor + 1;
  }
  return floor % 2 === 0 ? floor : floor + 1;
}

/**
 * The IEEE 754 binary16 bits nearest to `value` (ties to even). Arrow's own
 * conversion drops the low bits of the significand without carrying into the
 * exponent, so it binds 2047.9 as 1024 and 1.9999999 as 1.
 */
export function float16Bits(value: number): number {
  if (Number.isNaN(value)) {
    return 0x7e00;
  }
  const sign = value < 0 || Object.is(value, -0) ? 0x8000 : 0;
  const magnitude = Math.abs(value);
  if (magnitude >= FLOAT16_OVERFLOW) {
    return sign | 0x7c00;
  }
  if (magnitude < 2 ** -14) {
    // Subnormal: a whole count of 2^-24. A count of 1024 is the least normal.
    return sign | roundHalfEven(magnitude * 2 ** 24);
  }
  let exponent = Math.floor(Math.log2(magnitude));
  if (2 ** exponent > magnitude) {
    exponent -= 1;
  } else if (2 ** (exponent + 1) <= magnitude) {
    exponent += 1;
  }
  // Scaling by a power of two is exact, so the rounding sees the true fraction.
  let fraction = roundHalfEven((magnitude / 2 ** exponent - 1) * 1024);
  if (fraction === 1024) {
    exponent += 1;
    fraction = 0;
  }
  return sign | ((exponent + 15) << 10) | fraction;
}

/**
 * The text a Utf8 or LargeUtf8 builder encodes for `value`: the builder reads
 * a value as String does. A string with an unpaired UTF-16 surrogate has no
 * UTF-8 encoding, and the encoder writes U+FFFD in its place, so different
 * text would be bound. The value is read once here and the builder gets the
 * text that was checked. A Date is returned as given (see convertValue), and
 * a symbol for the builder to report as it always has.
 */
function textToBind(value: unknown): unknown {
  // String() names a symbol where the builder refuses one.
  if (value instanceof Date || typeof value === 'symbol') {
    return value;
  }
  let text: string;
  try {
    text = String(value);
  } catch {
    return value;
  }
  const index = text.search(/\p{Cs}/u);
  if (index >= 0) {
    throw new ParameterRangeError(
      `Parameter value is not a well-formed string: the UTF-16 surrogate at index ${index} is unpaired, and UTF-8 cannot encode it`,
    );
  }
  return text;
}

/**
 * Converts a JavaScript value to the appropriate Arrow-compatible format
 */
function convertValue(value: unknown, dataType: string): unknown {
  if (value === null || value === undefined) {
    return null;
  }

  const range = INTEGER_RANGES.get(dataType);
  if (range) {
    // A Date given an integer type is bound as epoch microseconds, below.
    checkIntegerRange(
      value instanceof Date ? BigInt(value.getTime()) * 1000n : value,
      dataType,
      range,
    );
  }

  if (dataType === 'float32' || dataType === 'float16') {
    value = floatToBind(value, dataType);
  } else if (dataType === 'utf8' || dataType === 'large_utf8') {
    value = textToBind(value);
  }

  // Temporal builders convert Date themselves (see buildTypedVector), at the
  // declared unit. Any other type keeps the historical microsecond encoding.
  if (
    value instanceof Date &&
    dataType !== 'timestamp' &&
    dataType !== 'date32' &&
    dataType !== 'date64'
  ) {
    return BigInt(value.getTime()) * BigInt(1000);
  }

  // Handle number to bigint conversion for int64/uint64
  if (
    (dataType === 'int64' || dataType === 'uint64') &&
    typeof value === 'number'
  ) {
    return BigInt(Math.round(value));
  }

  return value;
}

/** Single-row parameter columns, keyed by field name, with their types and options. */
export interface ParameterColumns {
  /** Each field's values, converted for its type. */
  columns: Record<string, unknown[]>;
  /** Each field's internal type name, given or inferred. */
  types: Record<string, string>;
  /** Each field's type options, as the caller gave them. */
  options: Record<string, unknown>;
}

/**
 * Builds column data for Arrow table from parameters
 */
export function buildParameterColumns(
  params: readonly unknown[],
): ParameterColumns {
  if (params.length === 0) {
    return { columns: {}, types: {}, options: {} };
  }

  const columns: Record<string, unknown[]> = {};
  const types: Record<string, string> = {};
  const options: Record<string, unknown> = {};

  for (let i = 0; i < params.length; i++) {
    const fieldName = `$${i + 1}`;
    const { value, dataType, options: opts } = normalizeParam(params[i]);
    const resolved = dataType || inferArrowType(value);

    columns[fieldName] = [convertValue(value, resolved)];
    types[fieldName] = resolved;
    options[fieldName] = opts;
  }

  return { columns, types, options };
}

/**
 * Runs `encode`, and marks whatever it throws as raised while encoding the
 * caller's parameters, so the query is not sent over HTTP instead: there the
 * value has no declared type and would be bound as another one.
 */
function encodingParameters<T>(encode: () => T): T {
  try {
    return encode();
  } catch (err) {
    markParameterEncodingError(err);
    throw err;
  }
}

/**
 * Serializes parameters to Arrow IPC format for DoPut
 */
export function serializeParametersToIPC(params: readonly unknown[]): Uint8Array {
  if (params.length === 0) {
    return new Uint8Array(0);
  }

  return encodingParameters(() => {
    const { columns, types, options } = buildParameterColumns(params);
    return tableToIPC(buildParameterTable(columns, types, options));
  });
}

/**
 * Builds column data for named parameters ($name style).
 *
 * The bound batch names each column with the bare placeholder name — `name`, not
 * `$name` — even though the parameter schema the server reports back from
 * CreatePreparedStatement spells the field with the leading `$`. Binding a column
 * named `$name` fails with "No value found for placeholder with name $name".
 *
 * Positional parameters are the other way round: those columns are named `$1`, `$2`
 * (see {@link buildParameterColumns}).
 */
export function buildNamedParameterColumns(
  params: Record<string, unknown>,
): ParameterColumns {
  const columns: Record<string, unknown[]> = {};
  const types: Record<string, string> = {};
  const options: Record<string, unknown> = {};

  for (const [name, param] of Object.entries(params)) {
    const fieldName = name.startsWith('$') ? name.slice(1) : name;
    const { value, dataType, options: opts } = normalizeParam(param);
    const resolved = dataType || inferArrowType(value);

    columns[fieldName] = [convertValue(value, resolved)];
    types[fieldName] = resolved;
    options[fieldName] = opts;
  }

  return { columns, types, options };
}

/**
 * Serializes named parameters to Arrow IPC format for DoPut
 */
export function serializeNamedParametersToIPC(
  params: Record<string, unknown>,
): Uint8Array {
  if (Object.keys(params).length === 0) {
    return new Uint8Array(0);
  }

  return encodingParameters(() => {
    const { columns, types, options } = buildNamedParameterColumns(params);
    return tableToIPC(buildParameterTable(columns, types, options));
  });
}

/**
 * Flight SQL action types (string identifiers for DoAction)
 */
export const FlightSqlActions = {
  CreatePreparedStatement: 'CreatePreparedStatement',
  ClosePreparedStatement: 'ClosePreparedStatement',
};

/**
 * Flight SQL type URLs for google.protobuf.Any wrapping
 */
const FlightSqlTypeUrls = {
  ActionCreatePreparedStatementRequest:
    'type.googleapis.com/arrow.flight.protocol.sql.ActionCreatePreparedStatementRequest',
  ActionClosePreparedStatementRequest:
    'type.googleapis.com/arrow.flight.protocol.sql.ActionClosePreparedStatementRequest',
  CommandPreparedStatementQuery:
    'type.googleapis.com/arrow.flight.protocol.sql.CommandPreparedStatementQuery',
};

/**
 * Wraps a protobuf message in google.protobuf.Any format
 */
function wrapInAny(typeUrl: string, message: Buffer): Buffer {
  // google.protobuf.Any has:
  // Field 1: type_url (string)
  // Field 2: value (bytes)

  const typeUrlBytes = Buffer.from(typeUrl, 'utf8');
  const typeUrlLengthVarint = encodeVarint(typeUrlBytes.length);
  const typeUrlTag = Buffer.from([0x0a]); // (1 << 3) | 2 = 10

  const valueLengthVarint = encodeVarint(message.length);
  const valueTag = Buffer.from([0x12]); // (2 << 3) | 2 = 18

  return Buffer.concat([
    typeUrlTag,
    typeUrlLengthVarint,
    typeUrlBytes,
    valueTag,
    valueLengthVarint,
    message,
  ]);
}

/**
 * Encodes a Flight SQL CommandStatementQuery message
 * This is a protobuf-encoded message with the SQL query
 */
export function encodeCommandStatementQuery(query: string): Buffer {
  // Simple protobuf encoding for CommandStatementQuery
  // Field 1: query (string)
  const queryBytes = Buffer.from(query, 'utf8');
  const queryLengthVarint = encodeVarint(queryBytes.length);

  // Field tag: field number 1, wire type 2 (length-delimited)
  const fieldTag = Buffer.from([0x0a]); // (1 << 3) | 2 = 10 = 0x0a

  return Buffer.concat([fieldTag, queryLengthVarint, queryBytes]);
}

/**
 * Encodes an ActionCreatePreparedStatementRequest message wrapped in Any
 * Per Flight SQL spec, the action body should be a serialized google.protobuf.Any
 * containing the actual request message
 */
export function encodeCreatePreparedStatementRequest(query: string): Buffer {
  // ActionCreatePreparedStatementRequest has:
  // Field 1: query (string)
  const queryBytes = Buffer.from(query, 'utf8');
  const queryLengthVarint = encodeVarint(queryBytes.length);

  // Field tag: field number 1, wire type 2 (length-delimited)
  const fieldTag = Buffer.from([0x0a]); // (1 << 3) | 2 = 10 = 0x0a

  const innerMessage = Buffer.concat([fieldTag, queryLengthVarint, queryBytes]);

  // Wrap in google.protobuf.Any
  return wrapInAny(
    FlightSqlTypeUrls.ActionCreatePreparedStatementRequest,
    innerMessage,
  );
}

/**
 * Encodes an ActionCreatePreparedStatementRequest message WITHOUT Any wrapper
 * Some servers may expect the raw message without Any wrapping
 */
export function encodeCreatePreparedStatementRequestRaw(query: string): Buffer {
  // ActionCreatePreparedStatementRequest has:
  // Field 1: query (string)
  const queryBytes = Buffer.from(query, 'utf8');
  const queryLengthVarint = encodeVarint(queryBytes.length);

  // Field tag: field number 1, wire type 2 (length-delimited)
  const fieldTag = Buffer.from([0x0a]); // (1 << 3) | 2 = 10 = 0x0a

  return Buffer.concat([fieldTag, queryLengthVarint, queryBytes]);
}

/**
 * Encodes an ActionCreatePreparedStatementRequest as JSON
 * For servers that expect JSON format instead of protobuf
 */
export function encodeCreatePreparedStatementRequestJson(
  query: string,
): Buffer {
  return Buffer.from(JSON.stringify({ query }), 'utf8');
}

/**
 * Encodes an ActionClosePreparedStatementRequest message wrapped in Any
 */
export function encodeClosePreparedStatementRequest(
  preparedStatementHandle: Buffer,
): Buffer {
  // ActionClosePreparedStatementRequest has:
  // Field 1: prepared_statement_handle (bytes)
  const handleLengthVarint = encodeVarint(preparedStatementHandle.length);

  // Field tag: field number 1, wire type 2 (length-delimited)
  const fieldTag = Buffer.from([0x0a]); // (1 << 3) | 2 = 10 = 0x0a

  const innerMessage = Buffer.concat([
    fieldTag,
    handleLengthVarint,
    preparedStatementHandle,
  ]);

  // Wrap in google.protobuf.Any
  return wrapInAny(
    FlightSqlTypeUrls.ActionClosePreparedStatementRequest,
    innerMessage,
  );
}

/**
 * Encodes a CommandPreparedStatementQuery message wrapped in Any
 */
export function encodeCommandPreparedStatementQuery(
  preparedStatementHandle: Buffer,
): Buffer {
  // CommandPreparedStatementQuery has:
  // Field 1: prepared_statement_handle (bytes)
  const handleLengthVarint = encodeVarint(preparedStatementHandle.length);

  // Field tag: field number 1, wire type 2 (length-delimited)
  const fieldTag = Buffer.from([0x0a]); // (1 << 3) | 2 = 10 = 0x0a

  const innerMessage = Buffer.concat([
    fieldTag,
    handleLengthVarint,
    preparedStatementHandle,
  ]);

  // Wrap in google.protobuf.Any
  return wrapInAny(
    FlightSqlTypeUrls.CommandPreparedStatementQuery,
    innerMessage,
  );
}

/**
 * Unwraps a google.protobuf.Any message and returns the inner value
 */
function unwrapAny(data: Buffer): { typeUrl: string; value: Buffer } | null {
  let offset = 0;
  let typeUrl: string | undefined;
  let value: Buffer | undefined;

  while (offset < data.length) {
    const tag = data[offset];
    const fieldNumber = tag >> 3;
    const wireType = tag & 0x07;
    offset++;

    if (wireType !== 2) {
      // Skip non-length-delimited fields
      if (wireType === 0) {
        while (offset < data.length && data[offset] & 0x80) {
          offset++;
        }
        offset++;
      }
      continue;
    }

    const { value: length, bytesRead } = decodeVarint(data, offset);
    offset += bytesRead;

    const fieldValue = data.slice(offset, offset + length);
    offset += length;

    switch (fieldNumber) {
      case 1:
        typeUrl = fieldValue.toString('utf8');
        break;
      case 2:
        value = fieldValue;
        break;
    }
  }

  if (typeUrl && value) {
    return { typeUrl, value };
  }
  return null;
}

/**
 * Decodes an ActionCreatePreparedStatementResult message
 * Returns the prepared_statement_handle
 * Handles both Any-wrapped and raw messages
 */
export function decodeCreatePreparedStatementResult(data: Buffer): {
  preparedStatementHandle: Buffer;
  datasetSchema?: Buffer;
  parameterSchema?: Buffer;
} {
  // First, try to unwrap if it's in Any format
  const anyResult = unwrapAny(data);
  const innerData = anyResult ? anyResult.value : data;

  // ActionCreatePreparedStatementResult has:
  // Field 1: prepared_statement_handle (bytes)
  // Field 2: dataset_schema (bytes, optional)
  // Field 3: parameter_schema (bytes, optional)

  let offset = 0;
  let preparedStatementHandle: Buffer | undefined;
  let datasetSchema: Buffer | undefined;
  let parameterSchema: Buffer | undefined;

  while (offset < innerData.length) {
    const tag = innerData[offset];
    const fieldNumber = tag >> 3;
    const wireType = tag & 0x07;
    offset++;

    if (wireType !== 2) {
      // Skip non-length-delimited fields
      if (wireType === 0) {
        // Varint - skip
        while (offset < innerData.length && innerData[offset] & 0x80) {
          offset++;
        }
        offset++;
      }
      continue;
    }

    // Read length
    const { value: length, bytesRead } = decodeVarint(innerData, offset);
    offset += bytesRead;

    // Read value
    const value = innerData.slice(offset, offset + length);
    offset += length;

    switch (fieldNumber) {
      case 1:
        preparedStatementHandle = value;
        break;
      case 2:
        datasetSchema = value;
        break;
      case 3:
        parameterSchema = value;
        break;
    }
  }

  if (!preparedStatementHandle) {
    throw new Error(
      'Invalid ActionCreatePreparedStatementResult: missing prepared_statement_handle',
    );
  }

  return { preparedStatementHandle, datasetSchema, parameterSchema };
}

/**
 * Encodes an integer as a protobuf varint
 */
function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

/**
 * Decodes a protobuf varint from a buffer
 */
function decodeVarint(
  buffer: Buffer,
  offset: number,
): { value: number; bytesRead: number } {
  let value = 0;
  let shift = 0;
  let bytesRead = 0;

  while (offset + bytesRead < buffer.length) {
    const byte = buffer[offset + bytesRead];
    value |= (byte & 0x7f) << shift;
    bytesRead++;

    if ((byte & 0x80) === 0) {
      break;
    }
    shift += 7;
  }

  return { value, bytesRead };
}
