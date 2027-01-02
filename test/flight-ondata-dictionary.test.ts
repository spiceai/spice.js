/**
 * Regression test: `sql(query, onData)` decoded each Flight message on its
 * own, so a dictionary-encoded column reached the callback with its values
 * missing: one table of no rows for the dictionary message, then every row
 * as null.
 */
import * as path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import {
  Dictionary,
  Int32,
  RecordBatch,
  Table,
  Utf8,
  makeData,
  tableToIPC,
  vectorFromArray,
} from 'apache-arrow';
import { SpiceClient } from '../src/index.node';
import { splitArrowIpcStream } from '../src/grpc/client.node';

const PROTO = path.join(__dirname, '..', 'proto', 'Flight.proto');

const batch = (colors: string[], ids: number[]): RecordBatch => {
  const color = vectorFromArray(
    colors,
    new Dictionary(new Utf8(), new Int32()),
  );
  const id = vectorFromArray(ids, new Int32());
  const table = new Table({ color, id });
  return new RecordBatch(
    table.schema,
    makeData({
      type: table.batches[0].data.type,
      length: colors.length,
      children: [color.data[0], id.data[0]],
    }),
  );
};

const firstBatch = batch(['red', 'green', 'red'], [1, 2, 3]);
// The second batch brings its own dictionary, which replaces the first.
const secondBatch = new RecordBatch(
  firstBatch.schema,
  batch(['blue', 'blue', 'red', 'amber'], [4, 5, 6, 7]).data,
);

const rows = (table: Table): unknown[] =>
  table.toArray().map((row) => row.toJSON());

describe('sql() with onData over a dictionary-encoded column', () => {
  let server: grpc.Server;
  let port: number;
  let stream: Uint8Array;

  beforeAll(async () => {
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
      for (const message of splitArrowIpcStream(stream)) {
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

  const streamed = async (table: Table) => {
    stream = tableToIPC(table, 'stream');
    const client = new SpiceClient({
      flightUrl: `127.0.0.1:${port}`,
      flightTlsEnabled: false,
      httpUrl: 'http://127.0.0.1:1',
      flightOnly: true,
      logging: false,
    });
    const seen: unknown[][] = [];
    const result = await client.sql('SELECT color, id FROM t', (chunk) => {
      seen.push(rows(chunk));
    });
    return { seen, result };
  };

  it('gives the callback the values of the column', async () => {
    const { seen } = await streamed(new Table([firstBatch]));
    expect(seen).toEqual([
      [
        { color: 'red', id: 1 },
        { color: 'green', id: 2 },
        { color: 'red', id: 3 },
      ],
    ]);
  });

  it('calls the callback once for each batch of rows', async () => {
    const { seen } = await streamed(new Table([firstBatch, secondBatch]));
    expect(seen).toEqual([
      [
        { color: 'red', id: 1 },
        { color: 'green', id: 2 },
        { color: 'red', id: 3 },
      ],
      [
        { color: 'blue', id: 4 },
        { color: 'blue', id: 5 },
        { color: 'red', id: 6 },
        { color: 'amber', id: 7 },
      ],
    ]);
  });

  it('resolves with the same rows the callback saw', async () => {
    const { seen, result } = await streamed(
      new Table([firstBatch, secondBatch]),
    );
    expect(rows(result)).toEqual(seen.flat());
  });
});
