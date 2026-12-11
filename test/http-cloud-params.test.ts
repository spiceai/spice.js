/**
 * Unit tests for parameterized HTTP queries against Spice Cloud.
 *
 * Spice Cloud accepts the same {sql, parameters} JSON envelope as the OSS
 * runtime over POST /v1/sql. The client must send that envelope (never
 * reject parameterized Cloud/HTTP queries client-side) and must keep
 * parameterless queries as raw SQL text/plain for backwards compatibility.
 */
import { SpiceClient } from '../src/index.node';
import { Param } from '../src/param';

const CLOUD_HTTP = 'https://data.spiceai.io';
const CLOUD_REGIONAL_HTTP = 'https://us-east-1-dev-aws-data.spiceai.io';
const CLOUD_ACCEPT = 'application/vnd.spiceai.sql.v1+json';

const mockHttpResponse = {
  schema: [{ name: 'n', data_type: 'Int64' }],
  data: [[770587]],
};

function makeHttpClient(config: Record<string, unknown> = {}): {
  client: SpiceClient;
  fetchMock: jest.Mock;
} {
  const client = new SpiceClient({
    apiKey: 'test-key',
    httpUrl: CLOUD_HTTP,
    httpOnly: true,
    logging: false,
    ...config,
  });
  client.setMaxRetries(0);

  const fetchMock = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(mockHttpResponse),
    json: async () => mockHttpResponse,
  });
  (client as any)._platform = {
    ...(client as any)._platform,
    fetch: fetchMock,
  };

  return { client, fetchMock };
}

function lastCall(fetchMock: jest.Mock): { url: string; options: any } {
  const [url, options] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1];
  return { url, options };
}

describe('Parameterized HTTP queries against Spice Cloud', () => {
  test('sends the JSON envelope for positional parameters on data.spiceai.io', async () => {
    const { client, fetchMock } = makeHttpClient();

    await client.sql(
      'SELECT count(*) AS n FROM orders_src WHERE o_orderstatus = $1',
      {
        parameters: ['F'],
      },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { url, options } = lastCall(fetchMock);
    expect(url).toBe(`${CLOUD_HTTP}/v1/sql`);
    expect(options.method).toBe('POST');
    expect(options.headers['Content-Type']).toBe('application/json');
    expect(options.headers['Accept']).toBe(CLOUD_ACCEPT);
    expect(JSON.parse(options.body)).toEqual({
      sql: 'SELECT count(*) AS n FROM orders_src WHERE o_orderstatus = $1',
      parameters: ['F'],
    });
  });

  test('sends the JSON envelope for named parameters', async () => {
    const { client, fetchMock } = makeHttpClient();

    await client.sql(
      'SELECT count(*) AS n FROM t WHERE status = $status AND n > $n',
      {
        parameters: { status: 'O', n: 10 },
      },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { options } = lastCall(fetchMock);
    expect(options.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(options.body)).toEqual({
      sql: 'SELECT count(*) AS n FROM t WHERE status = $status AND n > $n',
      parameters: { status: 'O', n: 10 },
    });
  });

  test('serializes typed Param and Date values in the JSON envelope', async () => {
    const { client, fetchMock } = makeHttpClient();
    const day = new Date('1997-01-02T00:00:00.000Z');

    await client.sql(
      'SELECT count(*) AS n FROM orders_src WHERE o_orderdate >= $1 AND qty > $2',
      {
        parameters: [Param.date32(day), Param.int64(42n)],
      },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { options } = lastCall(fetchMock);
    expect(options.headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(options.body);
    expect(body.sql).toBe(
      'SELECT count(*) AS n FROM orders_src WHERE o_orderdate >= $1 AND qty > $2',
    );
    // Date32 values are ISO-8601 strings; bigint stays an exact JSON integer.
    expect(body.parameters).toEqual(['1997-01-02T00:00:00.000Z', 42]);
  });

  test('uses the JSON envelope on a regional Spice Cloud data plane', async () => {
    const { client, fetchMock } = makeHttpClient({
      httpUrl: CLOUD_REGIONAL_HTTP,
    });

    await client.sql('SELECT $1 as answer', { parameters: [42] });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { url, options } = lastCall(fetchMock);
    expect(url).toBe(`${CLOUD_REGIONAL_HTTP}/v1/sql`);
    expect(options.headers['Content-Type']).toBe('application/json');
    expect(options.headers['Accept']).toBe(CLOUD_ACCEPT);
    expect(JSON.parse(options.body)).toEqual({
      sql: 'SELECT $1 as answer',
      parameters: [42],
    });
  });

  test('keeps parameterless Cloud queries as text/plain raw SQL', async () => {
    const { client, fetchMock } = makeHttpClient();

    await client.sql('SELECT count(*) AS n FROM orders_ret');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { options } = lastCall(fetchMock);
    expect(options.headers['Content-Type']).toBe('text/plain');
    expect(options.headers['Accept']).toBe(CLOUD_ACCEPT);
    expect(options.body).toBe('SELECT count(*) AS n FROM orders_ret');
  });

  test('keeps empty parameter lists as text/plain', async () => {
    const { client, fetchMock } = makeHttpClient();

    await client.sql('SELECT 1', { parameters: [] });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { options } = lastCall(fetchMock);
    expect(options.headers['Content-Type']).toBe('text/plain');
    expect(options.body).toBe('SELECT 1');
  });
});
