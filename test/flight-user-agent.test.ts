/**
 * The user agent a Flight server receives. grpc-js sends its own `user-agent`
 * header and drops one set in call metadata, so the client's user agent has to
 * travel as the channel's primary user agent.
 */
import * as path from 'path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { GrpcFlightClient } from '../src/grpc/client.node';

const PROTO = path.join(__dirname, '..', 'proto', 'Flight.proto');

describe('Flight user agent', () => {
  let server: grpc.Server;
  let port: number;
  const seen: string[] = [];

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
    server = new grpc.Server();
    const record = (call: any, cb?: any) => {
      seen.push(String(call.metadata.get('user-agent')[0]));
      const err = { code: grpc.status.UNIMPLEMENTED, details: 'stop here' };
      if (cb) cb(err);
      else call.emit('error', err);
    };
    const impl: Record<string, any> = {};
    for (const name of Object.keys(svc)) impl[name] = record;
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

  const userAgentOf = async (client: GrpcFlightClient): Promise<string> => {
    expect(await client.ensureInitialized()).toBe(true);
    seen.length = 0;
    await expect(client.executeQuery('SELECT 1')).rejects.toBeDefined();
    expect(seen).toHaveLength(1);
    return seen[0];
  };

  it('sends the client user agent first', async () => {
    const client = new GrpcFlightClient(
      undefined,
      `127.0.0.1:${port}`,
      'my-app/1.0 spice.js/0.0.0 (Linux/1 x86_64)',
      false,
    );
    expect(await userAgentOf(client)).toMatch(
      /^my-app\/1\.0 spice\.js\/0\.0\.0 \(Linux\/1 x86_64\) grpc-node-js\//,
    );
  });

  it('lets channelOptions override it', async () => {
    const client = new GrpcFlightClient(
      undefined,
      `127.0.0.1:${port}`,
      'spice.js/0.0.0',
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      { channelOptions: { 'grpc.primary_user_agent': 'override/2.0' } },
    );
    expect(await userAgentOf(client)).toMatch(/^override\/2\.0 grpc-node-js\//);
  });
});
