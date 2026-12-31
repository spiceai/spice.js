/**
 * A parameter the SDK cannot encode for Arrow Flight fails the query. It is
 * not run over HTTP instead: HTTP sends the value as JSON with no declared
 * type, so a Decimal128 the SDK refused was bound as Utf8 or Float64.
 */
import { Param } from '../src/param';
import { SpiceClient } from '../src/index.node';
import {
  serializeNamedParametersToIPC,
  serializeParametersToIPC,
} from '../src/adbc/client';
import type { QueryParameters } from '../src/interfaces';

// On the base commit the class is a plain Error, so it is matched by name.
const RANGE_ERROR = 'ParameterRangeError';

function encodingError(param: unknown): Error {
  try {
    serializeParametersToIPC([param]);
  } catch (err) {
    return err as Error;
  }
  throw new Error('the parameter was encoded');
}

/** A client whose Flight transport encodes the parameters and then answers. */
function makeClient(): { client: SpiceClient; fetchMock: jest.Mock } {
  const client = new SpiceClient({
    httpUrl: 'http://localhost:8090',
    logging: false,
  });
  client.setMaxRetries(0);
  /* eslint-disable @typescript-eslint/no-explicit-any */
  (client as any)._grpcClient = {
    ensureInitialized: jest.fn().mockResolvedValue(true),
    executeQuery: jest.fn((_sql: string, parameters: QueryParameters) => {
      if (Array.isArray(parameters)) {
        serializeParametersToIPC(parameters);
      } else {
        serializeNamedParametersToIPC(parameters);
      }
      return Promise.reject(new Error('14 UNAVAILABLE: no connection'));
    }),
  };
  const body = { schema: [{ name: 'v', data_type: 'Utf8' }], rows: [['x']] };
  const fetchMock = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: () => Promise.resolve(JSON.stringify(body)),
    json: () => Promise.resolve(body),
  });
  (client as any)._platform = { ...(client as any)._platform, fetch: fetchMock };
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return { client, fetchMock };
}

const REFUSED: [string, Param, RegExp][] = [
  [
    "Param.decimal128('1.239', { precision: 5, scale: 2 })",
    Param.decimal128('1.239', { precision: 5, scale: 2 }),
    /more than 2 fractional digits/,
  ],
  [
    "Param.decimal128('123456.78', { precision: 5, scale: 2 })",
    Param.decimal128('123456.78', { precision: 5, scale: 2 }),
    /does not fit Decimal\(5, 2\)/,
  ],
  [
    "Param.decimal128('12abc', { precision: 5, scale: 2 })",
    Param.decimal128('12abc', { precision: 5, scale: 2 }),
    /Invalid decimal parameter value/,
  ],
  [
    'Param.decimal128(NaN, { precision: 5, scale: 2 })',
    Param.decimal128(NaN, { precision: 5, scale: 2 }),
    /Invalid decimal parameter value/,
  ],
  [
    'Param.decimal128(0.1 + 0.2, { precision: 10, scale: 2 })',
    Param.decimal128(0.1 + 0.2, { precision: 10, scale: 2 }),
    /more than 2 fractional digits/,
  ],
  [
    'Param.decimal256(10n ** 80n, { precision: 76, scale: 0 })',
    Param.decimal256(10n ** 80n, { precision: 76, scale: 0 }),
    /does not fit Decimal\(76, 0\)/,
  ],
  [
    "Param.timestamp(2n ** 70n, { unit: 'Microsecond' })",
    Param.timestamp(2n ** 70n, { unit: 'Microsecond' }),
    /outside the signed 64-bit range/,
  ],
  [
    "Param.timestamp(new Date(8.64e15), { unit: 'Nanosecond' })",
    Param.timestamp(new Date(8.64e15), { unit: 'Nanosecond' }),
    /outside the signed 64-bit range/,
  ],
  [
    "Param.decimal128('1', { precision: 99, scale: 2 })",
    Param.decimal128('1', { precision: 99, scale: 2 }),
    /precision 99 and scale 2/,
  ],
  [
    "Param.decimal256('1', { precision: 77, scale: 0 })",
    Param.decimal256('1', { precision: 77, scale: 0 }),
    /precision 77 and scale 0/,
  ],
  [
    "Param.decimal128('15', { precision: 5, scale: -1 })",
    Param.decimal128('15', { precision: 5, scale: -1 }),
    /precision 5 and scale -1/,
  ],
  [
    "Param.decimal128('1', { precision: 5, scale: 6 })",
    Param.decimal128('1', { precision: 5, scale: 6 }),
    /precision 5 and scale 6/,
  ],
  [
    "Param.decimal128('1', { precision: 5.5, scale: 2 })",
    Param.decimal128('1', { precision: 5.5, scale: 2 }),
    /precision 5.5 and scale 2/,
  ],
];

describe('a decimal or timestamp parameter the SDK cannot encode', () => {
  it.each(REFUSED)('%s throws a ParameterRangeError', (_name, param, message) => {
    const err = encodingError(param);
    expect(err.name).toBe(RANGE_ERROR);
    expect(err.message).toMatch(message);
  });

  it.each(REFUSED)('%s is not run over HTTP', async (_name, param, message) => {
    const { client, fetchMock } = makeClient();
    await expect(
      client.sql('SELECT $1 AS v', { parameters: [param] }),
    ).rejects.toThrow(message);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is not run over HTTP as a named parameter', async () => {
    const { client, fetchMock } = makeClient();
    await expect(
      client.sql('SELECT $price AS v', {
        parameters: { price: Param.decimal128('1.239', { precision: 5, scale: 2 }) },
      }),
    ).rejects.toThrow(/more than 2 fractional digits/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('any other parameter the Arrow builder refuses', () => {
  it.each([
    ["Param.int64('abc')", Param.int64('abc' as unknown as bigint), 'SyntaxError'],
    [
      "Param.timestamp('abc')",
      Param.timestamp('abc' as unknown as bigint, { unit: 'Microsecond' }),
      'SyntaxError',
    ],
    ['Param.string(Symbol())', Param.string(Symbol('x') as unknown as string), 'TypeError'],
  ])('%s keeps its error and is not run over HTTP', async (_name, param, errorName) => {
    const { client, fetchMock } = makeClient();
    const outcome: unknown = await client
      .sql('SELECT $1 AS v', { parameters: [param] })
      .catch((err: unknown) => err);
    expect((outcome as Error).name).toBe(errorName);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('parameters the SDK can encode', () => {
  it('still fall back to HTTP when the Flight query fails', async () => {
    const { client, fetchMock } = makeClient();
    await client.sql('SELECT $1 AS v', {
      parameters: [Param.decimal128('1.23', { precision: 5, scale: 2 })],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the widest Decimal128', Param.decimal128('9'.repeat(38), { precision: 38, scale: 0 })],
    ['the widest Decimal256', Param.decimal256('9'.repeat(76), { precision: 76, scale: 0 })],
    ['a scale equal to the precision', Param.decimal128('0.12345', { precision: 5, scale: 5 })],
    ['the largest Int64 timestamp', Param.timestamp(2n ** 63n - 1n, { unit: 'Nanosecond' })],
  ])('encodes %s', (_name, param) => {
    expect(serializeParametersToIPC([param]).byteLength).toBeGreaterThan(0);
  });
});
