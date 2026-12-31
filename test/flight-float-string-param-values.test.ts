/**
 * A Float32 or Float16 parameter is refused when its finite value is past the
 * type's range, and a string parameter when it has an unpaired UTF-16
 * surrogate. Arrow's builders bound the first as Infinity (or, for some
 * Float16 values, an unrelated number) and the second with U+FFFD in place of
 * the surrogate, so the query ran with a different value. A Float16 value in
 * range is bound as the nearest binary16 value; Arrow's conversion bound
 * 2047.9 as 1024.
 */
import { tableFromIPC } from 'apache-arrow';
import { Param } from '../src/param';
import {
  serializeNamedParametersToIPC,
  serializeParametersToIPC,
} from '../src/adbc/client';

// On the base commit nothing is thrown, so the class is matched by name.
const RANGE_ERROR = 'ParameterRangeError';

/** The error's name, or the value bound in place of the parameter. */
function outcome(param: unknown): string {
  try {
    const value: unknown = tableFromIPC(serializeParametersToIPC([param]))
      .getChildAt(0)!
      .get(0);
    return `bound ${typeof value === 'string' ? JSON.stringify(value) : String(value)}`;
  } catch (err) {
    return (err as Error).name;
  }
}

describe('Float32 and Float16 parameter range over Flight', () => {
  it.each([
    ['Param.float32(1e300)', Param.float32(1e300)],
    ['Param.float32(-1e300)', Param.float32(-1e300)],
    ['Param.float32(3.5e38)', Param.float32(3.5e38)],
    ['Param.float32 of the first double that rounds up', Param.float32(3.4028235677973366e38)],
    ['Param.float32("1e300")', Param.float32('1e300' as unknown as number)],
    ['Param.float16(1e10)', Param.float16(1e10)],
    ['Param.float16(65520)', Param.float16(65520)],
    ['Param.float16(-65520)', Param.float16(-65520)],
    // The builder bound this one as 2.1347656.
    ['Param.float16(70000)', Param.float16(70000)],
  ])('refuses %s', (_name, param) => {
    expect(outcome(param)).toBe(RANGE_ERROR);
  });

  it.each([
    ['the largest Float32', Param.float32(3.4028234663852886e38), '3.4028234663852886e+38'],
    ['a double that rounds down to it', Param.float32(3.4028235e38), '3.4028234663852886e+38'],
    ['a small Float32', Param.float32(1.5), '1.5'],
    ['a Float32 that underflows to 0', Param.float32(1e-300), '0'],
    ['Float32 Infinity', Param.float32(Infinity), 'Infinity'],
    ['Float32 -Infinity', Param.float32(-Infinity), '-Infinity'],
    ['Float32 NaN', Param.float32(NaN), 'NaN'],
    ['the largest Float16', Param.float16(65504), '65504'],
    ['a double that rounds down to it', Param.float16(65519.99), '65504'],
    ['Float16 Infinity', Param.float16(Infinity), 'Infinity'],
    ['a Float64 past the Float32 range', Param.float64(1e300), '1e+300'],
    ['an untyped number past the Float32 range', 1e300, '1e+300'],
  ])('binds %s', (_name, param, bound) => {
    expect(outcome(param)).toBe(`bound ${bound}`);
  });

  it('reads the value once, so the number checked is the number bound', () => {
    let reads = 0;
    const value = {
      valueOf: () => (reads++ === 0 ? 1.5 : 1e300),
    };
    expect(outcome(Param.float32(value as unknown as number))).toBe('bound 1.5');
    expect(reads).toBe(1);
  });

  it('refuses a named parameter past the range', () => {
    let name = 'nothing thrown';
    let message = '';
    try {
      serializeNamedParametersToIPC({ ratio: Param.float32(1e39) });
    } catch (err) {
      name = (err as Error).name;
      message = (err as Error).message;
    }
    expect(name).toBe(RANGE_ERROR);
    expect(message).toBe(
      'Parameter value 1e+39 does not fit float32 (largest finite value 3.4028234663852886e+38)',
    );
  });
});

describe('Float16 parameter encoding over Flight', () => {
  /** The 16 bits bound for a Float16 parameter. */
  function boundBits(param: unknown): string {
    const bits = tableFromIPC(serializeParametersToIPC([param])).getChildAt(0)!.data[0]
      .values as Uint16Array;
    return `0x${bits[0].toString(16).padStart(4, '0')}`;
  }

  // Expected bits are IEEE 754 binary16, round to nearest, ties to even.
  it.each([
    [1.5, '0x3e00'],
    [-2, '0xc000'],
    [0.1, '0x2e66'],
    [1000.5, '0x63d1'],
    // The significand rounds up into the next exponent.
    [1.9999999, '0x4000'],
    [2047.9, '0x6800'],
    [65519.99, '0x7bff'],
    // Ties: 1 + 2^-11 is halfway to the next value and goes to the even one.
    [1.00048828125, '0x3c00'],
    [1.00146484375, '0x3c02'],
    // Subnormals are whole counts of 2^-24.
    [2 ** -24, '0x0001'],
    [1e-10, '0x0000'],
    [6e-5, '0x03ef'],
    [2 ** -14, '0x0400'],
    [0, '0x0000'],
    [-0, '0x8000'],
    [Infinity, '0x7c00'],
    [-Infinity, '0xfc00'],
    [NaN, '0x7e00'],
  ])('binds Param.float16(%p) as %s', (value, bits) => {
    expect(boundBits(Param.float16(value))).toBe(bits);
  });

  it('binds a numeric string as the number it reads as', () => {
    expect(boundBits(Param.float16('2047.9' as unknown as number))).toBe('0x6800');
  });

  it('binds NULL', () => {
    const ipc = serializeParametersToIPC([Param.float16(null as unknown as number)]);
    expect(tableFromIPC(ipc).getChildAt(0)!.get(0)).toBeNull();
  });
});

describe('String parameter with an unpaired surrogate over Flight', () => {
  // Built at run time so the source file itself stays well-formed.
  const high = String.fromCharCode(0xd83d);
  const low = String.fromCharCode(0xde00);

  it.each([
    ['a lone high surrogate', Param.string(`a${high}b`)],
    ['a lone low surrogate', Param.string(`a${low}`)],
    ['a reversed pair', Param.string(`${low}${high}`)],
    ['a lone surrogate in a LargeString', Param.largeString(`${high}`)],
    ['a lone surrogate in an untyped string', `x${high}`],
    ['a lone surrogate in a String object', Param.string(new String(`${high}`) as unknown as string)],
    ['a lone surrogate in an array', Param.string([`a${high}`] as unknown as string)],
    [
      'a lone surrogate from toString()',
      Param.string({ toString: () => `${low}` } as unknown as string),
    ],
  ])('refuses %s', (_name, param) => {
    expect(outcome(param)).toBe(RANGE_ERROR);
  });

  it('names the position and not the text', () => {
    let message = 'nothing thrown';
    try {
      serializeParametersToIPC([Param.string(`secret${high}`)]);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('index 6');
    expect(message).not.toContain('secret');
  });

  it('still refuses a symbol, as the builder always has', () => {
    expect(outcome(Param.string(Symbol('x') as unknown as string))).toBe('TypeError');
    expect(outcome(Symbol('x'))).toBe('TypeError');
  });

  it('binds a value that is not a string as its text, as before', () => {
    expect(outcome(Param.string(123 as unknown as string))).toBe('bound "123"');
    expect(outcome(Param.string(true as unknown as string))).toBe('bound "true"');
  });

  it.each([
    ['a surrogate pair', Param.string(`a${high}${low}`), `a${high}${low}`],
    ['plain text', Param.string('plain'), 'plain'],
    ['an empty string', Param.string(''), ''],
    ['an untyped pair', `${high}${low}`, `${high}${low}`],
  ])('binds %s', (_name, param, bound) => {
    expect(outcome(param)).toBe(`bound ${JSON.stringify(bound)}`);
  });

  it('refuses a named parameter with a lone surrogate', () => {
    let name = 'nothing thrown';
    try {
      serializeNamedParametersToIPC({ label: `${low}` });
    } catch (err) {
      name = (err as Error).name;
    }
    expect(name).toBe(RANGE_ERROR);
  });
});
