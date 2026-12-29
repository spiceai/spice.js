/**
 * Regression test: a Flight result this SDK's Arrow library cannot decode
 * made the final decode throw inside a stream event listener. Nothing caught
 * it there, so it surfaced as an uncaught exception, which ends a Node
 * process, and `sql()` never settled.
 */
import * as path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { SpiceClient } from '../src/index.node';
import { splitArrowIpcStream } from '../src/grpc/client.node';

const PROTO = path.join(__dirname, '..', 'proto', 'Flight.proto');

// An Arrow IPC stream of one row with one `ListView<Int64>` column `v`,
// written by pyarrow:
//   pa.table({"v": pa.array([[1, 2]], type=pa.list_view(pa.int64()))})
// apache-arrow for JavaScript has no ListView type and refuses the schema.
const LIST_VIEW_STREAM =
  '/////6gAAAAQAAAAAAAKAAwABgAFAAgACgAAAAABBAAMAAAACAAIAAAABAAIAAAABAAAAAEAAAAEAAAA1P///wAAARkUAAAAHAAAAAQAAAABAAAAJAAAAAEAAAB2AAAABAAEAAQAAAAQABQACAAGAAcADAAAABAAEAAAAAAAAQIQAAAAIAAAAAQAAAAAAAAABAAAAGl0ZW0AAAAACAAMAAgABwAIAAAAAAAAAUAAAAD/////yAAAABQAAAAAAAAADAAWAAYABQAIAAwADAAAAAADBAAYAAAAIAAAAAAAAAAAAAoAGAAMAAQACAAKAAAAbAAAABAAAAABAAAAAAAAAAAAAAAFAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAIAAAAAAAAAAQAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAEAAAAAAAAAAAAAAAAgAAAAEAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAAAAAAAAAEAAAAAAAAAAgAAAAAAAAD/////AAAAAA==';

describe('a Flight result the Arrow library cannot decode', () => {
  let server: grpc.Server;
  let port: number;
  let doGetCalls = 0;

  beforeAll(async () => {
    const messages = splitArrowIpcStream(
      new Uint8Array(Buffer.from(LIST_VIEW_STREAM, 'base64')),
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
      for (const message of messages) {
        call.write({ dataHeader: message.header, dataBody: message.body });
      }
      call.end();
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
  });

  const newClient = () =>
    new SpiceClient({
      flightUrl: `127.0.0.1:${port}`,
      flightTlsEnabled: false,
      httpUrl: 'http://127.0.0.1:1',
      flightOnly: true,
      logging: false,
    });

  it('rejects sql() with an error that names the problem', async () => {
    await expect(newClient().sql('SELECT v FROM t')).rejects.toThrow(
      'Could not decode the Arrow Flight result: Unrecognized type: "ListView"',
    );
  });

  it('keeps the Arrow error as the cause', async () => {
    const error: Error = await newClient()
      .sql('SELECT v FROM t')
      .then(
        () => {
          throw new Error('sql() resolved');
        },
        (err: Error) => err,
      );
    expect((error.cause as Error).message).toContain('Unrecognized type');
  });

  it('rejects sqlJson() the same way', async () => {
    await expect(newClient().sqlJson('SELECT v FROM t')).rejects.toThrow(
      'Could not decode the Arrow Flight result',
    );
  });

  it('does not run the query again', async () => {
    await expect(newClient().sql('SELECT v FROM t')).rejects.toThrow(
      'Could not decode',
    );
    expect(doGetCalls).toBe(1);
  });

  it('rejects the same way when the caller streams with onData', async () => {
    const onData = jest.fn();
    await expect(newClient().sql('SELECT v FROM t', onData)).rejects.toThrow(
      'Could not decode the Arrow Flight result: Unrecognized type: "ListView"',
    );
    expect(onData).not.toHaveBeenCalled();
  });
});
