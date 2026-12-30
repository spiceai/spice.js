/**
 * A Date32, Date64 or Time parameter is refused when its count is not one the
 * type holds. Arrow stores Date32 and Time32 as a 32-bit integer, and a time
 * of day is from 0 up to, not including, one day (format/Schema.fbs: Date,
 * Time). The builders kept only the low bits and read NaN as 0, so the query
 * ran with a different value bound: Param.date32(new Date('not a date')) as
 * 1970-01-01, Param.time32(2 ** 32 + 5, { unit: 'Second' }) as 00:00:05.
 */
import { tableFromIPC } from 'apache-arrow';
import { Param } from '../src/param';
import {
  serializeNamedParametersToIPC,
  serializeParametersToIPC,
} from '../src/adbc/client';

// On the base commit nothing or a different error is thrown, so the class is matched by name.
const RANGE_ERROR = 'ParameterRangeError';

function stored(ipc: Uint8Array) {
  const column = tableFromIPC(ipc).getChildAt(0)!;
  return {
    type: column.type.toString(),
    count: BigInt(column.data[0].values[0]),
  };
}

function bound(param: unknown) {
  return stored(serializeParametersToIPC([param]));
}

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (err) {
    return err;
  }
  return undefined;
}

/** The error's name, or what was bound in its place. */
function outcome(param: unknown): string {
  try {
    const { type, count } = bound(param);
    return `bound ${type} ${count}`;
  } catch (err) {
    return (err as Error).name;
  }
}

describe('temporal parameter range over Flight', () => {
  it.each([
    ['date32(NaN)', () => Param.date32(NaN)],
    ["date32(new Date('not a date'))", () => Param.date32(new Date('not a date'))],
    ['date32(2 ** 31)', () => Param.date32(2 ** 31)],
    ['date32(2 ** 32 + 5)', () => Param.date32(2 ** 32 + 5)],
    ['date32(-(2 ** 31) - 1)', () => Param.date32(-(2 ** 31) - 1)],
    ['date32(19000.9)', () => Param.date32(19000.9)],
    ['date32(Infinity)', () => Param.date32(Infinity)],
    ['date64(1e300)', () => Param.date64(1e300)],
    ['date64(1.5)', () => Param.date64(1.5)],
    ['date64(NaN)', () => Param.date64(NaN)],
    [
      "date64(new Date('not a date'))",
      () => Param.date64(new Date('not a date')),
    ],
    [
      "time32(new Date(5), { unit: 'Second' })",
      () => Param.time32(new Date(5) as unknown as number, { unit: 'Second' }),
    ],
    [
      "time32('4294967301', { unit: 'Second' })",
      () => Param.time32('4294967301' as unknown as number, { unit: 'Second' }),
    ],
    [
      'date64(2n ** 64n + 5n)',
      () => Param.date64((2n ** 64n + 5n) as unknown as number),
    ],
    [
      "time32(2 ** 32 + 5, { unit: 'Second' })",
      () => Param.time32(2 ** 32 + 5, { unit: 'Second' }),
    ],
    ["time32(NaN, { unit: 'Second' })", () => Param.time32(NaN, { unit: 'Second' })],
    ["time32(1.5, { unit: 'Second' })", () => Param.time32(1.5, { unit: 'Second' })],
    ["time32(-1, { unit: 'Second' })", () => Param.time32(-1, { unit: 'Second' })],
    [
      "time32(86400, { unit: 'Second' })",
      () => Param.time32(86400, { unit: 'Second' }),
    ],
    [
      "time32(86400000, { unit: 'Millisecond' })",
      () => Param.time32(86_400_000, { unit: 'Millisecond' }),
    ],
    [
      "time64(-1n, { unit: 'Microsecond' })",
      () => Param.time64(-1n, { unit: 'Microsecond' }),
    ],
    [
      "time64(86400000000, { unit: 'Microsecond' })",
      () => Param.time64(86_400_000_000, { unit: 'Microsecond' }),
    ],
    [
      "time64(86400000000000n, { unit: 'Nanosecond' })",
      () => Param.time64(86_400_000_000_000n, { unit: 'Nanosecond' }),
    ],
  ])('refuses Param.%s', (_label, make) => {
    expect(outcome(make())).toBe(RANGE_ERROR);
  });

  it.each([
    ['date32(0)', () => Param.date32(0), 'Date32<DAY>', 0n],
    ['date32(19000)', () => Param.date32(19000), 'Date32<DAY>', 19000n],
    ['date32(-(2 ** 31))', () => Param.date32(-(2 ** 31)), 'Date32<DAY>', -(2n ** 31n)],
    ['date32(2 ** 31 - 1)', () => Param.date32(2 ** 31 - 1), 'Date32<DAY>', 2n ** 31n - 1n],
    [
      "date32(new Date('2022-01-08T23:59:59Z'))",
      () => Param.date32(new Date('2022-01-08T23:59:59Z')),
      'Date32<DAY>',
      19000n,
    ],
    [
      "date32(new Date('1969-12-31T12:00:00Z'))",
      () => Param.date32(new Date('1969-12-31T12:00:00Z')),
      'Date32<DAY>',
      -1n,
    ],
    [
      'date32(new Date(8.64e15))',
      () => Param.date32(new Date(8.64e15)),
      'Date32<DAY>',
      100_000_000n,
    ],
    ['date64(86400000)', () => Param.date64(86_400_000), 'Date64<MILLISECOND>', 86_400_000n],
    ['date64(-1)', () => Param.date64(-1), 'Date64<MILLISECOND>', -1n],
    [
      "date64(new Date('2024-01-02T03:04:05Z'))",
      () => Param.date64(new Date('2024-01-02T03:04:05Z')),
      'Date64<MILLISECOND>',
      1_704_164_645_000n,
    ],
    ["time32(0, { unit: 'Second' })", () => Param.time32(0, { unit: 'Second' }), 'Time32<SECOND>', 0n],
    [
      "time32(86399, { unit: 'Second' })",
      () => Param.time32(86399, { unit: 'Second' }),
      'Time32<SECOND>',
      86399n,
    ],
    [
      "time32(86399999, { unit: 'Millisecond' })",
      () => Param.time32(86_399_999, { unit: 'Millisecond' }),
      'Time32<MILLISECOND>',
      86_399_999n,
    ],
    [
      "time64(86399999999, { unit: 'Microsecond' })",
      () => Param.time64(86_399_999_999, { unit: 'Microsecond' }),
      'Time64<MICROSECOND>',
      86_399_999_999n,
    ],
    [
      "time64(86399999999999n, { unit: 'Nanosecond' })",
      () => Param.time64(86_399_999_999_999n, { unit: 'Nanosecond' }),
      'Time64<NANOSECOND>',
      86_399_999_999_999n,
    ],
  ])('still binds Param.%s', (_label, make, type, count) => {
    expect(bound(make())).toEqual({ type, count });
  });

  it('names the value and the range it must be in', () => {
    expect(thrownBy(() => bound(Param.time32(86400, { unit: 'Second' })))).toMatchObject({
      message: 'Parameter value 86400 is not a whole Time32 count (0 to 86399)',
    });
    expect(thrownBy(() => bound(Param.date32(new Date('not a date'))))).toMatchObject({
      message:
        'Parameter value Invalid Date is not a whole Date32 count (-2147483648 to 2147483647)',
    });
  });

  it('refuses a named parameter the same way', () => {
    expect(
      thrownBy(() => serializeNamedParametersToIPC({ day: Param.date32(NaN) })),
    ).toMatchObject({ name: RANGE_ERROR });
    expect(
      stored(serializeNamedParametersToIPC({ day: Param.date32(19000) })),
    ).toEqual({ type: 'Date32<DAY>', count: 19000n });
  });

  it('binds a null date or time as NULL', () => {
    for (const param of [
      Param.of(null, 'Date32'),
      Param.of(null, 'Date64'),
      Param.of(null, 'Time32', { unit: 'Second' }),
      Param.of(null, 'Time64', { unit: 'Microsecond' }),
    ]) {
      const table = tableFromIPC(serializeParametersToIPC([param]));
      expect(table.getChildAt(0)!.nullCount).toBe(1);
    }
  });
});
