/**
 * Over HTTP, the table handed to an onData callback reads the same as the
 * table sql() returns, and an error the callback throws reaches the caller
 * as it was thrown.
 */

import * as arrow from 'apache-arrow';
import { SpiceClient } from '../src/index.browser';

const fields =
  '{"name":"id","data_type":"Int32","nullable":true},' +
  '{"name":"amt","data_type":{"Decimal128":[18,2]},"nullable":true},' +
  '{"name":"big","data_type":{"Decimal128":[38,10]},"nullable":true}';

const singleBody =
  `{"schema":{"fields":[${fields}],"metadata":{}},` +
  '"data":[{"id":1,"amt":12.34,"big":9999999999999999999999999999.9999999999},' +
  '{"id":2,"amt":null,"big":-0.5}],"row_count":2}';

const chunkedBody =
  `{"schema":{"fields":[${fields}],"metadata":{}},"data":[{"id":1,"amt":12.34,"big":1.5}]}\n` +
  '{"schema":{"fields":[]},"data":[{"id":2,"amt":0.05,"big":-0.5}]}';

function respondWith(body: string): void {
  global.fetch = jest.fn().mockImplementation(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: () => Promise.resolve(body),
    }),
  );
}

function plainRows(table: arrow.Table): Record<string, unknown>[] {
  return (table.toArray() as Record<string, unknown>[]).map((row) => ({
    ...row,
  }));
}

describe('onData over HTTP', () => {
  const client = () =>
    new SpiceClient({ httpUrl: 'http://localhost:8090', logging: false });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('a single response reaches the callback with decimals as values', async () => {
    respondWith(singleBody);
    const seen: arrow.Table[] = [];
    await client().sql('SELECT 1', (table) => seen.push(table));

    expect(seen).toHaveLength(1);
    expect(plainRows(seen[0])).toEqual([
      { id: 1, amt: 12.34, big: '9999999999999999999999999999.9999999999' },
      { id: 2, amt: null, big: -0.5 },
    ]);
  });

  test('the callback table reads the same as the returned table', async () => {
    respondWith(singleBody);
    const seen: arrow.Table[] = [];
    const returned = await client().sql('SELECT 1', (table) =>
      seen.push(table),
    );

    expect(plainRows(seen[0])).toEqual(plainRows(returned));
  });

  test('a chunked response reaches the callback with decimals as values', async () => {
    respondWith(chunkedBody);
    const seen: arrow.Table[] = [];
    await client().sql('SELECT 1', (table) => seen.push(table));

    expect(seen.map(plainRows)).toEqual([
      [{ id: 1, amt: 12.34, big: 1.5 }],
      [{ id: 2, amt: 0.05, big: -0.5 }],
    ]);
  });

  test('an error the callback throws rejects sql() as it was thrown', async () => {
    respondWith(singleBody);
    const thrown = new RangeError('caller bug');

    await expect(
      client().sql('SELECT 1', () => {
        throw thrown;
      }),
    ).rejects.toBe(thrown);
  });

  test('an error the callback throws on a chunked response rejects the same way', async () => {
    respondWith(chunkedBody);
    const thrown = new RangeError('caller bug');

    await expect(
      client().sql('SELECT 1', () => {
        throw thrown;
      }),
    ).rejects.toBe(thrown);
  });

  test.each([
    ['a single', singleBody],
    ['a chunked', chunkedBody],
  ])(
    '%s response is not fetched again when the callback throws an error that looks retryable',
    async (_name, body) => {
      respondWith(body);
      const thrown = Object.assign(new Error('upstream said no'), {
        status: 503,
        code: 14,
      });
      const spice = client();
      spice.setMaxRetries(1);
      const onData = jest.fn(() => {
        throw thrown;
      });

      await expect(spice.sql('SELECT 1', onData)).rejects.toBe(thrown);
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(onData).toHaveBeenCalledTimes(1);
    },
  );

  test('a body that is not JSON is still reported as a parsing failure', async () => {
    respondWith('not json');
    const onData = jest.fn();

    await expect(client().sql('SELECT 1', onData)).rejects.toThrow(
      /^Failed to parse query response: /,
    );
    expect(onData).not.toHaveBeenCalled();
  });
});
