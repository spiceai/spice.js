import {
  Decimal,
  Int8,
  Int16,
  Int32,
  Int64,
  Uint8,
  Uint16,
  Uint32,
  Table,
  Uint64,
  Vector,
  tableFromArrays,
  Utf8,
  vectorFromArray,
} from 'apache-arrow';
import type {
  DataType,
  Field,
  List,
  Map_,
  Struct,
  Timestamp,
  TypeMap,
} from 'apache-arrow';
import {
  NumericLiteral,
  DecimalSpec,
  decimalCellToUnscaled,
  decimalSpecOf,
  isDecimalDeclared,
  unscaledToWords,
} from './decimal';

/**
 * A field of an HTTP JSON result schema, as the endpoint declares it. The
 * declared type is `data_type`: a string such as `"Int64"`, or an object such
 * as `{ List: {...} }` or `{ Decimal128: [38, 10] }`. Legacy bare-array
 * schemas declare it as `type` instead (`{ name: "Float64" }` or a string).
 * Fields come from the response as they are; nothing here validates them.
 */
export interface JsonSchemaField {
  name: string;
  data_type?: unknown;
  type?: unknown;
  nullable?: boolean;
  dict_id?: number;
  dict_is_ordered?: boolean;
  metadata?: Record<string, unknown>;
}

/** A row of an HTTP JSON result: values by position, or by column name. */
export type JsonRow = unknown[] | Record<string, unknown>;

/** A result in the SQL v1 JSON shape, each field as the endpoint declared it. */
export interface SqlV1Result {
  schema: { fields: JsonSchemaField[] };
  data: JsonRow[];
  row_count: number;
  execution_time_ms: number;
}

/**
 * A parsed HTTP SQL result body, in the shapes {@link convertToSqlV1Format}
 * reads: a SQL v1 object (a `{ fields }` schema with `data`, or legacy
 * `rows`), a Spice Cloud object whose `schema` is a bare field array, or a
 * plain array of row objects.
 */
interface SqlJsonBody {
  schema?: JsonSchemaField[] | { fields: JsonSchemaField[] };
  data?: JsonRow[];
  rows?: JsonRow[];
  row_count?: number;
  execution_time_ms?: number;
}

/** A schema field in the JSON response format (Cloud API / SQL v1). */
export interface JsonResponseField {
  name: string;
  /** A type name such as `"Int64"`, or a nested type such as `{ List: {...} }`. */
  data_type: string | object;
  nullable: boolean;
  dict_id: number;
  dict_is_ordered: boolean;
  metadata: Record<string, unknown>;
}

/** An Arrow data type in the JSON schema format (Cloud API / SQL v1). */
export type SerializedDataType =
  | string
  | { Timestamp: [string, string | null] }
  | { Decimal128: [number, number] }
  | { Decimal256: [number, number] }
  | { List: SerializedField }
  | {
      Struct: {
        name: string;
        data_type: SerializedDataType;
        nullable: boolean;
      }[];
    }
  | {
      Map: {
        keys: SerializedDataType;
        values: SerializedDataType;
        sorted: boolean;
      };
    };

/** An Arrow field in the JSON schema format (Cloud API / SQL v1). */
export interface SerializedField extends JsonResponseField {
  data_type: SerializedDataType;
}

/**
 * An Arrow data type. `DataType` itself is abstract and declares no
 * `toString()`; every concrete type overrides it with its own string form.
 */
type ArrowDataType = DataType & { toString(): string };

/** The members of an Arrow field that {@link serializeArrowField} reads. */
export interface ArrowFieldLike {
  readonly name: string;
  readonly type: ArrowDataType;
  readonly nullable: boolean;
}

/** Whether a value is a non-null object (arrays included). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** `Array.isArray`, narrowing to `unknown[]` rather than `any[]`. */
function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/**
 * Infers the Arrow data type from a JavaScript value
 */
export function inferDataType(value: unknown): string {
  if (value === null || value === undefined) return 'utf8';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? 'int64' : 'float64';
  }
  if (typeof value === 'bigint') return 'int64';
  if (value instanceof NumericLiteral) return 'float64';
  if (value instanceof Date) return 'timestamp';
  if (typeof value === 'string') return 'utf8';
  return 'utf8';
}

/**
 * Converts a plain JSON response to SQL v1 format
 *
 * Handles different response formats:
 * - data.spiceai.io with application/json: schema array with 'rows' field (legacy)
 * - data.spiceai.io with application/vnd.spiceai.sql.v1+json: schema object with 'data' field
 * - OSS with application/json: plain array of objects
 * - OSS with application/vnd.spiceai.sql.v1+json: schema object with 'data' field
 *
 * @param jsonData - The JSON response data
 * @param _isSpiceAI - Whether this is from data.spiceai.io endpoint (reserved for future use)
 */
export function convertToSqlV1Format(
  jsonData: unknown,
  _isSpiceAI: boolean = false,
): SqlV1Result {
  // Read in the shapes the endpoints return. Only the checks below are made:
  // a body of any other shape gives the empty result, and a null body throws
  // on its first property read.
  const body = jsonData as SqlJsonBody | Record<string, unknown>[];

  // If it's a plain array (data.spiceai.io with application/json). An array
  // has none of the properties the object formats below are told apart by.
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return {
        schema: { fields: [] },
        data: [],
        row_count: 0,
        execution_time_ms: 0,
      };
    }

    // Infer schema from first row
    const firstRow = body[0];
    const schema = {
      fields: Object.keys(firstRow).map((key) => ({
        name: key,
        data_type: inferDataType(firstRow[key]),
        nullable: true,
        dict_id: 0,
        dict_is_ordered: false,
        metadata: {},
      })),
    };

    return {
      schema,
      data: body,
      row_count: body.length,
      execution_time_ms: 0,
    };
  }

  // Handle Spice Cloud application/json format with schema as array
  if (body.schema && Array.isArray(body.schema)) {
    // Prefer 'data' (SQL v1), fallback to 'rows' (legacy)
    const data = body.data || body.rows;
    if (data) {
      // Convert schema array to fields format
      const fields = body.schema.map((field) => ({
        name: field.name,
        // Bare-array schemas may declare `data_type` directly or legacy `type.name`.
        data_type: fieldDataType(field) ?? 'utf8',
        nullable: true,
        dict_id: 0,
        dict_is_ordered: false,
        metadata: {},
      }));

      return {
        schema: { fields },
        data,
        row_count: data.length,
        execution_time_ms: body.execution_time_ms || 0,
      };
    }
  }

  // If already in SQL v1 format with explicit schema object
  if (body.schema && !Array.isArray(body.schema) && body.schema.fields) {
    const data = body.data || body.rows;
    if (data) {
      return {
        schema: body.schema,
        data: data, // Prefer 'data' (SQL v1), fallback to 'rows' (legacy)
        row_count: body.row_count || data.length,
        execution_time_ms: body.execution_time_ms || 0,
      };
    }
  }

  // Return empty result for any other format
  return {
    schema: { fields: [] },
    data: [],
    row_count: 0,
    execution_time_ms: 0,
  };
}

const INT64_MIN = -(BigInt(1) << BigInt(63));
const INT64_MAX = (BigInt(1) << BigInt(63)) - BigInt(1);
const UINT64_MAX = (BigInt(1) << BigInt(64)) - BigInt(1);

function containsBigInt(value: unknown): boolean {
  if (typeof value === 'bigint' || value instanceof NumericLiteral) return true;
  if (isUnknownArray(value)) return value.some(containsBigInt);
  if (isRecord(value) && !(value instanceof Date)) {
    return Object.values(value).some(containsBigInt);
  }
  return false;
}

/** JSON.stringify that writes `bigint`s as exact (unquoted) integer literals. */
export function stringifyValue(value: unknown): string {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof NumericLiteral) return value.literal;
  if (isUnknownArray(value)) {
    return (
      '[' +
      value
        .map((v) =>
          v === undefined || typeof v === 'function'
            ? 'null'
            : stringifyValue(v),
        )
        .join(',') +
      ']'
    );
  }
  if (isRecord(value) && typeof value.toJSON !== 'function') {
    const parts: string[] = [];
    for (const key of Object.keys(value)) {
      const v = value[key];
      if (v === undefined || typeof v === 'function') continue;
      parts.push(JSON.stringify(key) + ':' + stringifyValue(v));
    }
    return '{' + parts.join(',') + '}';
  }
  return JSON.stringify(value);
}

/**
 * How a column of an HTTP result holding integers outside ±(2^53 - 1) (parsed
 * as `bigint` by {@link parseJsonLossless}) is built:
 * - `int64` / `uint64`: a scalar integer column, typed Int64/UInt64 with every
 *   value widened to `bigint`, the same values the Arrow Flight path returns
 * - `json`: nested (List/Struct) values, kept as exact JSON text
 * - `number`: a column the server declares as a non-integer type (e.g.
 *   Float64), where the value is a double anyway; converted as before
 * - `smallint`: a column declared Int8/16/32 or UInt8/16/32 whose values all
 *   fit, built with that exact Arrow type (values stay `number`s) instead of
 *   Float64, so a column's type matches the Arrow Flight path
 * - `decimal`: a declared Decimal128/Decimal256 column, built as an Arrow
 *   Decimal vector (the unscaled integer with the declared precision and
 *   scale), the same type and values the Arrow Flight path returns
 */
export type Int64ColumnPlan =
  'smallint' | 'int64' | 'uint64' | 'json' | 'number' | 'decimal';

/** Declared non-integer numeric types, where values are doubles anyway. */
export function isNonIntegerNumericDeclared(dataType: unknown): boolean {
  if (typeof dataType === 'string') {
    return /^(?:float|double|decimal|numeric|real)/i.test(dataType.trim());
  }
  return isDecimalDeclared(dataType);
}

/**
 * Decides, once per result, how each column holding unsafe integers is built,
 * so streamed chunks of one result all share one schema. Columns without such
 * values get no plan and are inferred exactly as before.
 */
export function planInt64Columns(
  schema: readonly JsonSchemaField[],
  rows: readonly JsonRow[],
): Map<string, Int64ColumnPlan> {
  const plan = new Map<string, Int64ColumnPlan>();
  schema.forEach((col, idx) => {
    const values = rows.map((row) =>
      Array.isArray(row) ? row[idx] : row?.[col.name],
    );
    // A declared Decimal128/Decimal256 column keeps its exact digits as an
    // Arrow Decimal vector. A value that cannot be represented (malformed, or
    // wider than the declared precision) falls through to the number handling.
    const spec = decimalSpecOf(col.data_type);
    if (spec && decimalColumnConvertible(values, spec)) {
      plan.set(col.name, 'decimal');
      return;
    }
    if (smallIntColumnFits(values, col.data_type)) {
      plan.set(col.name, 'smallint');
      return;
    }
    if (!values.some(containsBigInt)) return;

    const declared = typeof col.data_type === 'string' ? col.data_type : '';
    const declaredNonInteger = isNonIntegerNumericDeclared(col.data_type);
    const scalarIntegers = values.every(
      (v) =>
        v === null ||
        v === undefined ||
        typeof v === 'bigint' ||
        (typeof v === 'number' && Number.isInteger(v)),
    );
    if (!scalarIntegers) {
      // Only unsafe integer leaves the schema does not declare as a
      // non-integer type (Float64, Decimal, ...) need exact JSON text; e.g. a
      // declared List<Float64> or Struct of Float64 stays a number column.
      const nested = values.some(
        (v) =>
          v !== null &&
          typeof v === 'object' &&
          hasUnsafeIntegerLeaf(v, col.data_type),
      );
      plan.set(col.name, nested ? 'json' : 'number');
      return;
    }
    if (declaredNonInteger) {
      // e.g. Float64 / Decimal: not an Int64 column, keep prior behavior.
      plan.set(col.name, 'number');
      return;
    }
    // Range-check every value, not just the unsafe ones, so e.g. -1 next to
    // UInt64 max is not silently wrapped.
    const bigints = values
      .filter((v) => v !== null && v !== undefined)
      .map((v) => BigInt(v as number | bigint));
    const fitsInt64 = bigints.every((v) => v >= INT64_MIN && v <= INT64_MAX);
    const fitsUint64 = bigints.every((v) => v >= 0 && v <= UINT64_MAX);
    const unsignedDeclared = /^u(?:int|big)/i.test(declared.trim());
    if (unsignedDeclared ? fitsUint64 : fitsInt64) {
      plan.set(col.name, unsignedDeclared ? 'uint64' : 'int64');
    } else if (fitsUint64) {
      plan.set(col.name, 'uint64');
    } else {
      // Outside every 64-bit range: keep the exact digits as text.
      plan.set(col.name, 'json');
    }
  });
  return plan;
}

/** A declared small integer type: its Arrow type and value range. */
interface SmallIntInfo {
  type: () => Int8 | Int16 | Int32 | Uint8 | Uint16 | Uint32;
  min: number;
  max: number;
}

const SMALL_INT_TYPES: { [name: string]: SmallIntInfo } = {
  int8: { type: () => new Int8(), min: -128, max: 127 },
  int16: { type: () => new Int16(), min: -32768, max: 32767 },
  int32: { type: () => new Int32(), min: -2147483648, max: 2147483647 },
  uint8: { type: () => new Uint8(), min: 0, max: 255 },
  uint16: { type: () => new Uint16(), min: 0, max: 65535 },
  uint32: { type: () => new Uint32(), min: 0, max: 4294967295 },
};

function smallIntType(dataType: unknown): SmallIntInfo | undefined {
  return typeof dataType === 'string'
    ? SMALL_INT_TYPES[dataType.trim().toLowerCase()]
    : undefined;
}

/** Whether a declared small-integer column holds only values of that type. */
function smallIntColumnFits(
  values: readonly unknown[],
  dataType: unknown,
): boolean {
  const info = smallIntType(dataType);
  if (!info) return false;
  return values.every(
    (v) =>
      v === null ||
      v === undefined ||
      (typeof v === 'number' &&
        Number.isInteger(v) &&
        v >= info.min &&
        v <= info.max),
  );
}

function decimalColumnConvertible(
  values: readonly unknown[],
  spec: DecimalSpec,
): boolean {
  try {
    for (const v of values) {
      if (v !== null && v !== undefined) decimalCellToUnscaled(v, spec);
    }
    return true;
  } catch {
    return false;
  }
}

/** Child data type of a declared List / LargeList / FixedSizeList type. */
function listChildType(dataType: unknown): unknown {
  if (!isRecord(dataType)) return undefined;
  const list = dataType.List ?? dataType.LargeList;
  if (list) return fieldDataType(list);
  if (isUnknownArray(dataType.FixedSizeList)) {
    return fieldDataType(dataType.FixedSizeList[0]);
  }
  return undefined;
}

/** Child fields of a declared Struct type, by name (first match wins). */
function structChildTypes(dataType: unknown): Map<unknown, unknown> | null {
  if (!isRecord(dataType)) return null;
  if (!isUnknownArray(dataType.Struct)) return null;
  const byName = new Map<unknown, unknown>();
  for (const f of dataType.Struct) {
    if (isRecord(f) && f.name != null && !byName.has(f.name)) {
      byName.set(f.name, fieldDataType(f));
    }
  }
  return byName;
}

/**
 * Whether a value holds a `bigint` leaf that is not declared as a
 * non-integer numeric type, i.e. a real unsafe integer.
 */
function hasUnsafeIntegerLeaf(value: unknown, dataType: unknown): boolean {
  if (typeof value === 'bigint' || value instanceof NumericLiteral) {
    return !isNonIntegerNumericDeclared(dataType);
  }
  if (isUnknownArray(value)) {
    const childType = listChildType(dataType);
    return value.some((item) => hasUnsafeIntegerLeaf(item, childType));
  }
  if (isRecord(value) && !(value instanceof Date)) {
    const children = structChildTypes(dataType);
    return Object.keys(value).some((key) =>
      hasUnsafeIntegerLeaf(value[key], children?.get(key)),
    );
  }
  return false;
}

/** Deep copy with every `bigint` turned back into a number. */
function bigintsToNumbers(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof NumericLiteral) return value.valueOf();
  if (!containsBigInt(value)) return value;
  if (isUnknownArray(value)) return value.map(bigintsToNumbers);
  // containsBigInt holds only for a bigint, a NumericLiteral, an array or a
  // non-Date object, so only an object gets here.
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    // Own property even for "__proto__", matching parseJsonLossless.
    Object.defineProperty(out, key, {
      value: bigintsToNumbers(value[key]),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return out;
}

/** A column while a table is built: cell values, or an already typed Vector. */
type Column = unknown[] | Vector;

function buildPlannedColumn(
  plan: Int64ColumnPlan | undefined,
  column: Column,
  dataType?: unknown,
): Column {
  if (plan === undefined) return column;
  if (column instanceof Vector) {
    // Only reached for a column name the schema repeats: its first
    // occurrence already replaced the values with this Vector. A Vector has
    // no .map, so building it again has always failed with this TypeError.
    throw new TypeError('values.map is not a function');
  }
  const values = column;
  switch (plan) {
    case 'smallint':
      return vectorFromArray(
        values.map((v) => (v === undefined ? null : v)),
        (smallIntType(dataType) as SmallIntInfo).type(),
      );
    case 'decimal': {
      const spec = decimalSpecOf(dataType) as DecimalSpec;
      return vectorFromArray(
        values.map((v) =>
          v === null || v === undefined
            ? null
            : unscaledToWords(decimalCellToUnscaled(v, spec), spec.bitWidth),
        ),
        new Decimal(spec.scale, spec.precision, spec.bitWidth),
      );
    }
    case 'number':
      // Every bigint left here is a double anyway (declared non-integer leaf,
      // or a scalar column mixing them with floats): restore plain numbers.
      return values.map(bigintsToNumbers);
    case 'json':
      // Explicitly Utf8, so every chunk of a result (all-null ones included)
      // has the same schema. Strings are quoted JSON so Flight→HTTP sqlJson()
      // can parseJsonLossless every non-null cell.
      return vectorFromArray(
        values.map((v) =>
          v === null || v === undefined ? null : stringifyValue(v),
        ),
        new Utf8(),
      );
    default:
      return vectorFromArray(
        values.map((v) =>
          v === null || v === undefined ? null : BigInt(v as number | bigint),
        ),
        plan === 'uint64' ? new Uint64() : new Int64(),
      );
  }
}

/** tableFromArrays that also accepts already-typed Vector columns. */
function tableFromColumns(columns: { [key: string]: Column }): Table {
  const vectors: { [key: string]: Vector } = {};
  for (const name of Object.keys(columns)) {
    const column = columns[name];
    vectors[name] = column instanceof Vector ? column : vectorFromArray(column);
  }
  return new Table(vectors);
}

/** Properties {@link jsonToArrowTable} attaches to the tables it builds. */
interface JsonArrowTable extends Table {
  /** The HTTP schema the table was built from, for type conversion. */
  _originalSchema?: readonly JsonSchemaField[];
  /** Column names kept as exact JSON text (see {@link Int64ColumnPlan}). */
  [JSON_TEXT_COLUMNS]?: Set<string>;
}

/** Attaches the HTTP schema a table was built from, for type conversion. */
function withOriginalSchema(
  table: Table,
  schema: readonly JsonSchemaField[],
): Table {
  return Object.assign(table, { _originalSchema: schema });
}

/**
 * Converts JSON data to Arrow Table using schema-aware conversion
 */
export function jsonToArrowTable(
  schema: readonly JsonSchemaField[],
  rows: readonly JsonRow[],
  int64Plan: Map<string, Int64ColumnPlan> = planInt64Columns(schema, rows),
): Table {
  const table = buildJsonArrowTable(schema, rows, int64Plan);
  // Columns holding exact JSON text (see Int64ColumnPlan), so consumers such
  // as sqlJson() can restore their nested values.
  return Object.assign(table, {
    [JSON_TEXT_COLUMNS]: new Set(
      [...int64Plan].filter(([, p]) => p === 'json').map(([name]) => name),
    ),
  });
}

/** Table property listing the column names kept as exact JSON text. */
export const JSON_TEXT_COLUMNS = '_jsonTextColumns';

/** Names of the columns of a table from jsonToArrowTable kept as JSON text. */
export function jsonTextColumnsOf(table: Table): Set<string> {
  return (
    (table as JsonArrowTable)?.[JSON_TEXT_COLUMNS] ?? new Set<string>()
  );
}

/**
 * JSON-response schema fields for a table from jsonToArrowTable: columns kept
 * as exact JSON text only for sql() (temporarily Utf8) advertise the server's
 * declared List/Struct/... field again, since sqlJson() restores their nested
 * values. Other fields use `serialize` on the Arrow field.
 */
export function jsonResponseFields(
  table: Table,
  serialize: (field: Field) => JsonResponseField,
): JsonResponseField[] {
  const jsonText = jsonTextColumnsOf(table);
  const original = normalizeSchema((table as JsonArrowTable)?._originalSchema);
  return table.schema.fields.map((field) => {
    if (jsonText.has(field.name)) {
      const declared = original.find((f) => f?.name === field.name);
      const dataType = fieldDataType(declared);
      // A declared type implies a declared field (fieldDataType of none is undefined).
      if (declared && dataType && typeof dataType === 'object') {
        return {
          name: field.name,
          data_type: dataType,
          nullable: declared.nullable ?? true,
          dict_id: declared.dict_id ?? 0,
          dict_is_ordered: declared.dict_is_ordered ?? false,
          metadata: declared.metadata ?? {},
        };
      }
    }
    return serialize(field);
  });
}

/** Declared data type of a schema field (object or legacy array form). */
function fieldDataType(field: unknown): unknown {
  // A missing field, or a primitive (whose properties below are all undefined).
  if (!isRecord(field)) return undefined;
  if (field.data_type !== undefined) return field.data_type;
  // Legacy array-schema fields: { name, type: { name: 'Float64' } }
  if (isRecord(field.type) && field.type.name) {
    return field.type.name;
  }
  if (typeof field.type === 'string') return field.type;
  return undefined;
}

function convertUnsafeInteger(value: unknown, dataType: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof NumericLiteral) {
    // A decimal the server declares exactly, kept as its exact text; any
    // other column gets the double a plain JSON.parse would have produced.
    return isDecimalDeclared(dataType) ? value.literal : value.valueOf();
  }
  if (typeof value === 'bigint') {
    if (isDecimalDeclared(dataType)) {
      // An integer-valued Decimal outside the safe range: exact text.
      return value.toString();
    }
    if (isNonIntegerNumericDeclared(dataType)) {
      return Number(value);
    }
    return value.toString();
  }
  if (isUnknownArray(value)) {
    const childType = listChildType(dataType);
    return value.map((item) => convertUnsafeInteger(item, childType));
  }
  if (isRecord(value)) {
    const byName = structChildTypes(dataType);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      // Own property even for "__proto__", matching parseJsonLossless.
      Object.defineProperty(out, key, {
        value: convertUnsafeInteger(value[key], byName?.get(key)),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

/**
 * Schema-aware normalization of a losslessly parsed HTTP JSON result (unsafe
 * integers as `bigint`): a leaf the server declares as a non-integer type
 * (Float64, Decimal, ...), including nested List/Struct children, keeps a
 * number; any other unsafe integer becomes its exact decimal string. Rows may
 * be arrays or objects; they are updated in place. `fields` may come from a
 * `{fields:[...]}` schema or a bare array schema, and may declare types via
 * `data_type` or legacy `type.name`.
 */
export function normalizeUnsafeIntegers(
  fields: readonly JsonSchemaField[] | null | undefined,
  rows: unknown[],
): unknown[] {
  const normalized = (fields || []).map((f) => ({
    name: f?.name,
    data_type: fieldDataType(f),
  }));
  // O(1) name lookup; set-once so duplicate names keep first-match (.find) behavior.
  const byName = new Map<string, unknown>();
  for (const f of normalized) {
    if (f.name != null && !byName.has(f.name)) {
      byName.set(f.name, f.data_type);
    }
  }
  rows.forEach((row, i) => {
    if (isUnknownArray(row)) {
      rows[i] = row.map((v, idx) =>
        convertUnsafeInteger(v, normalized[idx]?.data_type),
      );
    } else if (isRecord(row)) {
      for (const k of Object.keys(row)) {
        // Own property write so a "__proto__" column name cannot invoke the setter.
        Object.defineProperty(row, k, {
          value: convertUnsafeInteger(row[k], byName.get(k)),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }
  });
  return rows;
}

function buildJsonArrowTable(
  schema: readonly JsonSchemaField[],
  rows: readonly JsonRow[],
  int64Plan: Map<string, Int64ColumnPlan>,
): Table {
  // Handle empty results
  if (rows.length === 0) {
    const columns: { [key: string]: unknown[] } = {};
    schema.forEach((col) => {
      columns[col.name] = [];
    });
    // Attach original schema metadata for type conversion
    return withOriginalSchema(tableFromArrays(columns), schema);
  }

  // Build columns from rows using schema information
  const values: { [key: string]: unknown[] } = {};

  // Initialize empty arrays for each column
  schema.forEach((col) => {
    values[col.name] = [];
  });

  // Populate column arrays from rows
  rows.forEach((row) => {
    if (Array.isArray(row)) {
      // Handle array-based rows
      schema.forEach((col, idx) => {
        values[col.name].push(row[idx]);
      });
    } else {
      // Handle object-based rows
      schema.forEach((col) => {
        const value = row[col.name];
        // Convert undefined to null for Arrow compatibility
        values[col.name].push(value === undefined ? null : value);
      });
    }
  });

  // Keep 64-bit integers exact; other columns are inferred as before. The
  // columns are replaced in place, in the same record.
  const columns: { [key: string]: Column } = values;
  schema.forEach((col) => {
    columns[col.name] = buildPlannedColumn(
      int64Plan.get(col.name),
      columns[col.name],
      col.data_type,
    );
  });

  // Use tableFromArrays - it will infer types from the data
  // Arrow's tableFromArrays can handle most types, but may struggle with:
  // - Empty arrays (can't infer element type)
  // - Mixed-type arrays
  // - Complex nested structures
  try {
    // Attach original schema metadata for type conversion
    return withOriginalSchema(tableFromColumns(columns), schema);
  } catch {
    // If tableFromArrays fails, try converting problematic values
    // Typed 64-bit integer vectors already built are kept as they are.
    const simpleColumns: { [key: string]: Column } = {};

    schema.forEach((col) => {
      const column = columns[col.name];
      if (column instanceof Vector) {
        simpleColumns[col.name] = column;
        return;
      }
      simpleColumns[col.name] = column.map((val) => {
        if (val === null || val === undefined) return null;

        // Handle arrays - keep as-is, Arrow will try to infer the type
        if (isUnknownArray(val)) {
          return val;
        }

        // Stringify objects that aren't Dates
        if (typeof val === 'object' && !(val instanceof Date)) {
          return stringifyValue(val);
        }

        return val;
      });
    });

    // Try again with simplified columns
    try {
      // Attach original schema metadata for type conversion
      return withOriginalSchema(tableFromColumns(simpleColumns), schema);
    } catch {
      // Last resort: convert everything to strings
      const stringColumns: { [key: string]: Column } = {};
      schema.forEach((col) => {
        const column = simpleColumns[col.name];
        if (column instanceof Vector) {
          stringColumns[col.name] = column;
          return;
        }
        stringColumns[col.name] = column.map((val) => {
          if (val === null || val === undefined) return null;
          if (typeof val === 'string') return val;
          return stringifyValue(val);
        });
      });
      // Attach original schema metadata for type conversion
      return withOriginalSchema(tableFromColumns(stringColumns), schema);
    }
  }
}

/**
 * Normalizes schema format to ensure consistent field structure
 */
export function normalizeSchema(schema: unknown): JsonSchemaField[] {
  if (!schema) return [];

  // The elements are the endpoint's schema fields; as before, they are not
  // validated here.

  // If schema has a fields property, use that
  if (isRecord(schema) && schema.fields && isUnknownArray(schema.fields)) {
    return schema.fields as JsonSchemaField[];
  }

  // If schema is already an array, return it
  if (isUnknownArray(schema)) {
    return schema as JsonSchemaField[];
  }

  return [];
}

/**
 * Converts Arrow type to JSON format matching Cloud API schema
 */
function serializeArrowType(type: ArrowDataType): SerializedDataType {
  // Use toString() to reliably identify types across minified/non-minified builds.
  // Each branch below reads the members of the type it identified this way.
  const typeStr = type.toString();
  const typeName = type.constructor.name;

  // Handle Timestamp types: { Timestamp: ['Millisecond', null] }
  // Check for Timestamp in string representation since constructor.name may vary
  if (
    typeStr.startsWith('Timestamp<') ||
    typeName === 'Timestamp_' ||
    typeName === 'Timestamp'
  ) {
    const timestamp = type as Timestamp;
    const unit = timestamp.unit; // 0=Second, 1=Millisecond, 2=Microsecond, 3=Nanosecond
    const unitNames = ['Second', 'Millisecond', 'Microsecond', 'Nanosecond'];
    const unitName = unitNames[unit] || 'Millisecond';
    return { Timestamp: [unitName, timestamp.timezone || null] };
  }

  // Handle Decimal types: { Decimal128: [precision, scale] }, as the runtime
  // declares them (the default string form would be e.g. "Decimal[38e+10]").
  if (typeStr.startsWith('Decimal[')) {
    const decimal = type as Decimal;
    if (
      Number.isInteger(decimal.precision) &&
      Number.isInteger(decimal.scale)
    ) {
      return decimal.bitWidth === 256
        ? { Decimal256: [decimal.precision, decimal.scale] }
        : { Decimal128: [decimal.precision, decimal.scale] };
    }
  }

  // Handle List types: { List: { name: 'item', data_type: ..., nullable: true, dict_id: 0, dict_is_ordered: false, metadata: {} } }
  // Check for List in string representation and presence of children
  if (typeStr.startsWith('List<') || typeName === 'List') {
    const { children } = type as List<DataType>;
    if (children && children.length > 0) {
      const childField = children[0];
      return {
        List: {
          name: childField.name || 'item',
          data_type: serializeArrowType(childField.type),
          nullable: childField.nullable !== false,
          dict_id: 0,
          dict_is_ordered: false,
          metadata: {},
        },
      };
    }
  }

  // Handle Struct types: { Struct: [...fields...] }
  // Check for Struct in string representation and presence of children
  if (typeStr.startsWith('Struct<') || typeName === 'Struct') {
    const { children } = type as Struct<TypeMap>;
    if (children && children.length > 0) {
      return {
        Struct: children.map((child) => ({
          name: child.name,
          data_type: serializeArrowType(child.type),
          nullable: child.nullable !== false,
        })),
      };
    }
  }

  // Handle Map types
  // Check for Map in string representation and presence of children
  if (typeStr.startsWith('Map<') || typeName === 'Map') {
    const map = type as Map_<DataType, DataType>;
    if (map.children && map.children.length > 0) {
      const entries = map.children[0]; // Map has a single child 'entries' struct
      if (entries.type.children && entries.type.children.length === 2) {
        return {
          Map: {
            keys: serializeArrowType(entries.type.children[0].type),
            values: serializeArrowType(entries.type.children[1].type),
            sorted: map.keysSorted || false,
          },
        };
      }
    }
  }

  // For simple types, return the string representation
  // (e.g., "Int64", "Float64", "Utf8", "Bool", etc.)
  return type.toString();
}

/**
 * Serializes an Arrow Field to JSON format matching Cloud API schema
 * Handles complex types like List, Struct, Map, Timestamp recursively
 */
export function serializeArrowField(field: ArrowFieldLike): SerializedField {
  return {
    name: field.name,
    data_type: serializeArrowType(field.type),
    nullable: field.nullable,
    dict_id: 0,
    dict_is_ordered: false,
    metadata: {},
  };
}
