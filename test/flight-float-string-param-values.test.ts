/**
 * A Float32 or Float16 parameter is refused when its finite value is past the
 * type's range, and a string parameter when it has an unpaired UTF-16
 * surrogate. Arrow's builders bound the first as Infinity (or, for some
 * Float16 values, an unrelated number) and the second with U+FFFD in place of
 * the surrogate, so the query ran with a different value.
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
