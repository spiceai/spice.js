/**
 * JSON has no NaN or Infinity, so JSON.stringify writes them as `null` and the
 * runtime bound NULL in place of the number. Arrow Flight binds the Float64.
 * The HTTP path refuses the value before sending anything.
 */
import { SpiceClient } from '../src/index.node';
import { Param } from '../src/param';

// On the base commit nothing is thrown, so the class is matched by name.
const RANGE_ERROR = 'ParameterRangeError';

function makeHttpClient(): { client: SpiceClient; fetchMock: jest.Mock } {
  const client = new SpiceClient({
    httpUrl: 'http://localhost:8090',
    httpOnly: true,
    logging: false,
  });
  client.setMaxRetries(0);

  const body = { schema: [{ name: 'v', data_type: 'Float64' }], data: [[1]] };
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

const NON_FINITE: [string, number][] = [
  ['NaN', NaN],
  ['Infinity', Infinity],
  ['-Infinity', -Infinity],
];

describe('NaN and Infinity parameters over HTTP', () => {
  test.each(NON_FINITE)(
    'sql() refuses a positional %s and sends nothing',
    async (label, value) => {
      const { client, fetchMock } = makeHttpClient();

      await expect(
        client.sql('SELECT $1 AS v, $2 AS w', { parameters: [1, value] }),
      ).rejects.toMatchObject({
        name: RANGE_ERROR,
        message: expect.stringContaining(`Parameter $2 is ${label}`),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test.each(NON_FINITE)(
    'sql() refuses a named %s and sends nothing',
    async (label, value) => {
      const { client, fetchMock } = makeHttpClient();

      await expect(
        client.sql('SELECT $ratio AS v', { parameters: { ratio: value } }),
      ).rejects.toMatchObject({
        name: RANGE_ERROR,
        message: expect.stringContaining(`Parameter $ratio is ${label}`),
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test.each(NON_FINITE)(
    'sql() refuses a Param that holds %s',
    async (_label, value) => {
      const { client, fetchMock } = makeHttpClient();

      await expect(
        client.sql('SELECT $1 AS v', { parameters: [Param.float64(value)] }),
      ).rejects.toMatchObject({ name: RANGE_ERROR });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test.each(NON_FINITE)(
    'queryWithParams() refuses %s and submits nothing',
    async (_label, value) => {
      const { client, fetchMock } = makeHttpClient();

      await expect(
        client.queryWithParams('SELECT $1 AS v', [value]),
      ).rejects.toMatchObject({ name: RANGE_ERROR });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test('query() refuses a named NaN', async () => {
    const { client, fetchMock } = makeHttpClient();

    await expect(
      client.query('SELECT $x AS v', { parameters: { x: NaN } }),
    ).rejects.toMatchObject({ name: RANGE_ERROR });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('refuses a boxed NaN', async () => {
    const { client, fetchMock } = makeHttpClient();

    await expect(
      client.sql('SELECT $1 AS v', {
        parameters: [new Number(NaN) as unknown as number],
      }),
    ).rejects.toMatchObject({ name: RANGE_ERROR });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('keeps a long or multi-line parameter name out of the message', async () => {
    const { client } = makeHttpClient();
    const name = `a\nb${'x'.repeat(1000)}`;

    await expect(
      client.sql('SELECT 1', { parameters: { [name]: NaN } }),
    ).rejects.toMatchObject({
      name: RANGE_ERROR,
      message: expect.stringMatching(/^Parameter \$a\?bx{61} is NaN/),
    });
  });

  test('finite numbers, null and non-numeric text are still sent', async () => {
    const { client, fetchMock } = makeHttpClient();

    await client.sql('SELECT $1, $2, $3, $4, $5, $6', {
      parameters: [1.5, -0, 1e300, null, 'NaN', Param.float64(2.5)],
    });

    expect(sentParameters(fetchMock)).toEqual([
      1.5,
      0,
      1e300,
      null,
      'NaN',
      2.5,
    ]);
  });
});
