/**
 * Regression test: an error the caller's `onData` callback threw during a
 * Flight query was raised inside a stream event listener. Nothing caught it
 * there, so it surfaced as an uncaught exception, and `sql()` went on to
 * resolve as if the callback had succeeded.
 */
import * as path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { Table, tableToIPC, vectorFromArray, Utf8 } from 'apache-arrow';
import { SpiceClient } from '../src/index.node';
import { splitArrowIpcStream } from '../src/grpc/client.node';

const PROTO = path.join(__dirname, '..', 'proto', 'Flight.proto');

describe('Flight result stream failures', () => {
  let server: grpc.Server;
  let port: number;
  let doGetCalls = 0;
  let cancelled = 0;
  let finished = 0;

  beforeAll(async () => {
    const messages = splitArrowIpcStream(
      tableToIPC(
        new Table({ v: vectorFromArray(['a'], new Utf8()) }),
        'stream',
      ),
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
      doGetCalls += 1;
      const timer = setTimeout(() => {
        finished += 1;
        call.end();
      }, 300);
      call.on('cancelled', () => {
        clearTimeout(timer);
        cancelled += 1;
        finished += 1;
      });
      const [schema, batch] = messages;
      call.write({ dataHeader: schema.header, dataBody: schema.body });
      call.write({ dataHeader: batch.header, dataBody: batch.body });
      // The stream then stays open, as a long result's does, until the client
      // stops reading it.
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
    doGetCalls = 0;
    cancelled = 0;
    finished = 0;
  });

  /** Waits until the server has seen every result stream end. */
  const streamsFinished = async (): Promise<void> => {
    for (let waited = 0; finished < doGetCalls && waited < 5000; waited += 20) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  afterEach(streamsFinished);

  const newClient = () =>
    new SpiceClient({
      flightUrl: `127.0.0.1:${port}`,
      flightTlsEnabled: false,
      httpUrl: 'http://127.0.0.1:1',
      flightOnly: true,
      logging: false,
    });

  it('rejects with the error the onData callback throws', async () => {
    const failure = new Error('callback failed');
    await expect(
      newClient().sql('SELECT v FROM t', () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });

  it('stops reading the stream once the callback has thrown', async () => {
    await expect(
      newClient().sql('SELECT v FROM t', () => {
        throw new Error('callback failed');
      }),
    ).rejects.toThrow('callback failed');
    await streamsFinished();
    expect(cancelled).toBe(1);
  });

  it('does not run the query again for an error that looks retryable', async () => {
    const failure = Object.assign(new Error('callback failed'), {
      code: grpc.status.UNAVAILABLE,
    });
    await expect(
      newClient().sql('SELECT v FROM t', () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await streamsFinished();
    expect(doGetCalls).toBe(1);
  });

  it('rejects with whatever value the callback throws', async () => {
    await expect(
      newClient().sql('SELECT v FROM t', () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw 'a string';
      }),
    ).rejects.toBe('a string');
  });

  it('rejects once with an error that cannot be modified', async () => {
    const failure = Object.freeze(
      Object.assign(new Error('callback failed'), {
        code: grpc.status.UNAVAILABLE,
      }),
    );
    await expect(
      newClient().sql('SELECT v FROM t', () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await streamsFinished();
    expect(doGetCalls).toBe(1);
  });

  it('does not run the query again for a thrown function that looks retryable', async () => {
    const failure = Object.assign(() => {}, { code: grpc.status.UNAVAILABLE });
    await expect(
      newClient().sql('SELECT v FROM t', () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await streamsFinished();
    expect(doGetCalls).toBe(1);
  });
});
