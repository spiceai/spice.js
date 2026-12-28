/**
 * Regression test: every Flight query opens its own grpc-js client, and
 * SpiceClient has no close() a caller could release it with. A client that is
 * never closed keeps its connection, and over TLS grpc-js does not share
 * connections between the clients, so a process held one more TLS connection
 * to the runtime for every query it had run.
 *
 * The certificate is generated with openssl at test time, so no private key is
 * committed to the repository.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { Table, tableToIPC, vectorFromArray, Utf8 } from 'apache-arrow';
import { SpiceClient } from '../src/index.node';
import { splitArrowIpcStream } from '../src/grpc/client.node';

const PROTO = path.join(__dirname, '..', 'proto', 'Flight.proto');

describe('Flight connections', () => {
  let dir: string;
  let server: grpc.Server;
  let proxy: net.Server;
  let proxyPort: number;
  const open = new Set<net.Socket>();
  const actions: string[] = [];
  let failGetFlightInfo = false;
  let failDoGet = false;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spicejs-flight-tls-'));
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        'server.key',
        '-out',
        'server.pem',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost',
      ],
      { cwd: dir, stdio: 'ignore' },
    );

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
    const invalid = {
      code: grpc.status.INVALID_ARGUMENT,
      details: 'bad query',
    };
    const impl: Record<string, any> = {};
    for (const name of Object.keys(svc)) {
      impl[name] = (call: any, cb?: any) => {
        const err = { code: grpc.status.UNIMPLEMENTED, details: 'not here' };
        if (cb) cb(err);
        else call.emit('error', err);
      };
    }
    impl.GetFlightInfo = (_call: any, cb: any) => {
      if (failGetFlightInfo) {
        cb(invalid);
        return;
      }
      cb(null, { endpoint: [{ ticket: { ticket: Buffer.from('t') } }] });
    };
    impl.DoGet = (call: any) => {
      if (failDoGet) {
        call.emit('error', invalid);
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
    const grpcPort = await new Promise<number>((resolve, reject) =>
      server.bindAsync(
        '127.0.0.1:0',
        grpc.ServerCredentials.createSsl(null, [
          {
            private_key: fs.readFileSync(path.join(dir, 'server.key')),
            cert_chain: fs.readFileSync(path.join(dir, 'server.pem')),
          },
        ]),
        (err, p) => (err ? reject(err) : resolve(p)),
      ),
    );

    // A TCP pass-through in front of the Flight server, which counts the
    // connections the client holds open.
    proxy = net.createServer((socket) => {
      open.add(socket);
      const upstream = net.connect(grpcPort, '127.0.0.1');
      socket.pipe(upstream).pipe(socket);
      const done = () => {
        open.delete(socket);
        socket.destroy();
        upstream.destroy();
      };
      for (const end of [socket, upstream]) {
        end.on('close', done);
        end.on('error', done);
      }
    });
    proxyPort = await new Promise<number>((resolve) =>
      proxy.listen(0, '127.0.0.1', () =>
        resolve((proxy.address() as net.AddressInfo).port),
      ),
    );
  });

  afterAll(async () => {
    for (const socket of open) socket.destroy();
    await new Promise((resolve) => proxy.close(resolve));
    server.forceShutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    actions.length = 0;
    failGetFlightInfo = false;
    failDoGet = false;
  });

  const newClient = () =>
    new SpiceClient({
      flightUrl: `localhost:${proxyPort}`,
      flightTlsEnabled: true,
      tlsRootCertFile: path.join(dir, 'server.pem'),
      httpUrl: 'http://127.0.0.1:1',
      flightOnly: true,
      logging: false,
    });

  /** The connections still open once the client has had time to drop them. */
  const openConnections = async (): Promise<number> => {
    for (let waited = 0; open.size > 0 && waited < 2000; waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return open.size;
  };

  it('keeps no connection once its queries have finished', async () => {
    const client = newClient();
    for (let i = 0; i < 5; i++) {
      expect((await client.sql('SELECT v FROM t')).numRows).toBe(1);
    }
    expect(await openConnections()).toBe(0);
  });

  it('keeps no connection after concurrent queries', async () => {
    const client = newClient();
    const tables = await Promise.all(
      Array.from({ length: 5 }, () => client.sql('SELECT v FROM t')),
    );
    expect(tables.map((table) => table.numRows)).toEqual([1, 1, 1, 1, 1]);
    expect(await openConnections()).toBe(0);
  });

  it('keeps no connection after a parameterized query, and still closes its statement', async () => {
    const client = newClient();
    const table = await client.sql('SELECT v FROM t WHERE v = $1', {
      parameters: ['a'],
    });
    expect(table.numRows).toBe(1);
    expect(await openConnections()).toBe(0);
    expect(actions).toEqual([
      'CreatePreparedStatement',
      'ClosePreparedStatement',
    ]);
  });

  it('keeps no connection after a query the runtime rejects', async () => {
    const client = newClient();
    failGetFlightInfo = true;
    await expect(client.sql('SELECT broken')).rejects.toThrow('bad query');
    expect(await openConnections()).toBe(0);
  });

  it('keeps no connection after a result stream fails', async () => {
    const client = newClient();
    failDoGet = true;
    await expect(client.sql('SELECT broken')).rejects.toThrow('bad query');
    expect(await openConnections()).toBe(0);
  });
});
