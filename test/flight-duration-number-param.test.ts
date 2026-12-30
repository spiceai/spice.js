/**
 * Param.duration(), its durationSeconds()...durationNanoseconds() shorthands
 * and Param.time64() take `number | bigint`. Arrow stores both types as a
 * 64-bit integer (format/Schema.fbs: Duration, Time), and a number failed to
 * encode: Flight threw "Cannot convert 5 to a BigInt", and the default client
 * then re-ran the query over HTTP with the value as a plain integer.
 */
import * as path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import {
  Table,
  tableFromIPC,
  tableToIPC,
  vectorFromArray,
  Utf8,
} from 'apache-arrow';
import { SpiceClient } from '../src/index.node';
import { Param } from '../src/param';
import {
  serializeNamedParametersToIPC,
  serializeParametersToIPC,
} from '../src/adbc/client';
import { splitArrowIpcStream } from '../src/grpc/client.node';

const PROTO = path.join(__dirname, '..', 'proto', 'Flight.proto');

// On the base commit a different error is thrown, so the class is matched by name.
const RANGE_ERROR = 'ParameterRangeError';

function describeBatch(ipc: Uint8Array) {
  const table = tableFromIPC(ipc);
  return {
    type: table.schema.fields[0].type.toString(),
    value: table.getChildAt(0)!.get(0) as unknown,
  };
}

function bound(param: unknown) {
  return describeBatch(serializeParametersToIPC([param]));
}

describe('Duration and Time64 parameters given as a number', () => {
  it.each([
    ['durationSeconds(5)', () => Param.durationSeconds(5), 'Duration<SECOND>', 5n],
    [
      'durationMilliseconds(1500)',
      () => Param.durationMilliseconds(1500),
      'Duration<MILLISECOND>',
      1500n,
    ],
    [
      'durationMicroseconds(1000000)',
      () => Param.durationMicroseconds(1000000),
      'Duration<MICROSECOND>',
      1000000n,
    ],
    [
      'durationNanoseconds(-7)',
      () => Param.durationNanoseconds(-7),
      'Duration<NANOSECOND>',
      -7n,
    ],
    [
      "duration(0, { unit: 'Second' })",
      () => Param.duration(0, { unit: 'Second' }),
      'Duration<SECOND>',
      0n,
    ],
    [
      'durationNanoseconds(2 ** 53)',
      () => Param.durationNanoseconds(2 ** 53),
      'Duration<NANOSECOND>',
      2n ** 53n,
    ],
    [
      "time64(3600000000, { unit: 'Microsecond' })",
      () => Param.time64(3600000000, { unit: 'Microsecond' }),
      'Time64<MICROSECOND>',
      3600000000n,
    ],
    [
      "time64(1, { unit: 'Nanosecond' })",
      () => Param.time64(1, { unit: 'Nanosecond' }),
      'Time64<NANOSECOND>',
      1n,
    ],
  ])('binds Param.%s', (_label, make, type, value) => {
    expect(bound(make())).toEqual({ type, value });
  });

  it.each([
    ['durationSeconds(5n)', () => Param.durationSeconds(5n), 'Duration<SECOND>', 5n],
    [
      'durationNanoseconds(2n ** 63n - 1n)',
      () => Param.durationNanoseconds(2n ** 63n - 1n),
      'Duration<NANOSECOND>',
      2n ** 63n - 1n,
    ],
    [
      'durationNanoseconds(-(2n ** 63n))',
      () => Param.durationNanoseconds(-(2n ** 63n)),
      'Duration<NANOSECOND>',
      -(2n ** 63n),
    ],
    [
      "time64(3600000000n, { unit: 'Microsecond' })",
      () => Param.time64(3600000000n, { unit: 'Microsecond' }),
      'Time64<MICROSECOND>',
      3600000000n,
    ],
    [
      "time32(3600, { unit: 'Second' })",
      () => Param.time32(3600, { unit: 'Second' }),
      'Time32<SECOND>',
      3600,
    ],
  ])('still binds Param.%s', (_label, make, type, value) => {
    expect(bound(make())).toEqual({ type, value });
  });

  it('binds a null duration as NULL', () => {
    const table = tableFromIPC(
      serializeParametersToIPC([Param.of(null, 'Duration', { unit: 'Second' })]),
    );
    expect(table.schema.fields[0].type.toString()).toBe('Duration<SECOND>');
    expect(table.getChildAt(0)!.nullCount).toBe(1);
  });

  it('binds a named duration given as a number', () => {
    expect(
      describeBatch(
        serializeNamedParametersToIPC({ ttl: Param.durationSeconds(90) }),
      ),
    ).toEqual({ type: 'Duration<SECOND>', value: 90n });
  });

  // A 64-bit integer holds neither a fraction nor a value past its range; the
  // builder kept only the low 64 bits, binding 2n ** 64n + 5n as 5.
  it.each([
    ['durationMilliseconds(1.5)', () => Param.durationMilliseconds(1.5)],
    ['durationSeconds(NaN)', () => Param.durationSeconds(NaN)],
    ['durationSeconds(Infinity)', () => Param.durationSeconds(Infinity)],
    ['durationSeconds(1e19)', () => Param.durationSeconds(1e19)],
    [
      'durationNanoseconds(2n ** 64n + 5n)',
      () => Param.durationNanoseconds(2n ** 64n + 5n),
    ],
    [
      'durationNanoseconds(-(2n ** 63n) - 1n)',
      () => Param.durationNanoseconds(-(2n ** 63n) - 1n),
    ],
    [
      "time64(0.5, { unit: 'Microsecond' })",
      () => Param.time64(0.5, { unit: 'Microsecond' }),
    ],
    [
      "time64(2n ** 64n + 5n, { unit: 'Nanosecond' })",
      () => Param.time64(2n ** 64n + 5n, { unit: 'Nanosecond' }),
    ],
  ])('refuses Param.%s', (_label, make) => {
    let thrown: unknown;
    try {
      bound(make());
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toMatchObject({ name: RANGE_ERROR });
  });
});

describe('sql() with a duration given as a number', () => {
  let server: grpc.Server;
  let port: number;
  let boundBatches: Uint8Array[] = [];

  beforeAll(async () => {
    const result = splitArrowIpcStream(
      tableToIPC(new Table({ v: vectorFromArray(['a'], new Utf8()) }), 'stream'),
    );
    const def = protoLoader.loadSync(PROTO, {
      keepCase: false,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const pkg: any = grpc.loadPackageDefinition(def);
    const svc = pkg.arrow.flight.protocol.FlightService.service;
    const impl: Record<string, any> = {};
    for (const name of Object.keys(svc)) {
      impl[name] = (call: any, cb?: any) => {
        const err = { code: grpc.status.UNIMPLEMENTED, details: 'not here' };
        if (cb) cb(err);
        else call.emit('error', err);
      };
    }
    impl.GetFlightInfo = (_call: any, cb: any) => {
      cb(null, { endpoint: [{ ticket: { ticket: Buffer.from('t') } }] });
    };
    impl.DoGet = (call: any) => {
      for (const m of result) {
        call.write({ dataHeader: m.header, dataBody: m.body });
      }
      call.end();
    };
    impl.DoAction = (call: any) => {
      if (call.request.type === 'CreatePreparedStatement') {
        // ActionCreatePreparedStatementResult { prepared_statement_handle: "h1" }
        call.write({ body: Buffer.from([0x0a, 0x02, 0x68, 0x31]) });
      }
      call.end();
    };
    impl.DoPut = (call: any) => {
      // Re-frame the Flight messages as the IPC stream they were split from.
      const frames: Buffer[] = [];
      call.on('data', (message: any) => {
        const prefix = Buffer.alloc(8);
        prefix.writeUInt32LE(0xffffffff, 0);
        prefix.writeUInt32LE(message.dataHeader.length, 4);
        frames.push(prefix, message.dataHeader, message.dataBody);
      });
      call.on('end', () => {
        boundBatches.push(Buffer.concat(frames));
        call.write({ appMetadata: Buffer.alloc(0) });
        call.end();
      });
    };
    server = new grpc.Server();
    server.addService(svc, impl);
    port = await new Promise<number>((resolve, reject) =>
      server.bindAsync(
        '127.0.0.1:0',
        grpc.ServerCredentials.createInsecure(),
        (err, p) => (err ? reject(err) : resolve(p)),
      ),
    );
  });

  afterAll(() => {
    server.forceShutdown();
  });

  beforeEach(() => {
    boundBatches = [];
  });

  function newClient(): { client: SpiceClient; fetchMock: jest.Mock } {
    const client = new SpiceClient({
      flightUrl: `127.0.0.1:${port}`,
      flightTlsEnabled: false,
      httpUrl: 'http://127.0.0.1:1',
      logging: false,
    });
    client.setMaxRetries(0);
    const body = { schema: [{ name: 'v', data_type: 'Utf8' }], data: [['a']] };
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify(body),
    });
    (client as any)._platform = {
      ...(client as any)._platform,
      fetch: fetchMock,
    };
    return { client, fetchMock };
  }

  it('binds it over Flight as a Duration and does not fall back to HTTP', async () => {
    const { client, fetchMock } = newClient();

    const table = await client.sql('SELECT v FROM t WHERE age < $1', {
      parameters: [Param.durationSeconds(5)],
    });

    expect(table.numRows).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(boundBatches.map(describeBatch)).toEqual([
      { type: 'Duration<SECOND>', value: 5n },
    ]);
  });

  it('refuses a fractional duration without running it over HTTP', async () => {
    const { client, fetchMock } = newClient();

    await expect(
      client.sql('SELECT v FROM t WHERE age < $1', {
        parameters: [Param.durationMilliseconds(1.5)],
      }),
    ).rejects.toMatchObject({ name: RANGE_ERROR });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
