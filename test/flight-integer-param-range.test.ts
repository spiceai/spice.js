/**
 * An integer parameter outside its Arrow type's range is refused. Arrow's
 * builders keep only the low bits, so the query used to run with a different
 * number bound: 1e19 as -8446744073709551616, Param.int8(300) as 44.
 */
import { tableFromIPC } from 'apache-arrow';
import { SpiceClient } from '../src/index.node';
import { Param, ParameterRangeError } from '../src/param';
import {
  serializeNamedParametersToIPC,
  serializeParametersToIPC,
} from '../src/adbc/client';

function bound(param: unknown) {
  const table = tableFromIPC(serializeParametersToIPC([param]));
  return {
    type: table.schema.fields[0].type.toString(),
    value: table.getChildAt(0)!.get(0) as unknown,
  };
}

describe('integer parameter range over Flight', () => {
  it.each([
    ['1e19', 1e19],
    ['1e300', 1e300],
    ['2 ** 63', 2 ** 63],
    ['-1e19', -1e19],
  ])('binds the whole number %s as a Float64', (_label, value) => {
    expect(bound(value)).toEqual({ type: 'Float64', value });
  });

  it.each([
    ['2 ** 53', 2 ** 53, 9007199254740992n],
    ['-(2 ** 63)', -(2 ** 63), -(2n ** 63n)],
    ['2n ** 63n - 1n', 2n ** 63n - 1n, 2n ** 63n - 1n],
    ['-(2n ** 63n)', -(2n ** 63n), -(2n ** 63n)],
  ])('still binds %s as an Int64', (_label, value, expected) => {
    expect(bound(value)).toEqual({ type: 'Int64', value: expected });
  });

  it.each([
    ['2n ** 63n', 2n ** 63n],
    ['2n ** 64n + 5n', 2n ** 64n + 5n],
    ['-(2n ** 63n) - 1n', -(2n ** 63n) - 1n],
  ])('refuses the bigint %s', (_label, value) => {
    expect(() => bound(value)).toThrow(ParameterRangeError);
    expect(() => bound(value)).toThrow(`${value} does not fit int64`);
  });

  it.each([
    ['int8(300)', () => Param.int8(300)],
    ['int8(-129)', () => Param.int8(-129)],
    ['int16(2 ** 15)', () => Param.int16(2 ** 15)],
    ['int32(2 ** 40)', () => Param.int32(2 ** 40)],
    ['int64(1e19)', () => Param.int64(1e19)],
    ['int64(2n ** 64n + 5n)', () => Param.int64(2n ** 64n + 5n)],
    ['uint8(-1)', () => Param.uint8(-1)],
    ['uint8(256)', () => Param.uint8(256)],
    ['uint16(2 ** 16)', () => Param.uint16(2 ** 16)],
    ['uint32(2 ** 32)', () => Param.uint32(2 ** 32)],
    ['uint64(-1n)', () => Param.uint64(-1n)],
    ['uint64(2n ** 64n)', () => Param.uint64(2n ** 64n)],
    ['int32(Infinity)', () => Param.int32(Infinity)],
    ['int32(NaN)', () => Param.int32(NaN)],
  ])('refuses Param.%s', (_label, make) => {
    expect(() => bound(make())).toThrow(ParameterRangeError);
    expect(() => bound(make())).toThrow(/does not fit u?int\d+ \(/);
  });

  it.each([
    ['int8(-128)', () => Param.int8(-128), 'Int8', -128],
    ['int8(127)', () => Param.int8(127), 'Int8', 127],
    ['int32(2 ** 31 - 1)', () => Param.int32(2 ** 31 - 1), 'Int32', 2 ** 31 - 1],
    ['uint8(255)', () => Param.uint8(255), 'Uint8', 255],
    ['uint32(2 ** 32 - 1)', () => Param.uint32(2 ** 32 - 1), 'Uint32', 2 ** 32 - 1],
    [
      'uint64(2n ** 64n - 1n)',
      () => Param.uint64(2n ** 64n - 1n),
      'Uint64',
      2n ** 64n - 1n,
    ],
    ['int64(-(2n ** 63n))', () => Param.int64(-(2n ** 63n)), 'Int64', -(2n ** 63n)],
  ])('still binds the in-range Param.%s', (_label, make, type, value) => {
    expect(bound(make())).toEqual({ type, value });
  });

  // The builder is handed a 64-bit number rounded, and a narrower one cut.
  it.each([
    ['uint64(-0.9)', () => Param.uint64(-0.9)],
    ['int64(-(2 ** 63) - 2048)', () => Param.int64(-(2 ** 63) - 2048)],
    ['int8(128.5)', () => Param.int8(128.5)],
  ])('refuses the fractional Param.%s', (_label, make) => {
    expect(() => bound(make())).toThrow(ParameterRangeError);
  });

  it.each([
    ['uint64(-0.4)', () => Param.uint64(-0.4), 'Uint64', 0n],
    ['int8(127.9)', () => Param.int8(127.9), 'Int8', 127],
    ['uint8(-0.9)', () => Param.uint8(-0.9), 'Uint8', 0],
  ])('still binds the fractional Param.%s', (_label, make, type, value) => {
    expect(bound(make())).toEqual({ type, value });
  });

  // Values of other types reach the builder too, which converts them.
  it.each([
    ['int8', '300'],
    ['int32', '4294967301'],
    ['int64', '18446744073709551621'],
    ['uint64', '-1'],
    ['int8', [300]],
    ['int8', { valueOf: (): number => 300 }],
    ['int8', 'not a number'],
    ['int64', Object(2n ** 64n + 5n)],
  ] as [string, unknown][])('refuses an %s given as %p', (dataType, value) => {
    expect(() => bound({ value, dataType })).toThrow(ParameterRangeError);
  });

  it.each([
    ['int8', '44', 'Int8', 44],
    ['int64', '9223372036854775807', 'Int64', 2n ** 63n - 1n],
    ['int8', true, 'Int8', 1],
  ] as const)('still binds an %s given as %p', (dataType, given, type, value) => {
    expect(bound({ value: given, dataType })).toEqual({ type, value });
  });

  it('checks a Date given an integer type as the microseconds it is bound as', () => {
    expect(() => bound({ value: new Date(-1), dataType: 'uint64' })).toThrow(
      'Parameter value -1000 does not fit uint64',
    );
    expect(bound({ value: new Date(1000), dataType: 'int64' })).toEqual({
      type: 'Int64',
      value: 1000000n,
    });
  });

  it('binds a type name that is not a type as before', () => {
    expect(bound({ value: 5, dataType: 'constructor' })).toEqual({
      type: 'Float64',
      value: 5,
    });
  });

  it('keeps a long value out of the error message', () => {
    expect(() => bound(Param.uint64(10n ** 1000n))).toThrow(
      /^Parameter value 1(0{63})\.\.\. does not fit uint64 /,
    );
  });

  it('refuses an out-of-range named parameter', () => {
    expect(() => serializeNamedParametersToIPC({ id: 2n ** 64n + 5n })).toThrow(
      ParameterRangeError,
    );
    expect(() => serializeNamedParametersToIPC({ id: Param.int8(300) })).toThrow(
      ParameterRangeError,
    );
  });

  it('is a RangeError', () => {
    expect(new ParameterRangeError('x')).toBeInstanceOf(RangeError);
  });

  it('leaves a null integer parameter alone', () => {
    expect(bound(Param.int8(null as unknown as number)).value).toBeNull();
  });
});

describe('integer parameter range and the HTTP fallback', () => {
  it('does not run the query over HTTP, where the declared type is lost', async () => {
    const client = new SpiceClient({
      apiKey: 'test-key',
      httpUrl: 'http://localhost:8090',
      logging: false,
    });
    client.setMaxRetries(0);
    const internals = client as unknown as Record<string, unknown>;
    internals._grpcClient = {
      ensureInitialized: jest.fn().mockResolvedValue(true),
      executeQuery: jest.fn(async (_sql: string, parameters: unknown[]) => {
        serializeParametersToIPC(parameters);
        throw new Error('the parameters were encoded');
      }),
    };
    const fetchMock = jest.fn();
    internals._platform = {
      ...(internals._platform as object),
      fetch: fetchMock,
    };

    await expect(
      client.sql('SELECT $1', { parameters: [Param.int8(300)] }),
    ).rejects.toThrow(ParameterRangeError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
