/**
 * Regression test: a signal that fired while a Flight query was still waiting
 * for GetFlightInfo was never noticed. The abort listener was added only once
 * the result stream was open, and a signal that has already fired does not
 * fire again, so the query ran to completion and the promise resolved.
 */
import * as path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { Table, tableToIPC, vectorFromArray, Utf8 } from 'apache-arrow';
import { SpiceClient } from '../src/index.node';
import { splitArrowIpcStream } from '../src/grpc/client.node';

const PROTO = path.join(__dirname, '..', 'proto', 'Flight.proto');

describe('aborting a Flight query before its result stream opens', () => {
  let server: grpc.Server;
  let port: number;
  let getFlightInfoCalls = 0;
  // The SQL of each GetFlightInfo the server answered, and of each one the
  // client cancelled first.
  const planned: string[] = [];
  const cancelledWhilePlanning: string[] = [];
  let doGetCalls = 0;
  let holdResults = false;
  const actions: string[] = [];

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
    // Planning takes a while, as it does for a query over a large dataset.
    impl.GetFlightInfo = (call: any, cb: any) => {
      getFlightInfoCalls += 1;
      const sql = Buffer.from(call.request.cmd).toString('utf8');
      let answered = false;
      const timer = setTimeout(() => {
        answered = true;
        planned.push(sql);
        cb(null, { endpoint: [{ ticket: { ticket: Buffer.from('t') } }] });
      }, 300);
      call.once('cancelled', () => {
        if (!answered) {
          clearTimeout(timer);
          cancelledWhilePlanning.push(sql);
        }
      });
    };
    impl.DoGet = (call: any) => {
      doGetCalls += 1;
      if (holdResults) {
        return;
      }
      for (const m of messages) {
        call.write({ dataHeader: m.header, dataBody: m.body });
      }
      call.end();
    };
    impl.DoAction = (call: any) => {
      actions.push(call.request.type);
      if (call.request.type === 'CreatePreparedStatement') {
        // ActionCreatePreparedStatementResult { prepared_statement_handle: "h1" }
        call.write({ body: Buffer.from([0x0a, 0x02, 0x68, 0x31]) });
      }
      call.end();
    };
    impl.DoPut = (call: any) => {
      call.on('data', () => {});
      call.on('end', () => {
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
    getFlightInfoCalls = 0;
    planned.length = 0;
    cancelledWhilePlanning.length = 0;
    doGetCalls = 0;
    holdResults = false;
    actions.length = 0;
  });

  const newClient = () =>
    new SpiceClient({
      flightUrl: `127.0.0.1:${port}`,
      flightTlsEnabled: false,
      httpUrl: 'http://127.0.0.1:1',
      flightOnly: true,
      logging: false,
    });

  /** Waits until the server is working on GetFlightInfo. */
  const planningStarted = async (): Promise<void> => {
    for (
      let waited = 0;
      getFlightInfoCalls === 0 && waited < 5000;
      waited += 5
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  const settle = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  it("rejects with the caller's abort reason", async () => {
    const controller = new AbortController();
    const reason = new Error('caller gave up');
    const query = newClient().sql('SELECT v FROM t', {
      signal: controller.signal,
    });
    const outcome = expect(query).rejects.toBe(reason);

    await planningStarted();
    controller.abort(reason);

    await outcome;
  });

  it('rejects sqlJson() the same way', async () => {
    const controller = new AbortController();
    const reason = new Error('caller gave up');
    const query = newClient().sqlJson('SELECT v FROM t', {
      signal: controller.signal,
    });
    const outcome = expect(query).rejects.toBe(reason);

    await planningStarted();
    controller.abort(reason);

    await outcome;
  });

  it('cancels the pending request and never opens the result stream', async () => {
    const controller = new AbortController();
    const query = newClient().sql('SELECT v FROM cancelled', {
      signal: controller.signal,
    });
    const outcome = query.catch(() => undefined);

    await planningStarted();
    controller.abort();
    await outcome;
    await settle(500);

    expect(cancelledWhilePlanning).toContain('SELECT v FROM cancelled');
    expect(planned).not.toContain('SELECT v FROM cancelled');
    expect(doGetCalls).toBe(0);
  });

  it('releases the prepared statement of a parameterized query', async () => {
    const controller = new AbortController();
    const reason = new Error('caller gave up');
    const query = newClient().sql('SELECT v FROM t WHERE v = $1', {
      parameters: ['a'],
      signal: controller.signal,
    });
    const outcome = expect(query).rejects.toBe(reason);

    await planningStarted();
    controller.abort(reason);
    await outcome;
    await settle(500);

    expect(doGetCalls).toBe(0);
    expect(actions).toEqual([
      'CreatePreparedStatement',
      'ClosePreparedStatement',
    ]);
  });

  describe('with an abort reason that carries a retryable gRPC status', () => {
    const upstreamFailure = () =>
      Object.assign(new Error('upstream unavailable'), {
        code: grpc.status.UNAVAILABLE,
      });

    it('rejects with it once when it fires before the result stream opens', async () => {
      const controller = new AbortController();
      const reason = upstreamFailure();
      const query = newClient().sql('SELECT v FROM t', {
        signal: controller.signal,
      });
      const outcome = expect(query).rejects.toBe(reason);

      await planningStarted();
      controller.abort(reason);

      await outcome;
      await settle(1500);
      expect(getFlightInfoCalls).toBe(1);
    });

    it('rejects with it once when it fires while results are streaming', async () => {
      holdResults = true;
      const controller = new AbortController();
      const reason = upstreamFailure();
      const query = newClient().sql('SELECT v FROM t', {
        signal: controller.signal,
      });
      const outcome = expect(query).rejects.toBe(reason);

      for (let waited = 0; doGetCalls === 0 && waited < 5000; waited += 5) {
        await settle(5);
      }
      controller.abort(reason);

      await outcome;
      await settle(1500);
      expect(getFlightInfoCalls).toBe(1);
    });
  });

  it('still returns the result when the signal never fires', async () => {
    const table = await newClient().sql('SELECT v FROM t', {
      signal: new AbortController().signal,
    });

    expect(table.numRows).toBe(1);
    expect(doGetCalls).toBe(1);
  });
});
