import { describe, it, expect, jest } from '@jest/globals';
import {
  DataType,
  Field,
  FixedSizeList,
  Float32,
  Int32,
  LargeList,
  List,
  Map_,
  Struct,
  Table,
  Utf8,
  vectorFromArray,
} from 'apache-arrow';
import { SpiceClient } from '../src/index.node';

// sqlJson() over Flight converts Arrow tables to JSON rows. Stub the Flight
// query so the conversion runs on a table built in-process.
async function sqlJsonOver(table: Table) {
  const client = new SpiceClient({ logging: false });
  (client as any)._grpcClient = {
    ensureInitialized: jest
      .fn<() => Promise<boolean>>()
      .mockResolvedValue(true),
  };
  jest
    .spyOn(client as any, 'sql')
    .mockImplementation(async (...args: unknown[]) => {
      (args[2] as (t: Table) => void)(table);
      return table;
    });
  return client.sqlJson('SELECT 1');
}

const float32 = new Field('item', new Float32(), true);

function mapOf(valueType: DataType) {
  return new Map_(
    new Field(
      'entries',
      new Struct<any>([
        new Field('key', new Utf8(), false),
        new Field('value', valueType, true),
      ]),
      false,
    ),
  );
}

describe('sqlJson() nested Arrow types over Flight', () => {
  it('returns a FixedSizeList cell as an array', async () => {
    const table = new Table({
      v: vectorFromArray(
        [
          [1.5, 2.5, 3.5],
          [4.5, null, 6.5],
        ],
        new FixedSizeList(3, float32),
      ),
    });

    const result = await sqlJsonOver(table);

    expect(result.data).toEqual([
      { v: [1.5, 2.5, 3.5] },
      { v: [4.5, null, 6.5] },
    ]);
  });

  it('returns a LargeList cell as an array', async () => {
    const table = new Table({
      v: vectorFromArray([[1.5, 2.5], []], new LargeList(float32)),
    });

    const result = await sqlJsonOver(table);

    expect(result.data).toEqual([{ v: [1.5, 2.5] }, { v: [] }]);
  });

  it('returns a Map cell as an object keyed by the map keys', async () => {
    const table = new Table({
      m: vectorFromArray(
        [
          new Map([['a', 1]]),
          new Map<string, number | null>([
            ['b', 2],
            ['c', null],
          ]),
        ],
        mapOf(new Int32()),
      ),
    });

    const result = await sqlJsonOver(table);

    expect(result.data).toEqual([{ m: { a: 1 } }, { m: { b: 2, c: null } }]);
  });

  it('keeps a Map key named __proto__ as an own property', async () => {
    const table = new Table({
      m: vectorFromArray(
        [new Map([['__proto__', [1.5]]])],
        mapOf(new List(float32)),
      ),
    });

    const result = await sqlJsonOver(table);
    const cell = (result.data[0] as { m: Record<string, unknown> }).m;

    expect(Object.getPrototypeOf(cell)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(cell, '__proto__')?.value).toEqual([
      1.5,
    ]);
    expect(JSON.stringify(cell)).toBe('{"__proto__":[1.5]}');
  });

  it('converts the values nested inside FixedSizeList and Map cells', async () => {
    const table = new Table({
      v: vectorFromArray(
        [[[1.5], [2.5]]],
        new FixedSizeList(2, new Field('item', new List(float32), true)),
      ),
      m: vectorFromArray(
        [new Map([['a', [1.5, 2.5]]])],
        mapOf(new List(float32)),
      ),
    });

    const result = await sqlJsonOver(table);

    expect(result.data).toEqual([{ v: [[1.5], [2.5]], m: { a: [1.5, 2.5] } }]);
  });

  it('still returns a List cell as an array', async () => {
    const table = new Table({
      l: vectorFromArray([[1.5, null]], new List(float32)),
    });

    const result = await sqlJsonOver(table);

    expect(result.data).toEqual([{ l: [1.5, null] }]);
  });
});
