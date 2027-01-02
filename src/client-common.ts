/**
 * Common SpiceClient implementation supporting both Node.js and Browser environments
 */

import { Table, Vector, tableFromIPC } from 'apache-arrow';
import type { HttpTlsFiles, PlatformAdapter } from './platform/types';
import { FlightData, FlightStatus, getIpcMessage } from './flight';
import {
  type SpiceClientConfig,
  type SqlV1JsonResponse,
  type RefreshAccelerationOptions,
  type RefreshAccelerationResponse,
  type NsqlOptions,
  type NsqlResponse,
  type SqlQueryOptions,
  type SqlJsonOptions,
  type QueryParameters,
  type SearchOptions,
  type SearchResponse,
  type ActiveQuery,
  type ActiveQueriesResponse,
  type CancelActiveQueryResponse,
  type ListQueriesOptions,
  type AsyncQuerySummary,
  type ListQueriesResponse,
  type ConnectionDetails,
  type SchemaField,
} from './interfaces';
import {
  AsyncQuery,
  type QueryStatus,
  type QueryStatusResponse,
  type QueryResponse,
  type QueryResultChunk,
} from './async-query';

interface SubmitQueryResponse {
  query_id: string;
  status: QueryStatus;
  error?: { error_code: string; message: string; sql_state?: string };
  status_url: string;
  results_url: string;
}
import type { GrpcFlightClient } from './grpc/client.node';
import {
  jsonToArrowTable,
  planInt64Columns,
  jsonTextColumnsOf,
  jsonResponseFields,
  normalizeUnsafeIntegers,
  stringifyValue,
  convertToSqlV1Format,
  normalizeSchema,
  serializeArrowField,
} from './arrow-utils';
import { normalizeSearchResponse } from './search-utils';
import { parseJsonLossless } from './json-lossless';
import {
  decimalJsValue,
  unscaledToDecimalText,
  wordsToUnscaled,
} from './decimal';
import { Logger } from './logger';
import { Param, ParameterRangeError, isParameterEncodingError } from './param';

// Retry will be imported by the platform-specific entry point
export interface RetryModule {
  FLIGHT_QUERY_MAX_RETRIES: number;
  dontRetry(err: unknown): void;
  retryWithExponentialBackoff<T>(
    operation: () => Promise<T>,
    maxRetries: number,
  ): Promise<T>;
}

/**
 * The parts of an Arrow data type the row conversions read. Arrow's
 * `DataType` subclasses carry `timezone` (Timestamp), `scale` (Decimal) and
 * `children` (List, Struct); a stand-in built from a JSON schema field
 * carries `timezone` only.
 */
interface ArrowTypeLike {
  toString(): string;
  readonly timezone?: string | null;
  readonly scale?: number;
  readonly children?: ArrowFieldLike[];
}

/** An Arrow `Field`, or a stand-in for one, as the row conversions read it. */
interface ArrowFieldLike {
  readonly name: string;
  readonly type: ArrowTypeLike;
}

/**
 * A field of a JSON (`/v1/sql`) schema, as jsonToArrowTable attaches it to a
 * table. `data_type` is Arrow's display string, e.g.
 * `Timestamp(Nanosecond, Some("UTC"))`, or its serde object form.
 */
interface JsonSchemaField {
  readonly name: string;
  readonly data_type?: unknown;
  readonly children?: JsonSchemaField[];
}

/**
 * A field the List/Struct conversion is given: an Arrow field, or a JSON
 * schema field, which has no Arrow `type`.
 */
interface ConvertibleField {
  readonly name: string;
  readonly type?: ArrowTypeLike;
}

/**
 * The parts of an Arrow `Table` this module reads or replaces.
 *
 * apache-arrow declares `toArray()` as `any[]`; its rows are StructRowProxy
 * objects read by column name (plain objects once
 * wrapTableForDecimalConversion has replaced `toArray`). jsonToArrowTable
 * attaches the JSON schema fields a table was built from as `_originalSchema`.
 */
interface ConvertibleTable {
  toArray(): Record<string, unknown>[];
  _originalSchema?: JsonSchemaField[];
}

/** The serde form of a Timestamp data type: `[unit, timezone]`. */
type SerdeTimestamp = [unit: string, timezone: string | null];

/**
 * A `/v1/sql` response body in the SQL v1 JSON format. A legacy body may
 * carry a bare array of fields as `schema`, which reads as having no `fields`.
 */
interface SqlV1Body {
  schema?: SqlV1JsonResponse['schema'];
  data?: unknown[];
  /** Legacy name for `data`. */
  rows?: unknown[];
  row_count?: number;
}

/** A row of a `/v1/sql` JSON body: an object keyed by column, or an array. */
type SqlJsonRow = Record<string, unknown> | unknown[];

function isIterable(value: unknown): value is Iterable<unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, Symbol.iterator) === 'function'
  );
}

/**
 * True for any non-null object, whose properties can then be read by name.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * A value that names itself a Buffer (`type: 'Buffer'`) and has a
 * `toString`, which the HTTP parameters send as base64.
 */
interface BufferLike {
  type: 'Buffer';
  toString(encoding: string): string;
}

function isBufferLike(value: unknown): value is BufferLike {
  return (
    isRecord(value) &&
    typeof value.toString === 'function' &&
    value.type === 'Buffer'
  );
}

const JSON_INTEGER_MIN = -(2n ** 63n);
const JSON_INTEGER_MAX = 2n ** 63n - 1n;

/**
 * Refuses a value a JSON request would have the runtime bind as another one.
 * JSON has no NaN or Infinity: JSON.stringify writes them as `null`, and the
 * runtime would bind NULL in place of the number. The runtime reads a JSON
 * integer outside the Int64 range as a Float64, which rounds it.
 */
function checkJsonNumber(value: unknown, placeholder: string): void {
  const number =
    value instanceof Number || value instanceof BigInt ? value.valueOf() : value;
  const nonFinite = typeof number === 'number' && !Number.isFinite(number);
  const pastInt64 =
    typeof number === 'bigint' &&
    (number < JSON_INTEGER_MIN || number > JSON_INTEGER_MAX);
  if (!nonFinite && !pastInt64) {
    return;
  }
  // A named placeholder is the caller's own text: keep it short and on one line.
  const name = placeholder.slice(0, 64).replace(/\p{Cc}/gu, '?');
  if (nonFinite) {
    throw new ParameterRangeError(
      `Parameter $${name} is ${number}, which a JSON request over HTTP cannot carry; ` +
        'it would be bound as NULL. Arrow Flight binds it as a Float64',
    );
  }
  let text = String(number);
  if (text.length > 64) {
    text = `${text.slice(0, 64)}...`;
  }
  throw new ParameterRangeError(
    `Parameter $${name} is ${text}, outside the Int64 range ` +
      `(${JSON_INTEGER_MIN} to ${JSON_INTEGER_MAX}) that a JSON request over HTTP carries exactly; ` +
      'it would be bound as a rounded Float64. Arrow Flight binds a UInt64 given as Param.uint64',
  );
}

/**
 * Tells `sqlJson`'s options object apart from the headers bag it used to take
 * in the same position. Header values are always strings, so a `signal` that
 * is not a string — or a `headers` key at all — means this is the options
 * object.
 */
function isSqlJsonOptions(
  value?: { [key: string]: string } | SqlJsonOptions,
): value is SqlJsonOptions {
  if (!value) {
    return false;
  }
  if ('headers' in value) {
    return true;
  }
  const signal = (value as SqlJsonOptions).signal;
  return signal !== undefined && typeof signal !== 'string';
}

/** The error a Flight query rejects with when its result cannot be decoded. */
function flightDecodeError(err: unknown): Error {
  return new Error(
    `Could not decode the Arrow Flight result: ${
      err instanceof Error ? err.message : String(err)
    }`,
    { cause: err },
  );
}

/**
 * True when the runtime's truncated `sql_preview` could have come from this
 * query text. The runtime cuts the preview short and marks it with an
 * ellipsis, so an exact match is only available for short statements.
 */
function previewMatches(preview: string, queryText: string): boolean {
  if (!preview) {
    return false;
  }
  if (preview === queryText) {
    return true;
  }
  return preview.endsWith('...') && queryText.startsWith(preview.slice(0, -3));
}

/**
 * Helper function to recursively convert timestamps in nested structures
 */
function convertTimestampsInValue(
  value: unknown,
  field?: JsonSchemaField,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  // Handle arrays (Lists)
  if (Array.isArray(value) && field?.children?.[0]) {
    const childField = field.children[0];
    const childType =
      typeof childField.data_type === 'string' ? childField.data_type : '';

    if (childType.startsWith('Timestamp') || childType.startsWith('Date')) {
      // Parse timezone from data_type string like "Timestamp(Nanosecond, Some("UTC"))"
      const match = childType.match(/Some\("([^"]+)"\)/);
      const hasTimezone = match !== null;

      return value.map((item: unknown) => {
        if (typeof item === 'string') {
          let isoString = item;
          // Remove milliseconds if .000
          isoString = isoString.replace(/\.000Z$/, '');
          isoString = isoString.replace(/\.000$/, '');
          // Add Z back if has timezone, otherwise leave without Z
          if (hasTimezone && !isoString.endsWith('Z')) {
            isoString += 'Z';
          }
          return isoString;
        }
        return item;
      });
    }
  }

  // Handle objects (Structs). `value` is not null here, so isRecord is the
  // `typeof value === 'object'` check.
  if (isRecord(value) && !Array.isArray(value) && field?.children) {
    const converted: Record<string, unknown> = {};
    let hasChanges = false;

    for (const key in value) {
      const childField = field.children.find((f) => f.name === key);
      if (childField) {
        const childType =
          typeof childField.data_type === 'string' ? childField.data_type : '';
        const cell = value[key];

        if (
          (childType.startsWith('Timestamp') || childType.startsWith('Date')) &&
          typeof cell === 'string'
        ) {
          // Parse timezone from data_type string
          const match = childType.match(/Some\("([^"]+)"\)/);
          const hasTimezone = match !== null;

          let isoString = cell;
          // Remove milliseconds if .000
          isoString = isoString.replace(/\.000Z$/, '');
          isoString = isoString.replace(/\.000$/, '');
          // Add Z back if has timezone, otherwise leave without Z
          if (hasTimezone && !isoString.endsWith('Z')) {
            isoString += 'Z';
          }
          converted[key] = isoString;
          hasChanges = true;
        } else {
          converted[key] = value[key];
        }
      } else {
        converted[key] = value[key];
      }
    }

    return hasChanges ? converted : value;
  }

  return value;
}

/**
 * Duck-typed Arrow Vector check: `toArray` and `get` methods and a numeric
 * `length`, which distinguish a Vector from a regular object.
 */
function isVectorLike(value: object): boolean {
  const candidate: { toArray?: unknown; length?: unknown; get?: unknown } =
    value;
  return (
    typeof candidate.toArray === 'function' &&
    typeof candidate.length === 'number' &&
    typeof candidate.get === 'function'
  );
}

/**
 * Helper function to recursively convert Arrow structures to plain JavaScript
 */
function convertArrowValue(value: unknown, field?: ConvertibleField): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  // Handle string timestamps (from JSON responses)
  if (typeof value === 'string' && field?.type) {
    const typeStr = field.type.toString();
    if (typeStr.startsWith('Timestamp') || typeStr.startsWith('Date')) {
      const hasTimezone = field.type.timezone != null;
      let isoString = value;
      // Remove milliseconds if .000
      isoString = isoString.replace(/\.000Z$/, '');
      isoString = isoString.replace(/\.000$/, '');
      // Add Z back if has timezone, otherwise leave without Z
      if (hasTimezone && !isoString.endsWith('Z')) {
        isoString += 'Z';
      }
      return isoString;
    }
  }

  // Handle Date objects - check if field has timezone info
  if (value instanceof Date) {
    const hasTimezone = field?.type?.timezone != null;
    let isoString = value.toISOString();
    // Remove milliseconds if .000
    isoString = isoString.replace(/\.000Z$/, '');
    // Add Z back if has timezone, otherwise leave without Z
    if (hasTimezone) {
      isoString += 'Z';
    }
    return isoString;
  }

  // Check if it's an Arrow Vector (has toArray method and length property)
  // Arrow Vectors have specific characteristics that distinguish them from regular objects
  if (typeof value === 'object' && isVectorLike(value)) {
    // Convert Arrow Vector to JavaScript array. Iterate it rather than call
    // toArray(): for numeric children toArray() returns the raw value
    // buffer, which ignores the null bitmap (a null element would read as 0).
    const arr = Array.from(value as Iterable<unknown>);
    // Pass field.type.children[0] for list element types
    const childField = field?.type?.children?.[0];
    return arr.map((item) => convertArrowValue(item, childField));
  }

  // Handle plain objects recursively (for Struct types)
  // Only convert if it's a plain object, not Date or other built-in types.
  // `value` is not null here, so isRecord is the `typeof` object check.
  if (
    isRecord(value) &&
    value.constructor === Object &&
    !Array.isArray(value)
  ) {
    const converted: Record<string, unknown> = {};
    // Get field mapping for struct children
    const fieldMap = field?.type?.children
      ? new Map(
          field.type.children.map((f): [string, ArrowFieldLike] => [f.name, f]),
        )
      : null;

    for (const key in value) {
      const childField = fieldMap?.get(key);
      converted[key] = convertArrowValue(value[key], childField);
    }
    return converted;
  }

  return value;
}

/**
 * Wraps an Arrow Table to handle type conversions in toArray()
 * - Decimal types: Converts DecimalBigNum objects to numbers
 * - Timestamp types: Converts Date objects to ISO 8601 strings (without Z for timestamps without timezone)
 * - List types: Converts Arrow Vector objects to JavaScript arrays
 */
/**
 * Coerces a `/v1/nsql` payload into the documented {@link NsqlResponse} shape.
 *
 * The runtime omits `schema` entirely when the generated query returned no rows,
 * and a runtime that does not honor the `application/vnd.spiceai.nsql.v1+json`
 * Accept header answers with a bare array of rows. Both are normalized here so
 * callers can always read `sql`, `data`, `schema.fields` and `row_count`.
 */
function normalizeNsqlResponse(payload: unknown): NsqlResponse {
  if (Array.isArray(payload)) {
    return {
      row_count: payload.length,
      schema: { fields: [] },
      data: payload,
      sql: '',
    };
  }

  const result = (payload ?? {}) as Partial<NsqlResponse>;
  const data = result.data ?? [];

  return {
    row_count: result.row_count ?? data.length,
    schema: { fields: result.schema?.fields ?? [] },
    data,
    sql: result.sql ?? '',
  };
}

/**
 * Explains why a `/v1/status` entry is not a {@link ConnectionDetails}, or
 * returns `undefined` when it is one.
 */
function describeMalformedConnection(entry: unknown): string | undefined {
  if (entry === null) {
    return 'is null';
  }
  if (Array.isArray(entry)) {
    return 'is array';
  }
  if (typeof entry !== 'object') {
    return `is ${typeof entry}`;
  }
  const fields = entry as Record<string, unknown>;
  for (const field of ['name', 'endpoint', 'status'] as const) {
    if (typeof fields[field] !== 'string') {
      return `has no string '${field}'`;
    }
  }
  return undefined;
}

/**
 * An Arrow decimal cell: a DecimalBigNum, which holds the decimal's unscaled
 * value as 32-bit words and prints it with `toString()`.
 */
interface DecimalBigNum extends ArrayLike<number> {
  toString(): string;
}

function isDecimalBigNum(value: unknown): value is DecimalBigNum {
  return (
    value !== null &&
    value !== undefined &&
    value.constructor?.name === 'DecimalBigNum'
  );
}

/**
 * JSON-friendly value of an Arrow decimal: a number when a double holds it
 * exactly, otherwise its exact decimal text (so digits are never rounded).
 */
function decimalToJsValue(
  value: DecimalBigNum,
  scale: number,
): number | string {
  return decimalJsValue(unscaledToDecimalText(wordsToUnscaled(value), scale));
}

function wrapTableForDecimalConversion(table: Table): Table {
  const target: ConvertibleTable = table;
  const originalToArray = target.toArray.bind(target);

  // Override toArray to convert special types
  target.toArray = function () {
    const rows = originalToArray();

    // Use original schema if available (from jsonToArrowTable)
    const originalSchema = target._originalSchema;

    // Arrow fields, as the conversions below read them
    const arrowFields: ArrowFieldLike[] = table.schema.fields;

    // Check which fields need conversion
    const decimalFields = arrowFields.filter((f) =>
      f.type.toString().startsWith('Decimal'),
    );

    // For timestamp fields, use original schema metadata if available
    let timestampFields: ArrowFieldLike[];
    if (originalSchema && Array.isArray(originalSchema)) {
      timestampFields = originalSchema
        .filter((f): f is JsonSchemaField & { readonly data_type: string } => {
          const dataType = typeof f.data_type === 'string' ? f.data_type : '';
          return (
            dataType.startsWith('Timestamp') || dataType.startsWith('Date')
          );
        })
        .map((f) => {
          // Parse timezone from data_type string like "Timestamp(Nanosecond, Some("UTC"))"
          const dataType = f.data_type;
          let timezone: string | null = null;
          if (typeof dataType === 'string') {
            const match = dataType.match(/Some\("([^"]+)"\)/);
            if (match) {
              timezone = match[1];
            }
          }
          return {
            name: f.name,
            type: {
              toString: () => f.data_type,
              timezone: timezone,
            },
          };
        });
    } else {
      timestampFields = arrowFields.filter(
        (f) =>
          f.type.toString().startsWith('Timestamp') ||
          f.type.toString().startsWith('Date'),
      );
    }

    // For list/struct fields, use original schema if available
    let listFields: ConvertibleField[];
    let structFields: ConvertibleField[];

    if (originalSchema && Array.isArray(originalSchema)) {
      listFields = originalSchema.filter((f) => {
        const dataType = typeof f.data_type === 'string' ? f.data_type : '';
        return dataType === 'List' || dataType.startsWith('List<');
      });
      structFields = originalSchema.filter((f) => {
        const dataType = typeof f.data_type === 'string' ? f.data_type : '';
        return dataType === 'Struct' || dataType.startsWith('Struct<');
      });
    } else {
      listFields = arrowFields.filter(
        (f) =>
          f.type.toString().startsWith('List<') || f.type.toString() === 'List',
      );
      structFields = arrowFields.filter(
        (f) =>
          f.type.toString().startsWith('Struct<') ||
          f.type.toString() === 'Struct',
      );
    }

    // If no special fields, return rows as-is to avoid unnecessary processing
    if (
      decimalFields.length === 0 &&
      timestampFields.length === 0 &&
      listFields.length === 0 &&
      structFields.length === 0
    ) {
      return rows;
    }

    // Process rows only if we have fields that need conversion
    return rows.map((row) => {
      let hasConversions = false;
      let convertedRow = row;

      // Only create a new row object if we actually need to convert something
      const ensureConvertedRow = () => {
        if (!hasConversions) {
          convertedRow = { ...row };
          hasConversions = true;
        }
      };

      // Convert decimal values
      for (const field of decimalFields) {
        const value = row[field.name];
        if (isDecimalBigNum(value)) {
          ensureConvertedRow();
          try {
            convertedRow[field.name] = decimalToJsValue(
              value,
              field.type.scale || 0,
            );
          } catch {
            convertedRow[field.name] = value.toString();
          }
        }
      }

      // Convert timestamp/date values to ISO 8601 strings
      for (const field of timestampFields) {
        const value = row[field.name];
        if (value !== null && value !== undefined) {
          const hasTimezone = field.type.timezone != null;
          if (value instanceof Date) {
            ensureConvertedRow();
            let isoString = value.toISOString();
            // Remove milliseconds if .000
            isoString = isoString.replace(/\.000Z$/, '');
            // Add Z back if has timezone and doesn't already have it
            if (hasTimezone && !isoString.endsWith('Z')) {
              isoString += 'Z';
            }
            convertedRow[field.name] = isoString;
          } else if (typeof value === 'number') {
            ensureConvertedRow();
            // Handle numeric timestamps
            const date = new Date(value);
            let isoString = date.toISOString();
            // Remove milliseconds if .000
            isoString = isoString.replace(/\.000Z$/, '');
            // Add Z back if has timezone and doesn't already have it
            if (hasTimezone && !isoString.endsWith('Z')) {
              isoString += 'Z';
            }
            convertedRow[field.name] = isoString;
          } else if (typeof value === 'string') {
            ensureConvertedRow();
            // Handle string timestamps (from JSON responses)
            let isoString = value;
            // Remove milliseconds if .000
            isoString = isoString.replace(/\.000Z$/, '');
            isoString = isoString.replace(/\.000$/, '');
            // Add Z back if has timezone, otherwise leave without Z
            if (hasTimezone && !isoString.endsWith('Z')) {
              isoString += 'Z';
            }
            convertedRow[field.name] = isoString;
          }
        }
      }

      // Convert List/Struct fields (Arrow Vectors to JavaScript arrays/objects)
      for (const field of listFields.concat(structFields)) {
        const value = row[field.name];
        if (value !== null && value !== undefined) {
          // Find corresponding field in original schema
          const originalField = originalSchema?.find(
            (f) => f.name === field.name,
          );

          // If value is a JSON string, parse it first, convert timestamps, then stringify back
          if (typeof value === 'string') {
            try {
              // Lossless parse/serialize: Int64 values kept as JSON text
              // must not be rounded by this round trip.
              const parsed: unknown = parseJsonLossless(value);
              const converted = convertTimestampsInValue(parsed, originalField);
              // Always update if we successfully parsed and converted
              const shouldUpdate =
                stringifyValue(converted) !== stringifyValue(parsed);
              if (shouldUpdate) {
                ensureConvertedRow();
                convertedRow[field.name] = stringifyValue(converted);
              }
            } catch {
              // Not valid JSON, keep as-is
            }
          } else if (
            typeof value === 'object' &&
            (Array.isArray(value) ||
              value.constructor === Object ||
              value.constructor?.name === 'StructRow')
          ) {
            // If value is already an object/array (not stringified), convert it directly
            const converted = convertTimestampsInValue(value, originalField);
            const shouldUpdate =
              JSON.stringify(converted) !== JSON.stringify(value);
            if (shouldUpdate) {
              ensureConvertedRow();
              convertedRow[field.name] = converted;
            }
          } else {
            const converted = convertArrowValue(value, field);
            // Only update if conversion actually changed the value
            if (converted !== value) {
              ensureConvertedRow();
              convertedRow[field.name] = converted;
            }
          }
        }
      }

      return convertedRow;
    });
  };

  return table;
}
export class SpiceClient {
  private _apiKey?: string;
  private _flightUrl: string;
  private _httpUrl: string;
  private _userAgent: string;
  private _flightTlsEnabled: boolean = true;
  private _tlsClientCertFile?: string;
  private _tlsClientKeyFile?: string;
  private _tlsRootCertFile?: string;
  private _flightFlowControlWindow?: number;
  private _flightChannelOptions?: { [key: string]: string | number };
  private _httpTls?: HttpTlsFiles;
  private _maxRetries: number;
  private _customHeaders?: { [key: string]: string };
  private _platform: PlatformAdapter;
  private _grpcClient: GrpcFlightClient | null = null;
  private _retry: RetryModule;
  private _isSpiceCloud: boolean = false;
  private _flightOnly: boolean = false;
  private _httpOnly: boolean = false;
  private _logger: Logger;

  // Default Spice Cloud endpoints
  private static readonly DEFAULT_CLOUD_HTTP = 'https://data.spiceai.io';
  private static readonly DEFAULT_CLOUD_FLIGHT = 'flight.spiceai.io:443';

  // Default local runtime endpoints
  private static readonly DEFAULT_LOCAL_HTTP = 'http://127.0.0.1:8090';
  private static readonly DEFAULT_LOCAL_FLIGHT = '127.0.0.1:50051';

  // The hostnames of the two Spice Cloud endpoints above, each the only host
  // whose counterpart this client can name. A broader `*.spiceai.io` match
  // would pair, say, a staging Flight host with the production HTTP endpoint.
  private static readonly CLOUD_HTTP_HOSTNAME = 'data.spiceai.io';
  private static readonly CLOUD_FLIGHT_HOSTNAME = 'flight.spiceai.io';

  // The local runtime's default port per protocol, used to pair a local
  // endpoint with its counterpart on the same host.
  private static readonly LOCAL_HTTP_PORT = 8090;
  private static readonly LOCAL_FLIGHT_PORT = 50051;

  /**
   * The hostname of a Flight address, which is `host:port` and may carry a
   * scheme (`grpc://`, `grpc+tls://`) or gRPC's `dns:` name-resolver prefix,
   * so it cannot go through `URL` as a whole.
   *
   * A Flight target is the whole address and nothing else, so both patterns
   * are anchored at each end: an address this function does not recognise
   * returns the empty string, which pairs with nothing. Reading a hostname out
   * of the front and ignoring the rest would let `flight.spiceai.io:443@host`
   * or `[flight.spiceai.io]host:443` be paired as if it were Spice Cloud.
   */
  private static flightHostname(flightUrl: string): string {
    const address = flightUrl
      // `dns:host:port` and `dns://authority/host:port` name the same host as
      // `host:port`. It is the only gRPC resolver prefix that names a host the
      // HTTP API could share — `unix:` has none, and `ipv4:`/`ipv6:`/`xds:`
      // name an address list or a control plane — so it is the only one read.
      .replace(/^dns:(?:\/\/[^/]*\/)?/i, '')
      .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');

    // A bracketed IPv6 literal, put through `urlHostname` — the same
    // normaliser the HTTP side uses, so the two directions agree on when two
    // spellings are the same host.
    const bracketed = /^\[([0-9A-Fa-f:.]+)\](?::\d+)?$/.exec(address);
    if (bracketed) {
      return SpiceClient.urlHostname(`http://[${bracketed[1]}]`) ?? '';
    }

    // Otherwise a host carrying none of the characters that would make the
    // address something other than a plain `host[:port]`.
    const plain = /^([^[\]:/@?#]+)(?::\d+)?$/.exec(address);
    return plain ? plain[1].toLowerCase() : '';
  }

  /**
   * The hostname `URL` resolves for an HTTP address, with the brackets taken
   * off an IPv6 literal, or `undefined` when it is not a URL at all. `URL`
   * lower-cases, applies IDNA and collapses an IPv6 literal to its canonical
   * spelling, so this is what decides whether two addresses name one host.
   */
  private static urlHostname(url: string): string | undefined {
    try {
      return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    } catch {
      return undefined;
    }
  }

  private static isLocalHostname(hostname: string): boolean {
    return (
      hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
    );
  }

  /**
   * A hostname as it appears in a `host:port` address: an IPv6 literal is
   * bracketed so its own colons are not read as the port separator, which is
   * what keeps a paired local endpoint on the address family it was given.
   */
  private static asAddressHost(hostname: string): string {
    return hostname.includes(':') ? `[${hostname}]` : hostname;
  }

  /**
   * The HTTP endpoint belonging with a Flight endpoint.
   *
   * The runtime serves Flight and the `/v1/*` HTTP API as one deployment, so a
   * client told where to send queries has to send its health checks, dataset
   * refreshes, search and NSQL calls to the same runtime. Only the local
   * runtime and Spice Cloud have a counterpart this client can name; any other
   * Flight address may serve its HTTP API on another host or port, and
   * inventing one would swap a wrong endpoint for a different wrong endpoint.
   */
  private static pairedHttpUrlFor(flightUrl: string): string | undefined {
    const hostname = SpiceClient.flightHostname(flightUrl);

    if (hostname === SpiceClient.CLOUD_FLIGHT_HOSTNAME) {
      return SpiceClient.DEFAULT_CLOUD_HTTP;
    }
    if (SpiceClient.isLocalHostname(hostname)) {
      return `http://${SpiceClient.asAddressHost(hostname)}:${SpiceClient.LOCAL_HTTP_PORT}`;
    }
    return undefined;
  }

  private static withoutTrailingSlashes(url: string): string {
    let end = url.length;
    while (end > 0 && url[end - 1] === '/') {
      end--;
    }
    return url.slice(0, end);
  }

  /** The Flight endpoint belonging with an HTTP endpoint. */
  private static pairedFlightUrlFor(httpUrl: string): string | undefined {
    const hostname = SpiceClient.urlHostname(httpUrl);
    if (hostname === undefined) {
      return undefined;
    }

    if (hostname === SpiceClient.CLOUD_HTTP_HOSTNAME) {
      return SpiceClient.DEFAULT_CLOUD_FLIGHT;
    }
    if (SpiceClient.isLocalHostname(hostname)) {
      return `${SpiceClient.asAddressHost(hostname)}:${SpiceClient.LOCAL_FLIGHT_PORT}`;
    }
    return undefined;
  }

  public constructor(
    params: string | SpiceClientConfig = {},
    platform: PlatformAdapter,
    retry: RetryModule,
    GrpcClientClass?: typeof GrpcFlightClient,
  ) {
    this._retry = retry;
    this._maxRetries = retry.FLIGHT_QUERY_MAX_RETRIES;
    this._platform = platform;

    // support legacy constructor with api_key as first argument
    if (typeof params === 'string') {
      this._apiKey = params;
      this._httpUrl = SpiceClient.DEFAULT_CLOUD_HTTP;
      this._flightUrl = SpiceClient.DEFAULT_CLOUD_FLIGHT;
      this._userAgent = platform.getUserAgent();
      this._flightOnly = false;
      this._logger = new Logger(true); // Default: logging enabled
    } else {
      const {
        apiKey,
        httpUrl,
        flightUrl,
        flightTlsEnabled,
        userAgent,
        customHeaders,
        flightOnly,
        httpOnly,
        logging,
        tlsClientCertFile,
        tlsClientKeyFile,
        tlsRootCertFile,
        flightFlowControlWindow,
        flightChannelOptions,
      } = params;

      // Initialize logger (default: enabled)
      this._logger = new Logger(logging !== false);

      this._apiKey = apiKey;
      this._flightOnly = flightOnly || false;
      this._httpOnly = httpOnly || false;

      // Validate mutually exclusive options
      if (this._flightOnly && this._httpOnly) {
        throw new Error('flightOnly and httpOnly cannot both be true');
      }

      // A blank endpoint is a configuration mistake, usually an unset
      // environment variable, not a request for the default. Read as unset it
      // would, with an API key, resolve both endpoints to Spice Cloud.
      if (flightUrl !== undefined && flightUrl.trim() === '') {
        throw new Error(
          'flightUrl was given as an empty string. Pass a `host:port` address, or omit the option to use the default.',
        );
      }
      if (httpUrl !== undefined && httpUrl.trim() === '') {
        throw new Error(
          'httpUrl was given as an empty string. Pass a URL such as `http://127.0.0.1:8090`, or omit the option to use the default.',
        );
      }

      // With neither endpoint named, an API key means Spice Cloud. With one of
      // the two named, the other follows it, so both halves of the client
      // address the same runtime — see pairedHttpUrlFor / pairedFlightUrlFor.
      const isCloudMode = apiKey && !httpUrl && !flightUrl;
      const fallbackHttpUrl = isCloudMode
        ? SpiceClient.DEFAULT_CLOUD_HTTP
        : SpiceClient.DEFAULT_LOCAL_HTTP;
      const fallbackFlightUrl = isCloudMode
        ? SpiceClient.DEFAULT_CLOUD_FLIGHT
        : SpiceClient.DEFAULT_LOCAL_FLIGHT;

      this._httpUrl = SpiceClient.withoutTrailingSlashes(
        httpUrl ||
          (flightUrl ? SpiceClient.pairedHttpUrlFor(flightUrl) : undefined) ||
          fallbackHttpUrl,
      );
      this._flightUrl =
        flightUrl ||
        (httpUrl ? SpiceClient.pairedFlightUrlFor(httpUrl) : undefined) ||
        fallbackFlightUrl;

      // More explicit TLS check to avoid false positives
      const isLocalhost =
        this._flightUrl.startsWith('127.0.0.1:') ||
        this._flightUrl === '127.0.0.1' ||
        this._flightUrl.startsWith('localhost:') ||
        this._flightUrl === 'localhost' ||
        this._flightUrl.startsWith('[::1]:') ||
        this._flightUrl === '[::1]';

      this._flightTlsEnabled =
        flightTlsEnabled !== undefined ? flightTlsEnabled : !isLocalhost;

      // Prepend the user-supplied user agent (if any) with the default user agent
      this._userAgent = userAgent
        ? `${userAgent} ${platform.getUserAgent()}`
        : platform.getUserAgent();
      this._customHeaders = customHeaders;
      this._tlsClientCertFile = tlsClientCertFile;
      this._tlsClientKeyFile = tlsClientKeyFile;
      this._tlsRootCertFile = tlsRootCertFile;
      this._flightFlowControlWindow = flightFlowControlWindow;
      this._flightChannelOptions = flightChannelOptions;
      if (tlsRootCertFile || tlsClientCertFile || tlsClientKeyFile) {
        this._httpTls = {
          rootCertFile: tlsRootCertFile,
          clientCertFile: tlsClientCertFile,
          clientKeyFile: tlsClientKeyFile,
        };
      }
    }

    // Determine if this is Spice Cloud endpoint (compute once)
    try {
      const url = new URL(this._httpUrl);
      const hostname = url.hostname.toLowerCase();
      this._isSpiceCloud = hostname.endsWith('.spiceai.io');
    } catch {
      this._isSpiceCloud = false;
    }

    // Initialize gRPC client if platform supports it and not in httpOnly mode
    if (platform.supportsGrpc() && GrpcClientClass && !this._httpOnly) {
      this._grpcClient = new GrpcClientClass(
        this._apiKey,
        this._flightUrl,
        this._userAgent,
        this._flightTlsEnabled,
        this._logger,
        this._tlsClientCertFile,
        this._tlsClientKeyFile,
        this._tlsRootCertFile,
        {
          flowControlWindow: this._flightFlowControlWindow,
          channelOptions: this._flightChannelOptions,
        },
      );
    }

    // Log runtime configuration
    this.logConfiguration();
  }

  private logConfiguration(): void {
    // Only log in development/debug mode (not in production, unless SPICE_DEBUG is set)
    const isProduction = process.env.NODE_ENV === 'production';
    const isDebugEnabled = process.env.SPICE_DEBUG === 'true';

    if (isProduction && !isDebugEnabled) {
      return;
    }

    const platformName = this._platform.getPlatformName();
    const supportsGrpc = this._platform.supportsGrpc();

    // Determine transport mode
    let transportMode: string;
    if (this._httpOnly) {
      transportMode = 'HTTP only (httpOnly mode)';
    } else if (supportsGrpc && this._grpcClient) {
      const protocols: string[] = [];
      protocols.push('Arrow Flight');
      if (!this._flightOnly) protocols.push('HTTP');

      transportMode = protocols.join(' → ');
    } else if (supportsGrpc && !this._grpcClient) {
      transportMode = 'HTTP only (Flight client not initialized)';
    } else {
      transportMode = 'HTTP only';
    }

    // Determine endpoint (use cached value)
    const endpoint = this._isSpiceCloud
      ? `Spice Cloud (${new URL(this._httpUrl).hostname})`
      : this._httpUrl;

    // Build configuration message
    const configLines = [
      `🌶️  Spice.js initialized`,
      `   Platform: ${platformName}`,
      `   Transport: ${transportMode}`,
      `   Endpoint: ${endpoint}`,
    ];

    if (this._grpcClient && this._flightUrl) {
      configLines.push(
        `   Flight URL: ${this._flightUrl}${
          this._flightTlsEnabled ? ' (TLS)' : ''
        }`,
      );
    }

    if (this._apiKey) {
      configLines.push(`   Auth: API Key configured`);
    }

    if (this._customHeaders && Object.keys(this._customHeaders).length > 0) {
      configLines.push(
        `   Custom Headers: ${
          Object.keys(this._customHeaders).length
        } header(s)`,
      );
    }

    this._logger.debug(configLines.join('\n'));
  }

  /**
   * Extracts the value from a Param object or returns the value directly
   */
  private extractParamValue(val: unknown): unknown {
    // Handle Param objects
    if (val instanceof Param) {
      return val.value;
    }
    // Handle legacy Param-like objects
    if (val && typeof val === 'object' && 'value' in val && 'type' in val) {
      return val.value;
    }
    return val;
  }

  /**
   * Converts parameters for HTTP endpoint format
   */
  private convertParametersForHttp(
    parameters?: QueryParameters,
  ): unknown[] | Record<string, unknown> {
    if (!parameters) {
      return [];
    }

    if (Array.isArray(parameters)) {
      // Positional parameters - convert to simple array
      return parameters.map((val, index) => {
        const extractedVal = this.extractParamValue(val);
        checkJsonNumber(extractedVal, String(index + 1));
        if (extractedVal === null) return null;
        if (extractedVal instanceof Date) return extractedVal.toISOString();
        // bigint stays a bigint so it serializes as an exact JSON integer (Int64),
        // matching Flight, instead of a string the runtime would bind as Utf8.
        // Check if it's a Buffer-like object (has toString method and type property)
        if (isBufferLike(extractedVal)) {
          return extractedVal.toString('base64');
        }
        return extractedVal;
      });
    } else {
      // Named parameters - the runtime expects a plain JSON object map
      // ({"name": value}); nested objects such as [{name, value}] are rejected
      const converted: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(parameters)) {
        const extractedValue = this.extractParamValue(value);
        checkJsonNumber(extractedValue, name);
        // JSON.stringify drops a key whose value is undefined, and the runtime
        // then finds no value for the placeholder. Send NULL, as Flight does.
        let serializedValue: unknown = extractedValue ?? null;
        if (extractedValue instanceof Date)
          serializedValue = extractedValue.toISOString();
        else if (isBufferLike(extractedValue)) {
          serializedValue = extractedValue.toString('base64');
        }
        converted[name] = serializedValue;
      }
      return converted;
    }
  }

  private async doQueryRequest(
    queryText: string,
    parameters?: QueryParameters,
    onData?: (data: Table) => void,
    headers?: { [key: string]: string },
    signal?: AbortSignal,
  ): Promise<Table> {
    // Transport hierarchy:
    // 1. Try gRPC Flight SQL (custom proto with parameter substitution)
    // 2. Fallback to HTTP

    // Try gRPC Flight SQL if available
    if (this._grpcClient) {
      const useGrpc = await this._grpcClient.ensureInitialized();
      if (useGrpc) {
        // Track whether any chunk has reached the caller's callback — once it
        // has, falling back to HTTP would deliver duplicate data
        let dataSent = false;
        const trackingOnData = onData
          ? (table: Table) => {
              dataSent = true;
              onData(table);
            }
          : undefined;

        try {
          return await this.doGrpcQueryRequest(
            queryText,
            parameters,
            trackingOnData,
            headers,
            signal,
          );
        } catch (error) {
          // An abort is the caller's decision, not a transport failure —
          // falling back here would re-run the query they just cancelled.
          if (this._flightOnly || dataSent || signal?.aborted) {
            throw toFlightAuthError(error) ?? error;
          }
          // An auth failure would fail the same way over HTTP (or worse, hide a
          // misconfigured key), so surface it instead of silently falling back.
          const authError = toFlightAuthError(error);
          if (authError) {
            throw authError;
          }
          // HTTP sends parameters as JSON with no declared type, so it would
          // run the query with a value the caller's type cannot hold.
          if (isParameterEncodingError(error)) {
            throw error;
          }
          this._logger.warn(
            `[spice.js] Arrow Flight query failed, falling back to HTTP: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          return this.doHttpQueryRequest(
            queryText,
            parameters,
            onData,
            headers,
            signal,
          );
        }
      }

      // If flightOnly mode is enabled and gRPC failed, throw error
      if (this._flightOnly) {
        throw new Error(
          'Arrow Flight connection failed and flightOnly mode is enabled. Cannot fallback to HTTP.',
        );
      }
    }

    // If flightOnly mode is enabled but no Flight client available, throw error
    if (this._flightOnly) {
      throw new Error(
        'flightOnly mode is enabled but Arrow Flight client is not available on this platform',
      );
    }

    // Fallback to HTTP
    signal?.throwIfAborted();
    return this.doHttpQueryRequest(
      queryText,
      parameters,
      onData,
      headers,
      signal,
    );
  }

  private async doGrpcQueryRequest(
    queryText: string,
    parameters?: QueryParameters,
    onData?: (data: Table) => void,
    headers?: { [key: string]: string },
    signal?: AbortSignal,
  ): Promise<Table> {
    if (!this._grpcClient) {
      throw new Error('gRPC client not initialized');
    }

    signal?.throwIfAborted();

    const resultStream = await this._grpcClient.executeQuery(
      queryText,
      parameters,
      headers,
      signal,
    );

    // indicates that data has been partially or fully sent
    let isDataAlreadySent = false;

    let schema: Buffer | undefined;
    const chunks: Buffer[] = [];

    return new Promise((resolve, reject) => {
      // Cancelling makes the call emit CANCELLED. Reject with the caller's
      // own abort reason instead — the DOM convention for an abortable API —
      // and settle as soon as the abort fires rather than waiting for gRPC.
      let aborted = false;
      let stopListening = () => {};

      if (signal) {
        const abortSignal = signal;
        const onAbort = () => {
          aborted = true;
          stopListening();
          // Stop reading, then ask the runtime to stop executing. Dropping
          // the stream alone leaves the query running server-side.
          (resultStream as { cancel?: () => void }).cancel?.();
          void this.cancelFlightQuery(queryText);
          // The DOM convention is to reject with the signal's reason
          // verbatim, and a caller may abort with any value at all.
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          reject(abortSignal.reason);
        };
        abortSignal.addEventListener('abort', onAbort, { once: true });
        // `{ once: true }` alone leaks the listener on the success path, and
        // a caller's long-lived signal keeps it alive.
        stopListening = () => abortSignal.removeEventListener('abort', onAbort);
      }

      // An error thrown inside a stream listener reaches no caller: it
      // becomes an uncaught exception. Reject with it instead, and stop
      // reading results nobody is consuming any more.
      let abandoned = false;
      const abandon = (err: unknown) => {
        abandoned = true;
        aborted = true;
        stopListening();
        (resultStream as { cancel?: () => void }).cancel?.();
        // Whatever the error looks like, running the query again would hand
        // the callback the same data twice. A primitive is never retried.
        if (
          (typeof err === 'object' && err !== null) ||
          typeof err === 'function'
        ) {
          this._retry.dontRetry(err);
        }
        // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
        reject(err);
      };

      resultStream.on('data', (response: FlightData) => {
        if (abandoned) {
          return;
        }
        try {
          const ipcMessage = getIpcMessage(response);
          chunks.push(ipcMessage);
          if (!schema) {
            schema = ipcMessage;
          } else if (onData) {
            isDataAlreadySent = true;
            let chunkTable: Table;
            try {
              chunkTable = wrapTableForDecimalConversion(
                tableFromIPC([schema, ipcMessage]),
              );
            } catch (err) {
              abandon(flightDecodeError(err));
              return;
            }
            onData(chunkTable);
          }
        } catch (err) {
          abandon(err);
        }
      });

      resultStream.on('status', (_response: FlightStatus) => {
        stopListening();
        if (aborted) {
          return;
        }
        // Thrown from this listener, a decoding failure would reach no caller.
        try {
          resolve(wrapTableForDecimalConversion(tableFromIPC(chunks)));
        } catch (err) {
          reject(flightDecodeError(err));
        }
      });

      // A gRPC call stream emits 'error' with a ServiceError, an Error
      // carrying the status code the retry policy reads.
      resultStream.on('error', (err: Error) => {
        stopListening();
        if (aborted) {
          return;
        }
        if (isDataAlreadySent) {
          this._retry.dontRetry(err);
        }
        reject(err);
      });
    });
  }

  /**
   * Ask the runtime to stop a Flight query this client started.
   *
   * Flight hands the caller no query id — the ticket carries a trace id and
   * the SQL, and neither the FlightInfo nor the stream metadata carries the
   * `query_id` that the cancel endpoint takes — so the query has to be found
   * in the active list by its statement. Only an unambiguous match is
   * cancelled: if two running Flight queries could be this one, both are left
   * alone rather than risk stopping the wrong caller's work.
   *
   * Best-effort by design. The caller's promise has already rejected with
   * their abort reason, so nothing here is allowed to throw or delay them.
   */
  private async cancelFlightQuery(queryText: string): Promise<void> {
    try {
      const candidates = (await this.listActiveQueries()).filter(
        (query) =>
          query.protocol === 'flight' &&
          previewMatches(query.sql_preview, queryText),
      );

      if (candidates.length !== 1) {
        this._logger.debug(
          `[spice.js] not cancelling Flight query server-side: ${candidates.length} active queries match the statement`,
        );
        return;
      }

      await this.cancelActiveQuery(candidates[0].query_id);
    } catch (error) {
      this._logger.debug(
        `[spice.js] server-side cancel of aborted Flight query failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async doHttpQueryRequest(
    queryText: string,
    parameters?: QueryParameters,
    onData?: (data: Table) => void,
    headers?: { [key: string]: string },
    signal?: AbortSignal,
  ): Promise<Table> {
    // Ask for the SQL v1 JSON format on every endpoint: it carries the result
    // schema, so decimal and integer columns keep their declared types. A
    // runtime that does not honor the header answers with a plain JSON array,
    // which is still parsed (with types inferred from the values).
    const acceptHeader = 'application/vnd.spiceai.sql.v1+json';

    const httpParameters = this.convertParametersForHttp(parameters);

    // Parameterless queries are sent as raw SQL text — the format every
    // endpoint accepts. Parameterized queries use the JSON envelope
    // ({sql, parameters}) with Content-Type application/json, which both
    // the OSS runtime and Spice Cloud bind correctly.
    const hasHttpParameters = Array.isArray(httpParameters)
      ? httpParameters.length > 0
      : Object.keys(httpParameters).length > 0;

    let requestBody: string;
    let contentType: string;
    if (!hasHttpParameters) {
      requestBody = queryText;
      contentType = 'text/plain';
    } else {
      requestBody = stringifyWithBigInt({
        sql: queryText,
        parameters: httpParameters,
      });
      contentType = 'application/json';
    }

    // Custom headers merge first — the computed Content-Type/Accept always
    // win, because the SDK picks the body format (raw SQL vs JSON envelope)
    // and parses the response according to these values; a caller override
    // would desync the headers from the body.
    const requestHeaders: { [key: string]: string } = {
      ...headers,
      'Content-Type': contentType,
      Accept: acceptHeader,
    };

    const response = await this.fetchInternal(
      'POST',
      '/v1/sql',
      undefined,
      requestBody,
      requestHeaders,
      signal,
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `HTTP query failed with status ${response.status}: ${errorText}`,
      );
    }

    const body = await response.text();

    // Try to parse as newline-delimited JSON (streaming)
    const lines = body
      .trim()
      .split('\n')
      .filter((line: string) => line.trim());

    // Handle streaming responses (multiple JSON objects)
    if (lines.length > 1) {
      return this.parseStreamingResponse(lines, onData, this._isSpiceCloud);
    }

    // Handle single response
    return this.parseSingleResponse(body, onData, this._isSpiceCloud);
  }

  private parseStreamingResponse(
    lines: string[],
    onData: ((data: Table) => void) | undefined,
    isSpiceAI: boolean,
  ): Table {
    // The body is already buffered, so parse every chunk first: the column
    // types (e.g. Int64 for integers outside ±(2^53-1)) are then decided once
    // for the whole result, and every streamed chunk shares one schema.
    const chunks: SqlV1JsonResponse['data'][] = [];
    let schema: ReturnType<typeof normalizeSchema> = [];

    for (const line of lines) {
      try {
        // Lossless: Int64 values outside ±(2^53-1) stay exact (bigint).
        const jsonData: unknown = parseJsonLossless(
          line,
          'bigint',
          false,
          true,
        );
        const sqlV1 = convertToSqlV1Format(jsonData, isSpiceAI);

        // Extract schema from first response
        if (schema.length === 0) {
          schema = normalizeSchema(sqlV1.schema);
        }

        if (sqlV1.data.length > 0) {
          chunks.push(sqlV1.data);
        }
      } catch (parseError) {
        this._logger.warn(
          `[spice.js] Failed to parse JSON line: ${String(parseError)}`,
        );
      }
    }

    const allRows = chunks.flat();
    const int64Plan = planInt64Columns(schema, allRows);

    // Send partial results if callback provided
    if (onData) {
      for (const rows of chunks) {
        this.deliver(
          onData,
          wrapTableForDecimalConversion(
            jsonToArrowTable(schema, rows, int64Plan),
          ),
        );
      }
    }

    return wrapTableForDecimalConversion(
      jsonToArrowTable(schema, allRows, int64Plan),
    );
  }

  private parseSingleResponse(
    body: string,
    onData: ((data: Table) => void) | undefined,
    isSpiceAI: boolean,
  ): Table {
    let schema: ReturnType<typeof normalizeSchema>;
    let rows: SqlV1JsonResponse['data'];
    let table: Table;
    try {
      // Lossless: Int64 values outside ±(2^53-1) stay exact (bigint).
      const jsonData: unknown = parseJsonLossless(body, 'bigint', false, true);
      const sqlV1 = convertToSqlV1Format(jsonData, isSpiceAI);
      schema = normalizeSchema(sqlV1.schema);
      rows = sqlV1.data;
      table = wrapTableForDecimalConversion(jsonToArrowTable(schema, rows));
    } catch (error) {
      throw new Error(
        `Failed to parse query response: ${
          error instanceof Error ? error.message : 'Unknown error'
        }`,
        { cause: error },
      );
    }

    // Outside the `try`: an error the callback throws is the caller's own,
    // not a parsing failure.
    if (onData && rows.length > 0) {
      this.deliver(
        onData,
        wrapTableForDecimalConversion(jsonToArrowTable(schema, rows)),
      );
    }

    return table;
  }

  /**
   * Whatever the callback throws, running the query again would hand it the
   * same data twice. A primitive is never retried.
   */
  private deliver(onData: (data: Table) => void, table: Table): void {
    try {
      onData(table);
    } catch (err) {
      if (
        (typeof err === 'object' && err !== null) ||
        typeof err === 'function'
      ) {
        this._retry.dontRetry(err);
      }
      throw err;
    }
  }

  /**
   * Executes a SQL query and returns results as Arrow Tables.
   * Supports parameterized queries when options.parameters is provided.
   *
   * @param queryText - The SQL query to execute. Use $1, $2 for positional parameters or $param_name for named parameters.
   * @param optionsOrCallback - Either SqlQueryOptions with parameters, or a callback function for streaming results
   * @param onData - Optional callback for streaming results (used when second parameter is SqlQueryOptions)
   * @param headers - Optional headers to pass with the request (HTTP headers for HTTP, Flight metadata for gRPC)
   * @returns Promise resolving to the final Arrow Table
   *
   * @example
   * // Simple query
   * await client.sql('SELECT * FROM table LIMIT 10');
   *
   * @example
   * // Parameterized query with positional parameters
   * await client.sql('SELECT * FROM table WHERE id = $1 AND status = $2', { parameters: [123, 'active'] });
   *
   * @example
   * // Parameterized query with named parameters
   * await client.sql('SELECT * FROM table WHERE id = $id AND status = $status', {
   *   parameters: { id: 123, status: 'active' }
   * });
   *
   * @example
   * // With streaming callback
   * await client.sql('SELECT * FROM table', (table) => console.log(table.numRows));
   */
  async sql(
    queryText: string,
    optionsOrCallback?: SqlQueryOptions | ((data: Table) => void),
    onData?: (data: Table) => void,
    headers?: { [key: string]: string },
  ): Promise<Table> {
    // Handle overloaded signatures
    let options: SqlQueryOptions | undefined;
    let callback: ((data: Table) => void) | undefined;

    if (typeof optionsOrCallback === 'function') {
      // Legacy signature: sql(query, callback)
      callback = optionsOrCallback;
      options = undefined;
    } else {
      // New signature: sql(query, options, callback)
      options = optionsOrCallback;
      callback = onData;
    }

    const requestHeaders = options?.headers ?? headers;

    const signal = options?.signal;
    // An abort reason is the caller's value and may look retryable, a
    // forwarded gRPC error for one. This stands in for it inside the retry
    // loop, so an aborted query is never run again.
    let stopped = false;
    const stop = (): Error => {
      stopped = true;
      const marker = new Error('query aborted');
      this._retry.dontRetry(marker);
      return marker;
    };

    try {
      return await this._retry.retryWithExponentialBackoff<Table>(async () => {
        if (signal?.aborted) {
          throw stop();
        }
        try {
          return await this.doQueryRequest(
            queryText,
            options?.parameters,
            callback,
            requestHeaders,
            signal,
          );
        } catch (err) {
          if (signal?.aborted) {
            throw stop();
          }
          throw err;
        }
      }, this._maxRetries);
    } catch (err) {
      if (stopped) {
        throw signal?.reason;
      }
      throw err;
    }
  }

  /**
   * Submits a query for asynchronous execution and returns a handle for
   * polling status and retrieving results. Requires the runtime to be
   * running in distributed/scheduler mode; otherwise the runtime returns an
   * error indicating async queries are only available in cluster mode.
   *
   * Use {@link sql} for the normal synchronous, streaming path.
   *
   * @param queryText - The SQL query to submit
   * @param options - Optional configuration, including positional/named parameters
   * @returns Promise resolving to an AsyncQuery handle
   *
   * @example
   * const job = await client.query('SELECT * FROM large_table');
   * const table = await job.results(); // waits for completion, then fetches results
   *
   * @example
   * // Parameterized
   * const job = await client.query('SELECT * FROM t WHERE id = $1', { parameters: [123] });
   */
  async query(
    queryText: string,
    options?: SqlQueryOptions,
  ): Promise<AsyncQuery> {
    return this.submitAsyncQuery(queryText, options?.parameters);
  }

  /**
   * Submits a parameterized query for asynchronous execution. Equivalent to
   * {@link query} with `options.parameters` set.
   *
   * Use {@link sql} for the normal synchronous, streaming, parameterized path.
   *
   * @param queryText - The SQL query with positional ($1, $2, ...) or named ($name) placeholders
   * @param parameters - Positional array or named object of parameter values
   * @returns Promise resolving to an AsyncQuery handle
   */
  async queryWithParams(
    queryText: string,
    parameters: QueryParameters,
  ): Promise<AsyncQuery> {
    return this.submitAsyncQuery(queryText, parameters);
  }

  private async submitAsyncQuery(
    queryText: string,
    parameters?: QueryParameters,
  ): Promise<AsyncQuery> {
    if (!this._httpUrl) {
      throw new Error('HTTP URL is required for async query operations');
    }
    if (!queryText) {
      throw new Error('query text is required for query operation');
    }

    // The runtime binds /v1/queries parameters exactly as it binds /v1/sql's
    // (JSON scalars only), so encode them the way the sql() HTTP path does:
    // Param values unwrapped, Dates as ISO strings, binary as base64, and
    // bigints as exact integers.
    const request: {
      sql: string;
      parameters?: unknown[] | Record<string, unknown>;
    } = {
      sql: queryText,
    };
    if (parameters !== undefined) {
      request.parameters = this.convertParametersForHttp(parameters);
    }

    const response = await this.fetchInternal(
      'POST',
      '/v1/queries',
      undefined,
      stringifyWithBigInt(request),
    );

    if (response.status === 503) {
      const errorText = await response.text();
      throw new Error(
        `Async queries are not available: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to submit async query: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }

    const submitResponse = (await response.json()) as SubmitQueryResponse;
    return new AsyncQuery(submitResponse.query_id, submitResponse.status, {
      pollStatus: (queryId) => this.pollAsyncQueryStatus(queryId),
      getQuery: (queryId) => this.getAsyncQuery(queryId),
      getChunk: (queryId, chunkIndex) =>
        this.getAsyncQueryChunk(queryId, chunkIndex),
      cancel: (queryId) => this.cancelAsyncQuery(queryId),
    });
  }

  private async pollAsyncQueryStatus(
    queryId: string,
  ): Promise<QueryStatusResponse> {
    const response = await this.fetchInternal(
      'GET',
      `/v1/queries/${encodeURIComponent(queryId)}/status`,
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to get async query status: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }
    return (await response.json()) as QueryStatusResponse;
  }

  private async getAsyncQuery(queryId: string): Promise<QueryResponse> {
    const response = await this.fetchInternal(
      'GET',
      `/v1/queries/${encodeURIComponent(queryId)}`,
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to get async query: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }
    return (await response.json()) as QueryResponse;
  }

  private async getAsyncQueryChunk(
    queryId: string,
    chunkIndex: number,
  ): Promise<QueryResultChunk> {
    const response = await this.fetchInternal(
      'GET',
      `/v1/queries/${encodeURIComponent(queryId)}/results/chunks/${chunkIndex}`,
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to get async query result chunk ${chunkIndex}: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }
    return (await response.json()) as QueryResultChunk;
  }

  private async cancelAsyncQuery(queryId: string): Promise<QueryStatus> {
    const response = await this.fetchInternal(
      'POST',
      `/v1/queries/${encodeURIComponent(queryId)}/cancel`,
    );
    if (response.status === 404) {
      throw new Error(`Async query '${queryId}' not found`);
    }
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to cancel async query: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }
    const queryResponse = (await response.json()) as QueryResponse;
    return queryResponse.status;
  }

  /**
   * Lists async query jobs submitted to the runtime.
   *
   * Distinct from {@link listActiveQueries}, which lists synchronous queries
   * (those started by {@link sql}, FlightSQL, NSQL, and search).
   *
   * @param options - Optional status filter and result limit
   */
  async listQueries(
    options?: ListQueriesOptions,
  ): Promise<AsyncQuerySummary[]> {
    if (!this._httpUrl) {
      throw new Error('HTTP URL is required for listing async queries');
    }

    const params: { [key: string]: string } = {};
    if (options?.status) {
      params.status = options.status;
    }
    if (options?.limit !== undefined) {
      params.limit = String(options.limit);
    }

    const response = await this.fetchInternal(
      'GET',
      '/v1/queries',
      Object.keys(params).length ? params : undefined,
    );
    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to list async queries: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }
    const payload = (await response.json()) as ListQueriesResponse | null;
    return payload?.queries ?? [];
  }

  /**
   * Executes a SQL query and returns results as JSON with schema metadata.
   * Uses gRPC/Arrow if available, otherwise falls back to HTTP.
   * @param queryText - The SQL query to execute
   * @param headers - Optional headers to pass with the request (HTTP headers for HTTP, Flight metadata for gRPC)
   * @param options - Optional configuration; `signal` cancels the query
   * @returns Promise resolving to an object containing row_count, schema, data, and execution_time_ms
   *
   * @example
   * // Give the query five seconds, then cancel it
   * await client.sqlJson('SELECT * FROM big_table', undefined, {
   *   signal: AbortSignal.timeout(5000),
   * });
   */
  async sqlJson(
    queryText: string,
    options?: SqlJsonOptions,
  ): Promise<SqlV1JsonResponse>;
  /**
   * @deprecated Pass `headers` inside the options object:
   * `sqlJson(sql, { headers, signal })`.
   */
  async sqlJson(
    queryText: string,
    headers: { [key: string]: string } | undefined,
    options?: SqlJsonOptions,
  ): Promise<SqlV1JsonResponse>;
  async sqlJson(
    queryText: string,
    headersOrOptions?: { [key: string]: string } | SqlJsonOptions,
    legacyOptions?: SqlJsonOptions,
  ): Promise<SqlV1JsonResponse> {
    const asOptions = isSqlJsonOptions(headersOrOptions)
      ? headersOrOptions
      : undefined;
    const options = legacyOptions ?? asOptions;
    const headers =
      options?.headers ??
      (asOptions
        ? undefined
        : (headersOrOptions as { [key: string]: string } | undefined));
    const signal = options?.signal;
    const startTime = Date.now();

    // Check if we should use gRPC/Arrow
    let useGrpc = false;
    if (this._grpcClient) {
      useGrpc = await this._grpcClient.ensureInitialized();

      // If flightOnly mode is enabled and gRPC failed, throw error
      if (!useGrpc && this._flightOnly) {
        throw new Error(
          'gRPC Arrow Flight connection failed and flightOnly mode is enabled. Cannot fallback to HTTP.',
        );
      }
    }

    // If flightOnly mode is enabled but no gRPC client, throw error
    if (this._flightOnly && !useGrpc) {
      throw new Error(
        'flightOnly mode is enabled but gRPC client is not available on this platform',
      );
    }

    if (useGrpc) {
      // gRPC/Arrow mode: Use Arrow and convert to JSON
      const allRows: Record<string, unknown>[] = [];
      let schema: {
        fields: ReturnType<typeof jsonResponseFields>;
      } | null = null;
      let fields: ArrowFieldLike[] = [];
      // From HTTP→Arrow tables (Flight→HTTP fallback); used to normalize
      // restored JSON-text columns the same way direct HTTP sqlJson() does.
      let originalSchema: JsonSchemaField[] | undefined;

      await this.sql(
        queryText,
        { signal },
        (table) => {
          const convertible: ConvertibleTable = table;
          // Capture schema from first chunk
          if (!schema) {
            // HTTP-fallback JSON-text columns advertise their declared
            // List/Struct type again, matching the restored nested values.
            schema = {
              fields: jsonResponseFields(table, serializeArrowField),
            };
            fields = table.schema.fields;
          }
          if (originalSchema === undefined && convertible._originalSchema) {
            originalSchema = convertible._originalSchema;
          }

          // Helper function to recursively convert values, handling nested structures
          const convertValue = (
            value: unknown,
            field: ArrowFieldLike,
          ): unknown => {
            // Handle null/undefined
            if (value === null || value === undefined) {
              return value;
            }

            // Get type information
            const typeStr = field.type.toString();
            const hasTimezone = field.type.timezone != null;

            // Handle Apache Arrow Decimal types (DecimalBigNum)
            // These need to be converted using their scale factor
            if (typeStr.startsWith('Decimal') && isDecimalBigNum(value)) {
              try {
                // Apply the scale to get the actual decimal value (exact text
                // when a double cannot hold it)
                return decimalToJsValue(value, field.type.scale || 0);
              } catch {
                // If conversion fails, return as string
                return value.toString();
              }
            }

            // Convert Date objects to ISO 8601 strings
            if (value instanceof Date) {
              let isoString = value.toISOString();
              // Remove milliseconds if .000
              isoString = isoString.replace(/\.000Z$/, '');
              // Add Z back if has timezone and doesn't already have it
              if (hasTimezone && !isoString.endsWith('Z')) {
                isoString += 'Z';
              }
              return isoString;
            }

            // Convert numeric timestamps/dates to ISO 8601 strings
            if (typeof value === 'number') {
              if (
                typeStr.startsWith('Timestamp') ||
                typeStr.startsWith('Date32') ||
                typeStr.startsWith('Date64')
              ) {
                const date = new Date(value);
                let isoString = date.toISOString();
                // Remove milliseconds if .000
                isoString = isoString.replace(/\.000Z$/, '');
                // Add Z back if has timezone and doesn't already have it
                if (hasTimezone && !isoString.endsWith('Z')) {
                  isoString += 'Z';
                }
                return isoString;
              }
              return value;
            }

            // Convert BigInt to number if within safe range, otherwise to string
            if (typeof value === 'bigint') {
              if (
                value >= BigInt(Number.MIN_SAFE_INTEGER) &&
                value <= BigInt(Number.MAX_SAFE_INTEGER)
              ) {
                return Number(value);
              }
              return value.toString();
            }

            // Handle arrays (from List, LargeList and FixedSizeList types) -
            // recursively process elements. A list cell arrives as an Arrow
            // Vector, or as an array once an earlier step has unwrapped it.
            const isListVector = value instanceof Vector;
            if (
              (Array.isArray(value) || isListVector) &&
              field.type.children &&
              field.type.children.length > 0
            ) {
              const childField = field.type.children[0];
              // Iterate the Vector, not toArray(): for numeric children
              // toArray() returns the raw value buffer, which ignores the
              // null bitmap (a null element would read as 0). Here a Vector
              // is exactly the isListVector case; otherwise it is an array.
              const items: unknown[] =
                value instanceof Vector ? Array.from(value) : value;
              return items.map((item) => convertValue(item, childField));
            }

            // Handle Map types: a cell iterates as [key, value] pairs, and
            // its type is Map<entries: Struct<key, value>>.
            const mapEntryFields = field.type.children?.[0]?.type.children;
            if (
              typeStr.startsWith('Map<') &&
              mapEntryFields?.length === 2 &&
              isIterable(value)
            ) {
              const result: Record<string, unknown> = {};
              for (const entry of value) {
                if (Array.isArray(entry) && entry.length === 2) {
                  // An own property even for a key such as `__proto__`, as
                  // JSON.parse gives the same map over HTTP.
                  Object.defineProperty(result, String(entry[0]), {
                    value: convertValue(entry[1], mapEntryFields[1]),
                    enumerable: true,
                    writable: true,
                    configurable: true,
                  });
                }
              }
              return result;
            }

            // Handle objects (from Struct types) - recursively process fields.
            // `value` is not null here, so isRecord is the `typeof` check.
            if (isRecord(value) && field.type.children) {
              const result: Record<string, unknown> = {};
              for (const childField of field.type.children) {
                if (childField.name in value) {
                  result[childField.name] = convertValue(
                    value[childField.name],
                    childField,
                  );
                }
              }
              return result;
            }

            // Return value as-is for primitive types
            return value;
          };

          // Use toArray() to properly convert Arrow values to JavaScript objects
          // This handles Decimal types and other special Arrow representations correctly
          const rows = convertible.toArray();
          // Columns an HTTP fallback kept as exact JSON text: restore them
          // (bigint leaves) then normalize with _originalSchema below.
          const jsonTextColumns = jsonTextColumnsOf(table);

          // Optimize: Create a field map once per chunk instead of per row
          const fieldMap = new Map(
            fields.map((field): [string, ArrowFieldLike] => [
              field.name,
              field,
            ]),
          );

          for (const row of rows) {
            const convertedRow: Record<string, unknown> = {};

            // Apply conversions based on schema information
            for (const columnName in row) {
              if (Object.prototype.hasOwnProperty.call(row, columnName)) {
                const field = fieldMap.get(columnName);
                const raw = row[columnName];
                if (
                  jsonTextColumns.has(columnName) &&
                  typeof raw === 'string'
                ) {
                  // Bigint first; normalizeUnsafeIntegers (below) applies the
                  // table's original schema so Float/Decimal leaves stay numbers.
                  convertedRow[columnName] = parseJsonLossless(
                    raw,
                    'bigint',
                    false,
                    true,
                  );
                } else if (field) {
                  convertedRow[columnName] = convertValue(
                    row[columnName],
                    field,
                  );
                } else {
                  // Field not in schema, keep as-is
                  convertedRow[columnName] = row[columnName];
                }
              }
            }

            allRows.push(convertedRow);
          }
        },
        headers,
      );

      // HTTP-specific: only when the Flight→HTTP fallback left an
      // _originalSchema (JSON-text restore may have bigints). True Flight
      // rows must stay unchanged — convertUnsafeInteger copies every object,
      // turning Binary Uint8Array into a numeric-keyed plain object.
      const data = originalSchema
        ? normalizeUnsafeIntegers(normalizeSchema(originalSchema), allRows)
        : allRows;

      const executionTime = Date.now() - startTime;
      return {
        row_count: data.length,
        schema: schema || { fields: [] },
        data,
        execution_time_ms: executionTime,
      };
    } else {
      // HTTP mode: Get JSON directly without Arrow conversion to preserve types
      const requestHeaders: { [key: string]: string } = {
        'Content-Type': 'text/plain',
        Accept: 'application/vnd.spiceai.sql.v1+json',
      };

      // Merge custom headers if provided
      if (headers) {
        Object.assign(requestHeaders, headers);
      }

      const response = await this.fetchInternal(
        'POST',
        '/v1/sql',
        undefined,
        queryText,
        requestHeaders,
        signal,
      );

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(
          `HTTP query failed with status ${response.status}: ${errorText}`,
        );
      }

      // Integers outside ±(2^53-1) come back as exact decimal strings, the
      // same values the Arrow Flight branch above returns.
      const jsonData = parseJsonLossless(
        await response.text(),
        'bigint',
        false,
        true,
      ) as SqlV1Body;
      const executionTime = Date.now() - startTime;

      // Process timestamps in the data to match sql() behavior
      const schema = jsonData.schema || { fields: [] };
      // Declared Float/Decimal fields keep numbers; other unsafe integers
      // become exact strings. normalizeSchema accepts {fields} and bare
      // array schemas (incl. legacy type.name declarations).
      // It returns the rows it is given, each an array or an object.
      const data = normalizeUnsafeIntegers(
        normalizeSchema(schema),
        jsonData.data || jsonData.rows || [],
      ) as SqlJsonRow[]; // Find timestamp and date fields in the schema
      const timestampFields = (schema.fields || []).filter((f) => {
        // Read as unknown: the runtime may send the serde object form.
        const dataType: unknown = f.data_type;
        if (typeof dataType === 'string') {
          return (
            dataType.startsWith('Timestamp') || dataType.startsWith('Date')
          );
        } else if (dataType && typeof dataType === 'object') {
          return 'Timestamp' in dataType;
        }
        return false;
      });

      // Process each row to convert timestamps
      const processedData = data.map((row) => {
        // Handle array-based rows (preserve array format)
        if (Array.isArray(row)) {
          // For array-based rows, create a map of field index to field metadata
          const fieldByIndex = new Map<number, SchemaField>();
          (schema.fields || []).forEach((field, index) => {
            fieldByIndex.set(index, field);
          });

          return row.map((value, index) => {
            const field = fieldByIndex.get(index);
            if (
              field &&
              value !== null &&
              value !== undefined &&
              typeof value === 'string'
            ) {
              // Read as unknown: the runtime may send the serde object form.
              const dataType: unknown = field.data_type;
              // Check if this is a timestamp/date field
              let isTimestamp = false;
              if (typeof dataType === 'string') {
                isTimestamp =
                  dataType.startsWith('Timestamp') ||
                  dataType.startsWith('Date');
              } else if (dataType && typeof dataType === 'object') {
                isTimestamp = 'Timestamp' in dataType;
              }

              if (isTimestamp) {
                // Determine if field has timezone
                let hasTimezone = false;
                if (typeof dataType === 'string') {
                  hasTimezone = dataType.includes('Some(');
                } else if (
                  dataType &&
                  typeof dataType === 'object' &&
                  'Timestamp' in dataType
                ) {
                  hasTimezone =
                    (dataType.Timestamp as SerdeTimestamp)[1] !== null;
                }

                // Process the timestamp string
                let isoString = value;
                // Remove .000 milliseconds and any Z suffix
                isoString = isoString.replace(/\.000Z?$/, '');
                // Remove any remaining Z if no timezone
                if (!hasTimezone && isoString.endsWith('Z')) {
                  isoString = isoString.slice(0, -1);
                }
                // Add Z if has timezone and doesn't already have it
                if (hasTimezone && !isoString.endsWith('Z')) {
                  isoString += 'Z';
                }
                return isoString;
              }
            }
            return value;
          });
        }

        // Handle object-based rows
        const processedRow: Record<string, unknown> = { ...row };

        for (const field of timestampFields) {
          const value = row[field.name];
          if (
            value !== null &&
            value !== undefined &&
            typeof value === 'string'
          ) {
            // Determine if field has timezone
            let hasTimezone = false;
            // Read as unknown: the runtime may send the serde object form.
            const dataType: unknown = field.data_type;

            if (typeof dataType === 'string') {
              // Parse timezone from string like "Timestamp(Nanosecond, Some("UTC"))"
              hasTimezone = dataType.includes('Some(');
            } else if (
              dataType &&
              typeof dataType === 'object' &&
              'Timestamp' in dataType
            ) {
              // Parse from object format like { Timestamp: ['Millisecond', 'UTC'] }
              hasTimezone = (dataType.Timestamp as SerdeTimestamp)[1] !== null;
            }

            // Process the timestamp string
            let isoString = value;
            // Remove .000 milliseconds and any Z suffix
            isoString = isoString.replace(/\.000Z?$/, '');
            // Remove any remaining Z if no timezone
            if (!hasTimezone && isoString.endsWith('Z')) {
              isoString = isoString.slice(0, -1);
            }
            // Add Z if has timezone and doesn't already have it
            if (hasTimezone && !isoString.endsWith('Z')) {
              isoString += 'Z';
            }
            processedRow[field.name] = isoString;
          }
        }

        return processedRow;
      });

      // Response is already in V1 format, just ensure proper structure
      return {
        row_count: jsonData.row_count || processedData.length,
        schema: schema,
        data: processedData,
        execution_time_ms: executionTime,
      };
    }
  }

  /**
   * Execute a natural language query (NSQL) and return the results with the generated SQL
   * @param query - The natural language query to convert to SQL
   * @param options - Optional configuration for the NSQL request
   * @returns Promise resolving to the query results with the generated SQL
   */
  async nsql(query: string, options?: NsqlOptions): Promise<NsqlResponse> {
    if (!this._httpUrl) {
      throw new Error('HTTP URL is required for NSQL operation');
    }

    const request = {
      query,
      ...options,
    };

    const response = await this.fetchInternal(
      'POST',
      '/v1/nsql',
      undefined,
      JSON.stringify(request),
      // Without this the runtime replies with a bare array of rows, which
      // carries neither the generated SQL nor the schema.
      { Accept: 'application/vnd.spiceai.nsql.v1+json' },
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `NSQL request failed: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }

    const result: unknown = await response.json();
    return normalizeNsqlResponse(result);
  }

  /**
   * Translate a natural language query into SQL without running it.
   *
   * Use this to inspect or edit the generated query before running it, or to
   * run it through {@link sql}/{@link sqlJson} for Arrow-typed results
   * instead of the JSON rows `nsql()` returns.
   *
   * @param query - The natural language query to convert to SQL
   * @param options - Optional configuration for the NSQL request
   * @returns Promise resolving to the generated SQL string
   */
  async nsqlGenerateSql(query: string, options?: NsqlOptions): Promise<string> {
    if (!this._httpUrl) {
      throw new Error('HTTP URL is required for NSQL operation');
    }

    const request = {
      query,
      ...options,
    };

    const response = await this.fetchInternal(
      'POST',
      '/v1/nsql',
      undefined,
      JSON.stringify(request),
      // Asks the runtime to only generate SQL, not run it. Without this the
      // runtime defaults to the JSON envelope nsql() consumes.
      { Accept: 'application/sql' },
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `NSQL request failed: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }

    return (await response.text()).trim();
  }

  /**
   * Perform a hybrid search operation on a dataset.
   *
   * The search combines multiple search techniques:
   * - Vector similarity search (semantic matching via embeddings)
   * - Keyword/fulltext search (exact and fuzzy text matching)
   * - Metadata filtering (SQL WHERE conditions)
   *
   * The datasets queried should have an embedding column, and the
   * appropriate embedding model loaded for vector similarity search.
   *
   * @param query - The search query text for semantic and keyword matching
   * @param options - Optional search parameters including datasets, limit, filters, etc.
   * @returns Promise resolving to the search results with duration and matches
   */
  async search(
    query: string,
    options?: SearchOptions,
  ): Promise<SearchResponse> {
    if (!this._httpUrl) {
      throw new Error('HTTP URL is required for search operation');
    }

    if (!query) {
      throw new Error('query parameter is required for search operation');
    }

    const request = {
      text: query,
      datasets: options?.datasets,
      limit: options?.limit,
      additional_columns: options?.additional_columns,
      where: options?.where,
      keywords: options?.keywords,
    };

    const response = await this.fetchInternal(
      'POST',
      '/v1/search',
      undefined,
      JSON.stringify(request),
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Search request failed: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }

    return normalizeSearchResponse(await response.json());
  }

  /**
   * Sets the maximum number of times to retry Query calls. The default is 3
   * @param maxRetries Num of max retries. Setting to 0 will disable retries
   */
  public setMaxRetries(maxRetries: number): void {
    if (maxRetries < 0) {
      throw new Error('maxRetries must be greater than or equal to 0');
    }

    this._maxRetries = maxRetries;
  }

  /**
   * Triggers an on-demand refresh for an accelerated dataset.
   * @param dataset - The name of the dataset to refresh
   * @param options - Optional refresh configuration
   * @returns Promise resolving to the refresh response message
   */
  async refreshDataset(
    dataset: string,
    options?: RefreshAccelerationOptions,
  ): Promise<RefreshAccelerationResponse> {
    if (!this._httpUrl) {
      throw new Error('HTTP URL is required for refresh operation');
    }

    const body = JSON.stringify(options || {});

    const response = await this.fetchInternal(
      'POST',
      `/v1/datasets/${encodeURIComponent(dataset)}/acceleration/refresh`,
      undefined,
      body,
    );

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to refresh dataset '${dataset}': ${response.status} ${response.statusText} - ${errorText}`,
      );
    }

    return (await response.json()) as RefreshAccelerationResponse;
  }

  /**
   * Triggers an on-demand refresh for an accelerated dataset.
   * @param dataset - The name of the dataset to refresh
   * @param options - Optional refresh configuration
   * @returns Promise resolving to the refresh response message
   * @deprecated Use {@link refreshDataset}, the name the other Spice SDKs use.
   */
  async refreshAcceleration(
    dataset: string,
    options?: RefreshAccelerationOptions,
  ): Promise<RefreshAccelerationResponse> {
    return this.refreshDataset(dataset, options);
  }

  /**
   * Lists the synchronous queries this client currently has running.
   *
   * Synchronous queries are the ones started by `sql()`, `query()`, `sqlJson()`,
   * FlightSQL, `nsql()` and `search()` — not async query jobs, which the runtime
   * only serves in cluster mode.
   *
   * The runtime does not return a query's id to the client that submitted it, so
   * this is how to find the id that {@link cancelActiveQuery} needs. Results are
   * scoped to this client, so another caller's in-flight queries are never listed.
   *
   * @returns Promise resolving to the active queries
   */
  async listActiveQueries(): Promise<ActiveQuery[]> {
    if (!this._httpUrl) {
      throw new Error('HTTP URL is required for listing active queries');
    }

    const response = await this.fetchInternal('GET', '/v1/sql/active');

    if (response.status === 403) {
      throw new Error(
        'The configured API key does not allow listing queries. Use a key with write access.',
      );
    }

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to list active queries: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }

    const payload = (await response.json()) as ActiveQueriesResponse | null;
    return payload?.queries ?? [];
  }

  /**
   * Cancels a running synchronous query by id.
   *
   * `queryId` comes from {@link listActiveQueries}. Cancellation is scoped to this
   * client: an id belonging to another caller is reported as not found rather than
   * cancelled.
   *
   * @param queryId - The id of the query to cancel
   * @returns Promise resolving to the cancellation response
   */
  async cancelActiveQuery(queryId: string): Promise<CancelActiveQueryResponse> {
    if (!this._httpUrl) {
      throw new Error('HTTP URL is required for cancelling a query');
    }

    if (!queryId) {
      throw new Error(
        'queryId is required. Use listActiveQueries() to find one.',
      );
    }

    const response = await this.fetchInternal(
      'POST',
      `/v1/sql/${encodeURIComponent(queryId)}/cancel`,
    );

    if (response.status === 400) {
      throw new Error(
        `Query id '${queryId}' is not a valid UUID. Use the query_id from listActiveQueries().`,
      );
    }

    if (response.status === 403) {
      throw new Error(
        'The configured API key does not allow cancelling queries. Use a key with write access.',
      );
    }

    if (response.status === 404) {
      throw new Error(
        `No active query '${queryId}' found. It may have already finished, or it was submitted by a different client.`,
      );
    }

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to cancel query '${queryId}': ${response.status} ${response.statusText} - ${errorText}`,
      );
    }

    return (await response.json()) as CancelActiveQueryResponse;
  }

  /**
   * Reports the status of each runtime connection.
   *
   * Where {@link isSpiceReady} collapses the whole runtime to one boolean, this
   * reports per-component state, so a runtime that is still initializing can be
   * told apart from one whose Flight endpoint is failing.
   *
   * @returns Promise resolving to one entry per runtime connection
   */
  async runtimeStatus(): Promise<ConnectionDetails[]> {
    if (!this._httpUrl) {
      throw new Error('HTTP URL is required for runtime status');
    }

    const response = await this.fetchInternal('GET', '/v1/status');

    if (response.status === 403) {
      throw new Error(
        'The configured API key does not allow reading runtime status. Use a key with read access.',
      );
    }

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(
        `Failed to get runtime status: ${response.status} ${response.statusText} - ${errorText}`,
      );
    }

    // The endpoint serializes a list of connections, so anything that is not an
    // array is a malformed response. Coercing it to [] would report a healthy
    // runtime with no connections, which is indistinguishable from a real one.
    const payload: unknown = await response.json();
    if (!Array.isArray(payload)) {
      throw new Error(
        `Failed to get runtime status: expected a JSON array of connections from /v1/status, received ${
          payload === null ? 'null' : typeof payload
        }`,
      );
    }
    // Every entry the runtime serializes carries all three fields as strings.
    // Check them here so a malformed entry fails with an error naming the
    // response, not a TypeError in the caller. Extra fields are kept, so a newer
    // runtime that adds one does not break this client.
    payload.forEach((entry: unknown, index) => {
      const problem = describeMalformedConnection(entry);
      if (problem) {
        throw new Error(
          `Failed to get runtime status: malformed connection in /v1/status response: entry ${index} ${problem}`,
        );
      }
    });
    return payload as ConnectionDetails[];
  }

  /**
   * Checks if the Spice runtime is ready to accept requests.
   * This endpoint is authenticated and requires an API key.
   * @returns Promise resolving to true if ready, false otherwise
   */
  async isSpiceReady(): Promise<boolean> {
    if (!this._httpUrl) {
      throw new Error('HTTP URL is required for ready check');
    }

    try {
      const response = await this.fetchInternal('GET', '/v1/ready');
      if (!response.ok) {
        return false;
      }
      const text = await response.text();
      return text.trim().toLowerCase() === 'ready';
    } catch {
      return false;
    }
  }

  /**
   * Checks the health status of the Spice runtime.
   * This endpoint is unauthenticated and does not require an API key.
   * @returns Promise resolving to true if healthy, false otherwise
   */
  async isSpiceHealthy(): Promise<boolean> {
    if (!this._httpUrl) {
      throw new Error('HTTP URL is required for health check');
    }

    try {
      // Don't include API key for health check
      const url = `${this._httpUrl}/health`;
      const headers: { [key: string]: string } = {
        'User-Agent': this._userAgent,
      };

      // Include custom headers if they exist
      if (this._customHeaders) {
        Object.assign(headers, this._customHeaders);
      }

      const response = await this._platform.fetch(url, {
        method: 'GET',
        headers,
        tls: this._httpTls,
      });

      if (!response.ok) {
        return false;
      }
      const text = await response.text();
      return text.trim().toLowerCase() === 'ok';
    } catch {
      return false;
    }
  }

  private async fetchInternal(
    method: string,
    path: string,
    params?: { [key: string]: string },
    body?: string,
    customHeaders?: { [key: string]: string },
    signal?: AbortSignal,
  ) {
    const url =
      params && Object.keys(params).length
        ? `${this._httpUrl}${path}?${new URLSearchParams(params)}`
        : `${this._httpUrl}${path}`;

    const headers: { [key: string]: string } = {
      'Content-Type': 'application/json',
      'Accept-Encoding': 'gzip, deflate',
      'User-Agent': this._userAgent,
    };

    // Add instance-level custom headers
    if (this._customHeaders) {
      Object.entries(this._customHeaders).forEach(([key, value]) => {
        headers[key] = value;
      });
    }

    // Add custom headers (will override instance-level headers if same key)
    if (customHeaders) {
      Object.entries(customHeaders).forEach(([key, value]) => {
        headers[key] = value;
      });
    }

    if (this._apiKey) {
      headers['X-API-Key'] = this._apiKey;
    }

    try {
      return await this._platform.fetch(url, {
        method,
        headers,
        body,
        signal,
        tls: this._httpTls,
      });
    } catch (error) {
      // node-fetch discards the reason and always raises its own AbortError,
      // so restore what the caller actually aborted with. The DOM convention
      // is to reject with the signal's reason verbatim.
      if (signal?.aborted) {
        throw signal.reason;
      }
      throw error;
    }
  }
}

/**
 * JSON.stringify that writes bigint values as exact integer literals
 * (JSON.stringify itself throws on bigint, and Number() would lose precision).
 *
 * Bigints are first written as placeholder strings, then swapped for the raw
 * digits. The placeholder prefix is random and checked against the input's own
 * JSON (strings and keys), so no caller-supplied text can collide with it.
 */
export function stringifyWithBigInt(value: unknown): string {
  const plain = JSON.stringify(value, (_key: string, v: unknown) =>
    typeof v === 'bigint' ? v.toString() : v,
  );
  let token: string;
  do {
    token = `__spice_bigint_${Math.random().toString(36).slice(2)}__`;
  } while (plain.includes(token));
  const json = JSON.stringify(value, (_key: string, v: unknown) =>
    typeof v === 'bigint' ? `${token}${v.toString()}` : v,
  );
  return json.replace(
    new RegExp(`"${token}(-?\\d+)"`, 'g'),
    (_m: string, digits: string) => digits,
  );
}

/**
 * Maps a gRPC UNAUTHENTICATED (16) / PERMISSION_DENIED (7) failure to a clear
 * error. Returns undefined for any other error.
 */
export function toFlightAuthError(error: unknown): Error | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  if (code !== 16 && code !== 7) {
    return undefined;
  }
  const detail = error instanceof Error ? error.message : String(error);
  const authError = new Error(
    code === 16
      ? `[spice.js] Arrow Flight authentication failed (UNAUTHENTICATED): check the apiKey. ${detail}`
      : `[spice.js] Arrow Flight permission denied (PERMISSION_DENIED): the apiKey is valid but lacks access to this operation. ${detail}`,
  );
  (authError as Error & { code?: unknown; cause?: unknown }).code = code;
  (authError as Error & { cause?: unknown }).cause = error;
  return authError;
}
