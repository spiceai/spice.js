/**
 * The runtime reads a JSON integer outside the Int64 range as a Float64, so a
 * bigint past that range was bound as a rounded number over HTTP. Arrow Flight
 * binds a UInt64 exactly and refuses anything wider. The HTTP path refuses the
 * value before sending anything.
 */
import { SpiceClient } from '../src/index.node';
import { Param } from '../src/param';

// On the base commit nothing is thrown, so the class is matched by name.
const RANGE_ERROR = 'ParameterRangeError';

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const UINT64_MAX = 2n ** 64n - 1n;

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

function sentBody(fetchMock: jest.Mock): string {
  const [, options] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  return options.body;
}

const PAST_INT64: [string, bigint][] = [
  ['Int64 max + 1', INT64_MAX + 1n],
  ['Int64 max + 2', INT64_MAX + 2n],
  ['UInt64 max', UINT64_MAX],
  ['UInt64 max + 1', UINT64_MAX + 1n],
  ['Int64 min - 1', INT64_MIN - 1n],
  ['2^200', 2n ** 200n],
];

describe('bigint parameters outside the Int64 range over HTTP', () => {
  test.each(PAST_INT64)(
    'sql() refuses a positional %s and sends nothing',
    async (_label, value) => {
      const { client, fetchMock } = makeHttpClient();

      await expect(
        client.sql('SELECT $1 AS v, $2 AS w', { parameters: [1, value] }),
      ).rejects.toMatchObject({
        name: RANGE_ERROR,
        message: expect.stringContaining('Parameter $2 is '),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test.each(PAST_INT64)(
    'sql() refuses a named %s and sends nothing',
    async (_label, value) => {
      const { client, fetchMock } = makeHttpClient();

      await expect(
        client.sql('SELECT $id AS v', { parameters: { id: value } }),
      ).rejects.toMatchObject({
        name: RANGE_ERROR,
        message: expect.stringContaining('Parameter $id is '),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['Param.uint64', Param.uint64(UINT64_MAX)],
    ['Param.int64', Param.int64(INT64_MAX + 1n)],
    ['Param.of', Param.of(INT64_MIN - 1n, 'Int64')],
    [
      'a Param-like object',
      { value: UINT64_MAX, type: 'UInt64' } as unknown as Param,
    ],
  ])('sql() refuses %s holding one', async (_label, param) => {
    const { client, fetchMock } = makeHttpClient();

    await expect(
      client.sql('SELECT $1 AS v', { parameters: [param] }),
    ).rejects.toMatchObject({ name: RANGE_ERROR });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(PAST_INT64)(
    'queryWithParams() refuses %s and submits nothing',
    async (_label, value) => {
      const { client, fetchMock } = makeHttpClient();

      await expect(
        client.queryWithParams('SELECT $1 AS v', [value]),
      ).rejects.toMatchObject({ name: RANGE_ERROR });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test('query() refuses a named UInt64', async () => {
    const { client, fetchMock } = makeHttpClient();

    await expect(
      client.query('SELECT $id AS v', {
        parameters: { id: Param.uint64(UINT64_MAX) },
      }),
    ).rejects.toMatchObject({ name: RANGE_ERROR });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('refuses a boxed bigint', async () => {
    const { client, fetchMock } = makeHttpClient();

    await expect(
      client.sql('SELECT $1 AS v', {
        parameters: [Object(UINT64_MAX) as unknown as bigint],
      }),
    ).rejects.toMatchObject({ name: RANGE_ERROR });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('names the value and the range, and shortens a long value', async () => {
    const { client } = makeHttpClient();

    await expect(
      client.sql('SELECT $1 AS v', { parameters: [UINT64_MAX] }),
    ).rejects.toMatchObject({
      name: RANGE_ERROR,
      message: expect.stringMatching(
        /^Parameter \$1 is 18446744073709551615, outside the Int64 range \(-9223372036854775808 to 9223372036854775807\)/,
      ),
    });

    await expect(
      client.sql('SELECT $1 AS v', { parameters: [10n ** 1000n] }),
    ).rejects.toMatchObject({
      name: RANGE_ERROR,
      message: expect.stringMatching(/^Parameter \$1 is 10{63}\.\.\., outside/),
    });
  });

  test('bigints in the Int64 range are still sent as exact integers', async () => {
    const { client, fetchMock } = makeHttpClient();

    await client.sql('SELECT $1, $2, $3, $4, $5', {
      parameters: [
        INT64_MAX,
        INT64_MIN,
        9007199254740993n,
        Param.int64(-9007199254740993n),
        Param.uint64(INT64_MAX),
      ],
    });

    expect(sentBody(fetchMock)).toContain(
      '"parameters":[9223372036854775807,-9223372036854775808,9007199254740993,-9007199254740993,9223372036854775807]',
    );
  });

  test('a whole number past the Int64 range is still sent', async () => {
    const { client, fetchMock } = makeHttpClient();

    await client.sql('SELECT $1, $2', { parameters: [2 ** 64, 1e300] });

    expect(JSON.parse(sentBody(fetchMock)).parameters).toEqual([2 ** 64, 1e300]);
  });
});
