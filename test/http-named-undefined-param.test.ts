/**
 * A named parameter set to `undefined` binds NULL, as it does over Flight and
 * as a positional `undefined` does. The HTTP body must carry the key with a
 * null value: a key left out of the JSON makes the runtime answer 400.
 */
import { SpiceClient } from '../src/index.node';
import { Param } from '../src/param';

// The parameter types leave `undefined` out, so a TypeScript caller gets a
// compile error. A JavaScript caller, or an optional field passed through,
// still reaches the client with one.
const missing = undefined as unknown as null;

function makeHttpClient(): { client: SpiceClient; fetchMock: jest.Mock } {
  const client = new SpiceClient({
    httpUrl: 'http://localhost:8090',
    httpOnly: true,
    logging: false,
  });
  client.setMaxRetries(0);

  const body = { schema: [{ name: 'v', data_type: 'Int64' }], data: [[1]] };
  const fetchMock = jest.fn().mockResolvedValue({
    ok: true,
    status: 202,
    statusText: 'Accepted',
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
    json: async () => ({ query_id: 'q1', status: 'queued' }),
  });
  (client as any)._platform = {
    ...(client as any)._platform,
    fetch: fetchMock,
  };
  return { client, fetchMock };
}

function sentParameters(fetchMock: jest.Mock): unknown {
  const [, options] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  return JSON.parse(options.body).parameters;
}

describe('named parameters set to undefined over HTTP', () => {
  test('sql() sends the name with a null value', async () => {
    const { client, fetchMock } = makeHttpClient();

    await client.sql('SELECT $min AS v', { parameters: { min: missing } });

    expect(sentParameters(fetchMock)).toEqual({ min: null });
  });

  test('sql() keeps the other named values', async () => {
    const { client, fetchMock } = makeHttpClient();

    await client.sql('SELECT $a AS v, $b AS w, $c AS x', {
      parameters: { a: 1, b: missing, c: null },
    });

    expect(sentParameters(fetchMock)).toEqual({ a: 1, b: null, c: null });
  });

  test('sql() sends null for a Param that wraps undefined', async () => {
    const { client, fetchMock } = makeHttpClient();

    await client.sql('SELECT $name AS v', {
      parameters: { name: Param.string(missing as unknown as string) },
    });

    expect(sentParameters(fetchMock)).toEqual({ name: null });
  });

  test('queryWithParams() sends the name with a null value', async () => {
    const { client, fetchMock } = makeHttpClient();

    await client.queryWithParams('SELECT $min AS v', { min: missing });

    expect(sentParameters(fetchMock)).toEqual({ min: null });
  });

  test('a positional undefined is still sent as null', async () => {
    const { client, fetchMock } = makeHttpClient();

    await client.sql('SELECT $1 AS v, $2 AS w', { parameters: [missing, 2] });

    expect(sentParameters(fetchMock)).toEqual([null, 2]);
  });
});
