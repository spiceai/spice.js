/**
 * Decimal128/Decimal256 values must come back exact over HTTP. The runtime
 * writes them as exact JSON number literals (9999999999999999.99), which
 * JSON.parse rounds to a double. The HTTP path parses them losslessly:
 * sql() returns Arrow Decimal vectors (the type and unscaled values Arrow
 * Flight returns) and sqlJson() returns exact decimal text for any value a
 * double cannot hold.
 */

import * as arrow from 'apache-arrow';
import { SpiceClient } from '../src/index.browser';
import { parseJsonLossless } from '../src/json-lossless';
import {
  NumericLiteral,
  decimalCellToUnscaled,
  decimalSpecOf,
  decimalTextToUnscaled,
  isNumberExact,
  unscaledToDecimalText,
  unscaledToWords,
  wordsToUnscaled,
} from '../src/decimal';
import { jsonToArrowTable } from '../src/arrow-utils';

/** parseJsonLossless for a body that must be a JSON array: its rows. */
function parseArray(...args: Parameters<typeof parseJsonLossless>) {
  const parsed = parseJsonLossless(...args);
  if (!Array.isArray(parsed)) throw new TypeError('expected a JSON array');
  return parsed;
}


const AMT = '9999999999999999.99';
const BIG = '9999999999999999999999999999.9999999999';
const NEG_BIG = '-8100359419.7819528973';

const edgeBody =
  '{"schema":{"fields":[' +
  '{"name":"id","data_type":"Int32","nullable":true,"dict_id":0,"dict_is_ordered":false,"metadata":{}},' +
  '{"name":"big","data_type":{"Decimal128":[38,10]},"nullable":true,"dict_id":0,"dict_is_ordered":false,"metadata":{}},' +
  '{"name":"amt","data_type":{"Decimal128":[18,2]},"nullable":true,"dict_id":0,"dict_is_ordered":false,"metadata":{}}],' +
  '"metadata":{}},"data":[' +
  `{"id":1,"big":${BIG},"amt":${AMT}},` +
  `{"id":2,"big":${NEG_BIG},"amt":-${AMT}},` +
  '{"id":3,"big":0.0000000001,"amt":0.01},' +
  '{"id":4,"big":2.5000000000,"amt":12.34},' +
  '{"id":5,"big":null,"amt":null}],"row_count":5}';

describe('decimal helpers', () => {
  test('decimalSpecOf reads object and string declarations', () => {
    expect(decimalSpecOf({ Decimal128: [38, 10] })).toEqual({
      bitWidth: 128,
      precision: 38,
      scale: 10,
    });
    expect(decimalSpecOf({ Decimal256: [60, 4] })).toEqual({
      bitWidth: 256,
      precision: 60,
      scale: 4,
    });
    expect(decimalSpecOf('Decimal128(20, 2)')).toEqual({
      bitWidth: 128,
      precision: 20,
      scale: 2,
    });
    expect(decimalSpecOf('Float64')).toBeNull();
    expect(decimalSpecOf({ List: {} })).toBeNull();
    expect(decimalSpecOf(undefined)).toBeNull();
  });

  test('decimalTextToUnscaled is exact and refuses to round', () => {
    expect(decimalTextToUnscaled(AMT, 2)).toBe(BigInt('999999999999999999'));
    expect(decimalTextToUnscaled(BIG, 10)).toBe(
      BigInt('99999999999999999999999999999999999999'),
    );
    expect(decimalTextToUnscaled('-0.01', 2)).toBe(BigInt(-1));
    expect(decimalTextToUnscaled('5', 2)).toBe(BigInt(500));
    expect(decimalTextToUnscaled('2.50', 1)).toBe(BigInt(25));
    expect(decimalTextToUnscaled('1e-7', 10)).toBe(BigInt(1000));
    expect(decimalTextToUnscaled('1.5e3', 0)).toBe(BigInt(1500));
    expect(() => decimalTextToUnscaled('1.234', 2)).toThrow(/fractional/);
    expect(() => decimalTextToUnscaled('abc', 2)).toThrow(/Invalid decimal/);
    expect(() => decimalTextToUnscaled('.', 2)).toThrow(/Invalid decimal/);
  });

  test('unscaledToDecimalText formats with the scale', () => {
    expect(unscaledToDecimalText(BigInt('999999999999999999'), 2)).toBe(AMT);
    expect(unscaledToDecimalText(BigInt(-1), 2)).toBe('-0.01');
    expect(unscaledToDecimalText(BigInt(0), 2)).toBe('0.00');
    expect(unscaledToDecimalText(BigInt(42), 0)).toBe('42');
  });

  test.each([128, 256] as const)(
    'unscaled <-> words round trip at %i bits, incl. the full 38-digit range',
    (bits) => {
      const max = BigInt('99999999999999999999999999999999999999');
      for (const v of [BigInt(0), BigInt(1), BigInt(-1), max, -max]) {
        expect(wordsToUnscaled(unscaledToWords(v, bits))).toBe(v);
      }
      if (bits === 256) {
        const wide = max * BigInt(1000000);
        expect(wordsToUnscaled(unscaledToWords(wide, 256))).toBe(wide);
        expect(wordsToUnscaled(unscaledToWords(-wide, 256))).toBe(-wide);
      }
    },
  );

  test('isNumberExact: a double that prints back as the same digits is exact', () => {
    expect(isNumberExact('12.34')).toBe(true);
    expect(isNumberExact('0.0000000001')).toBe(true);
    expect(isNumberExact('2.5000000000')).toBe(true);
    expect(isNumberExact('10000000000000000.00')).toBe(true);
    expect(isNumberExact('0.30000000000000004')).toBe(true);
    expect(isNumberExact(AMT)).toBe(false);
    expect(isNumberExact(BIG)).toBe(false);
    expect(isNumberExact('12345678901234567')).toBe(false);
    expect(isNumberExact('0.1234567890123456789')).toBe(false);
    expect(isNumberExact('1e300')).toBe(true);
  });

  test('decimalSpecOf rejects a precision or scale outside Arrow limits', () => {
    for (const declared of [
      'Decimal128(39, 0)',
      'Decimal128(300000000, 0)',
      'Decimal256(77, 0)',
      'Decimal128(0, 0)',
      'Decimal128(10, 11)',
      'Decimal128(10, -129)',
      { Decimal128: [300000000, 0] },
      { Decimal256: [10, 1000000000] },
      { Decimal128: [10.5, 0] },
      { Decimal128: ['10', 0] },
    ]) {
      expect(decimalSpecOf(declared)).toBeNull();
    }
    expect(decimalSpecOf('Decimal128(38, 38)')).toEqual({
      bitWidth: 128,
      precision: 38,
      scale: 38,
    });
    expect(decimalSpecOf({ Decimal256: [76, -128] })).toEqual({
      bitWidth: 256,
      precision: 76,
      scale: -128,
    });
  });

  test('a huge exponent is refused before any BigInt work', () => {
    const spec = decimalSpecOf('Decimal128(38, 0)')!;
    const started = Date.now();
    expect(() => decimalCellToUnscaled('1e100000000', spec)).toThrow(
      /does not fit/,
    );
    expect(() => decimalCellToUnscaled('1e-100000000', spec)).toThrow(
      /fractional/,
    );
    expect(() => decimalTextToUnscaled('1e100000000', 0)).toThrow(
      /does not fit/,
    );
    expect(decimalCellToUnscaled('0e100000000', spec)).toBe(BigInt(0));
    expect(decimalCellToUnscaled('120e-1', spec)).toBe(BigInt(12));
    expect(decimalCellToUnscaled(BigInt('-99999999999999999999'), spec)).toBe(
      BigInt('-99999999999999999999'),
    );
    // Computing 10^100000000 first took over 3 s for each of these.
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('isNumberExact is linear on a long run of fractional zeros', () => {
    const started = Date.now();
    expect(isNumberExact('0.' + '0'.repeat(100000) + '1')).toBe(false);
    expect(isNumberExact('1.' + '0'.repeat(100000))).toBe(true);
    // The /0+$/ regex this replaced took over 5 s on the first literal.
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe.each([
  ['native reviver (or fallback when unsupported)', false],
  ['portable parser', true],
])('parseJsonLossless keepInexactNumbers: %s', (_name, forceFallback) => {
  const parseRows = (text: string, keep = true) =>
    parseArray(text, 'bigint', forceFallback, keep);

  test('parses a long run of fractional zeros in linear time', () => {
    const literal = '0.' + '0'.repeat(100000) + '1';
    const started = Date.now();
    const [value] = parseRows(`[${literal}]`);
    expect(value).toBeInstanceOf(NumericLiteral);
    expect(value.literal).toBe(literal);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('keeps inexact decimal literals as their source text', () => {
    const [row] = parseRows(`[{"a":${AMT},"b":${BIG},"c":-${AMT},"n":[${AMT}]}]`);
    expect(row.a).toBeInstanceOf(NumericLiteral);
    expect(row.a.literal).toBe(AMT);
    expect(row.b.literal).toBe(BIG);
    expect(row.c.literal).toBe(`-${AMT}`);
    expect(row.n[0].literal).toBe(AMT);
  });

  test('leaves exact decimals, floats, safe integers and strings as numbers', () => {
    const [row] = parseRows(
      `[{"a":12.34,"b":0.0000000001,"c":2.5000000000,"d":10000000000000000.00,"e":0.30000000000000004,"f":42,"g":1e300,"s":"${AMT}"}]`,
    );
    expect(row).toEqual({
      a: 12.34,
      b: 0.0000000001,
      c: 2.5,
      d: 10000000000000000,
      e: 0.30000000000000004,
      f: 42,
      g: 1e300,
      s: AMT,
    });
  });

  test('unsafe integers are still bigint', () => {
    const [row] = parseRows('[{"u":9007199254740993}]');
    expect(row.u).toBe(BigInt('9007199254740993'));
  });

  test('is opt-in: by default the literal parses to the same double as JSON.parse', () => {
    const [row] = parseRows(`[{"a":${AMT}}]`, false);
    expect(row.a).toBe(JSON.parse(`[{"a":${AMT}}]`)[0].a);
  });

  test('a stray NumericLiteral behaves like the rounded number', () => {
    const [row] = parseRows(`[{"a":${AMT}}]`);
    expect(Number(row.a)).toBe(10000000000000000);
    expect(JSON.stringify(row)).toBe('{"a":10000000000000000}');
  });
});

describe('jsonToArrowTable with declared decimals', () => {
  const fields = [
    { name: 'amt', data_type: { Decimal128: [18, 2] } },
    { name: 'big', data_type: { Decimal128: [38, 10] } },
  ];

  test('builds Decimal vectors with the declared precision and scale', () => {
    const rows = parseArray(
      `[{"amt":${AMT},"big":${BIG}},{"amt":0.05,"big":null}]`,
      'bigint',
      false,
      true,
    );
    const table = jsonToArrowTable(fields, rows);
    expect(table.schema.fields.map((f) => f.type.toString())).toEqual([
      'Decimal[18e+2]',
      'Decimal[38e+10]',
    ]);
    expect(String(table.get(0)!.amt)).toBe('999999999999999999');
    expect(String(table.get(0)!.big)).toBe(
      '99999999999999999999999999999999999999',
    );
    expect(String(table.get(1)!.amt)).toBe('5');
    expect(table.get(1)!.big).toBeNull();
  });

  test('builds Decimal256 vectors that read back exactly', () => {
    const wide =
      BigInt('99999999999999999999999999999999999999') * BigInt(1000);
    const text = unscaledToDecimalText(wide, 4);
    const table = jsonToArrowTable(
      [{ name: 'w', data_type: { Decimal256: [60, 4] } }],
      parseArray(`[{"w":${text}}]`, 'bigint', false, true),
    );
    expect(table.schema.fields[0].type.toString()).toBe('Decimal[60e+4]');
    expect(wordsToUnscaled(table.get(0)!.w as any)).toBe(wide);
  });

  test('a value that does not fit the declared type falls back to a number column', () => {
    const table = jsonToArrowTable(fields, [{ amt: 1.234, big: 1 }]);
    expect(table.schema.fields[0].type.toString()).toBe('Float64');
    expect(table.schema.fields[1].type.toString()).toBe('Decimal[38e+10]');
  });
});

describe('SpiceClient HTTP decimals', () => {
  let body: string;
  let mockFetch: jest.Mock;

  beforeEach(() => {
    body = edgeBody;
    mockFetch = jest.fn().mockImplementation(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: () => Promise.resolve(body),
        json: () => Promise.resolve(JSON.parse(body)),
      }),
    );
    global.fetch = mockFetch;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const fallbackClient = () => {
    const client = new SpiceClient({
      httpUrl: 'http://localhost:8090',
      logging: false,
    });
    client.setMaxRetries(0);
    (client as any)._grpcClient = {
      ensureInitialized: jest.fn().mockResolvedValue(true),
      executeQuery: jest.fn().mockRejectedValue(
        Object.assign(new Error('14 UNAVAILABLE: connection refused'), {
          code: 14,
        }),
      ),
    };
    return client;
  };

  // The table Arrow Flight would return for the same result.
  const flightTable = () =>
    new arrow.Table({
      id: arrow.vectorFromArray([1, 2, 3, 4, 5], new arrow.Int32()),
      big: arrow.vectorFromArray(
        [BIG, NEG_BIG, '0.0000000001', '2.5000000000', null].map((t) =>
          t === null
            ? null
            : unscaledToWords(decimalTextToUnscaled(t, 10), 128),
        ),
        new arrow.Decimal(10, 38, 128),
      ),
      amt: arrow.vectorFromArray(
        [AMT, `-${AMT}`, '0.01', '12.34', null].map((t) =>
          t === null ? null : unscaledToWords(decimalTextToUnscaled(t, 2), 128),
        ),
        new arrow.Decimal(2, 18, 128),
      ),
    });

  test('sql() reads a decimal type beyond Arrow limits as numbers, without huge arithmetic', async () => {
    body =
      '{"row_count":2,"schema":{"fields":[{"name":"d","data_type":"Decimal128(100000000, 0)",' +
      '"nullable":true}]},"data":[{"d":1},{"d":2.5}]}';
    const started = Date.now();
    const table = await new SpiceClient({ httpUrl: 'http://localhost:8090' }).sql(
      'SELECT 1',
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(table.schema.fields[0].type.toString()).toBe('Float64');
    expect(table.toArray().map((row: any) => row.d)).toEqual([1, 2.5]);
  });

  test('requests the SQL v1 JSON format so the result carries its schema', async () => {
    await new SpiceClient({ httpUrl: 'http://localhost:8090' }).sql('SELECT 1');
    expect(mockFetch.mock.calls[0][1].headers.Accept).toBe(
      'application/vnd.spiceai.sql.v1+json',
    );
  });

  test('sql() returns the same schema and values as the Flight table', async () => {
    const table = await new SpiceClient({
      httpUrl: 'http://localhost:8090',
    }).sql('SELECT 1');
    const flight = flightTable();
    const types = (t: arrow.Table) =>
      t.schema.fields.map((f) => f.type.toString());
    expect(types(table)).toEqual(types(flight));
    expect(types(table)).toEqual([
      'Int32',
      'Decimal[38e+10]',
      'Decimal[18e+2]',
    ]);
    for (let i = 0; i < flight.numRows; i++) {
      for (const col of ['id', 'big', 'amt']) {
        const a = (flight.get(i) as any)[col];
        const b = (table.get(i) as any)[col];
        expect(b === null ? null : String(b)).toBe(
          a === null ? null : String(a),
        );
      }
    }
  });

  test('sql() keeps 9999999999999999.99 and a 38-digit decimal exact', async () => {
    const table = await new SpiceClient({
      httpUrl: 'http://localhost:8090',
    }).sql('SELECT 1');
    const row = table.get(0) as any;
    expect(unscaledToDecimalText(BigInt(String(row.amt)), 2)).toBe(AMT);
    expect(unscaledToDecimalText(BigInt(String(row.big)), 10)).toBe(BIG);
    expect(row.amt).not.toBe(10000000000000000);
  });

  test('sql() toArray() never rounds: exact text when a double cannot hold the value', async () => {
    const table = await new SpiceClient({
      httpUrl: 'http://localhost:8090',
    }).sql('SELECT 1');
    const rows = table.toArray() as any[];
    expect(rows[0].amt).toBe(AMT);
    expect(rows[0].big).toBe(BIG);
    expect(rows[1].amt).toBe(`-${AMT}`);
    expect(rows[1].big).toBe(NEG_BIG);
    expect(rows[2].big).toBe(1e-10);
    expect(rows[3].amt).toBe(12.34);
    expect(rows[3].big).toBe(2.5);
    expect(rows[4].amt).toBeNull();
  });

  test('streamed chunks share the decimal schema', async () => {
    body =
      edgeBody.replace(/,"row_count":5\}$/, '}').split('"data":')[0] +
      '"data":[{"id":1,"big":1.5,"amt":0.05}]}\n' +
      '{"schema":{"fields":[]},"data":[{"id":2,"big":' +
      BIG +
      ',"amt":' +
      AMT +
      '}]}';
    const chunks: arrow.Table[] = [];
    const final = await new SpiceClient({
      httpUrl: 'http://localhost:8090',
    }).sql('SELECT 1', (t) => chunks.push(t));
    expect(
      chunks.map((t) => t.schema.fields.map((f) => f.type.toString())),
    ).toEqual([
      ['Int32', 'Decimal[38e+10]', 'Decimal[18e+2]'],
      ['Int32', 'Decimal[38e+10]', 'Decimal[18e+2]'],
    ]);
    expect(String((final.get(1) as any).amt)).toBe('999999999999999999');
  });

  test('sqlJson() returns exact text for decimals a double cannot hold, numbers otherwise', async () => {
    const result = await new SpiceClient({
      httpUrl: 'http://localhost:8090',
    }).sqlJson('SELECT 1');
    expect(result.data).toEqual([
      { id: 1, big: BIG, amt: AMT },
      { id: 2, big: NEG_BIG, amt: `-${AMT}` },
      { id: 3, big: 1e-10, amt: 0.01 },
      { id: 4, big: 2.5, amt: 12.34 },
      { id: 5, big: null, amt: null },
    ]);
    expect(result.schema.fields[1].data_type).toEqual({ Decimal128: [38, 10] });
  });

  test('sqlJson() handles array-shaped rows', async () => {
    body =
      '{"schema":{"fields":[{"name":"amt","data_type":{"Decimal128":[18,2]}}]},' +
      `"data":[[${AMT}],[1.5]]}`;
    const result = await new SpiceClient({
      httpUrl: 'http://localhost:8090',
    }).sqlJson('SELECT 1');
    expect(result.data).toEqual([[AMT], [1.5]]);
  });

  test('sqlJson() after a Flight-to-HTTP fallback matches direct HTTP', async () => {
    const direct = await new SpiceClient({
      httpUrl: 'http://localhost:8090',
    }).sqlJson('SELECT 1');
    const fallback = await fallbackClient().sqlJson('SELECT 1');
    expect(fallback.data).toEqual(direct.data);
    expect(fallback.schema.fields.map((f: any) => f.data_type)).toEqual([
      'Int32',
      { Decimal128: [38, 10] },
      { Decimal128: [18, 2] },
    ]);
  });

  test('sql() after a Flight-to-HTTP fallback returns Decimal vectors', async () => {
    const table = await fallbackClient().sql('SELECT 1');
    expect(table.schema.fields.map((f) => f.type.toString())).toEqual([
      'Int32',
      'Decimal[38e+10]',
      'Decimal[18e+2]',
    ]);
    expect(
      unscaledToDecimalText(BigInt(String((table.get(0) as any).amt)), 2),
    ).toBe(AMT);
  });

  test('a plain array response (no schema) still parses, decimals rounded as before', async () => {
    body = `[{"amt":${AMT},"n":1}]`;
    const client = new SpiceClient({ httpUrl: 'http://localhost:8090' });
    const table = await client.sql('SELECT 1');
    expect((table.get(0) as any).amt).toBe(10000000000000000);
    expect((table.get(0) as any).n).toBe(1);
  });

  test('declared Float64 and Int64 keep their previous handling', async () => {
    body =
      '{"schema":{"fields":[{"name":"f","data_type":"Float64"},' +
      '{"name":"i","data_type":"Int64"},{"name":"n","data_type":"Int32"}]},' +
      '"data":[{"f":0.30000000000000004,"i":9007199254740993,"n":7},' +
      '{"f":1.5,"i":1,"n":null}]}';
    const table = await new SpiceClient({
      httpUrl: 'http://localhost:8090',
    }).sql('SELECT 1');
    expect(table.schema.fields.map((f) => f.type.toString())).toEqual([
      'Float64',
      'Int64',
      'Int32',
    ]);
    const rows = table.toArray() as any[];
    expect(rows[0].f).toBe(0.30000000000000004);
    expect(rows[0].i).toBe(BigInt('9007199254740993'));
    expect(rows[0].n).toBe(7);
    expect(rows[1].n).toBeNull();
  });

  test('an Int32 column holding an out-of-range value stays a number column', async () => {
    body =
      '{"schema":{"fields":[{"name":"n","data_type":"Int32"}]},"data":[{"n":4294967296}]}';
    const table = await new SpiceClient({
      httpUrl: 'http://localhost:8090',
    }).sql('SELECT 1');
    expect(table.schema.fields[0].type.toString()).toBe('Float64');
  });
});
