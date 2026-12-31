/**
 * A FixedSizeBinary parameter is refused when its value is not `byteWidth`
 * bytes long: every value of the type has exactly that many bytes
 * (format/Schema.fbs: FixedSizeBinary). The builder cut a longer value and
 * padded a shorter one with zeros, so the query ran with different bytes bound.
 */
import { tableFromIPC } from 'apache-arrow';
import { Param } from '../src/param';
import {
  serializeNamedParametersToIPC,
  serializeParametersToIPC,
} from '../src/adbc/client';

// On the base commit nothing is thrown, so the class is matched by name.
const RANGE_ERROR = 'ParameterRangeError';

function boundBytes(ipc: Uint8Array): number[] {
  return Array.from(tableFromIPC(ipc).getChildAt(0)!.get(0) as Uint8Array);
}

/** The error's name, or the bytes bound in place of the value. */
function outcome(param: unknown): string {
  try {
    return `bound [${boundBytes(serializeParametersToIPC([param])).join(', ')}]`;
  } catch (err) {
    return (err as Error).name;
  }
}

describe('FixedSizeBinary parameter length over Flight', () => {
  it.each([
    ['6 bytes for a width of 4', new Uint8Array([1, 2, 3, 4, 5, 6]), 4],
    ['2 bytes for a width of 4', new Uint8Array([1, 2]), 4],
    ['no bytes for a width of 4', new Uint8Array(0), 4],
    ['a 17-byte Buffer for a width of 16', Buffer.alloc(17, 7), 16],
  ])('refuses %s', (_name, value, byteWidth) => {
    expect(outcome(Param.fixedSizeBinary(value, { byteWidth }))).toBe(RANGE_ERROR);
  });

  it.each([
    ['a Uint16Array of 4 bytes', new Uint16Array([0x0201, 0x0403])],
    ['a DataView of 4 bytes', new DataView(new ArrayBuffer(4))],
    ['an ArrayBuffer of 4 bytes', new ArrayBuffer(4)],
    ['an array of 4 numbers', [1, 2, 3, 4]],
    ['a string of 4 characters', 'abcd'],
  ])('refuses %s, which is not a Uint8Array', (_name, value) => {
    expect(
      outcome(Param.fixedSizeBinary(value as unknown as Uint8Array, { byteWidth: 4 })),
    ).toBe(RANGE_ERROR);
  });

  it('binds NULL', () => {
    const ipc = serializeParametersToIPC([
      Param.fixedSizeBinary(null as unknown as Uint8Array, { byteWidth: 4 }),
    ]);
    expect(tableFromIPC(ipc).getChildAt(0)!.get(0)).toBeNull();
  });

  it('refuses a named parameter of the wrong length', () => {
    let name = 'nothing thrown';
    try {
      serializeNamedParametersToIPC({
        id: Param.fixedSizeBinary(new Uint8Array([1, 2, 3]), { byteWidth: 2 }),
      });
    } catch (err) {
      name = (err as Error).name;
    }
    expect(name).toBe(RANGE_ERROR);
  });

  it('binds a value of exactly the declared width', () => {
    expect(
      outcome(Param.fixedSizeBinary(new Uint8Array([1, 2, 3, 4]), { byteWidth: 4 })),
    ).toBe('bound [1, 2, 3, 4]');
    expect(
      outcome(Param.fixedSizeBinary(Buffer.from([9, 8]), { byteWidth: 2 })),
    ).toBe('bound [9, 8]');
  });
});
