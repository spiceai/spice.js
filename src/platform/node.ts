/**
 * Node.js platform adapter with full gRPC support
 */

import * as fs from 'fs';
import * as https from 'https';
import os from 'os';
import { Agent, Dispatcher1Wrapper } from 'undici';
import type { Dispatcher } from 'undici';
import type { RequestInit as NodeFetchRequestInit } from 'node-fetch';
import type {
  PlatformAdapter,
  FetchOptions,
  FetchResponse,
  HttpTlsFiles,
} from './types';
import { VERSION } from '../version';

const httpsAgent = new https.Agent({ keepAlive: true });

/**
 * Undici (Node's built-in fetch) defaults headersTimeout and bodyTimeout to
 * 300s. The previous node-fetch path had no such limit; cancellation is
 * caller-controlled via AbortSignal. Disable both so long-running /v1/sql
 * queries are not cut off after five minutes of waiting for headers or
 * between body chunks.
 */
export const NODE_FETCH_DISPATCHER_OPTIONS = {
  headersTimeout: 0,
  bodyTimeout: 0,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 600_000,
} as const;

/**
 * Global fetch runs on the Undici bundled with Node (6.x in Node 22, 7.x in
 * Node 24), which drives its dispatcher through the legacy handler contract;
 * an Agent from Undici 8 accepts only the new one and rejects every request
 * with "invalid onRequestStart method". Dispatcher1Wrapper is Undici's bridge
 * between the two, and passes new-contract handlers (Node 26) straight through.
 */
function forGlobalFetch(agent: Agent): Dispatcher {
  return new Dispatcher1Wrapper(agent);
}

const fetchDispatcher = forGlobalFetch(
  new Agent(NODE_FETCH_DISPATCHER_OPTIONS),
);

/**
 * Prefer the runtime's built-in fetch (Node 18+). node-fetch 2.x raises false
 * ERR_STREAM_PREMATURE_CLOSE errors on chunked responses (node-fetch#1767, #1576),
 * which broke `sql()` against `/v1/sql`. node-fetch is only loaded as a fallback
 * when no global fetch exists.
 */
export function hasGlobalFetch(): boolean {
  return typeof globalThis.fetch === 'function';
}

/** Test helper: the dispatcher passed to global fetch, wrapping the Undici Agent. */
export function getNodeFetchDispatcher(): Dispatcher {
  return fetchDispatcher;
}

interface HttpTransport {
  dispatcher: Dispatcher;
  httpsAgent: https.Agent;
}

/**
 * The parts of a fetch response this adapter reads. Responses from global
 * fetch and from node-fetch both have them.
 */
interface NodeFetchResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  json(): Promise<unknown>;
}

/**
 * The `EdgeRuntime` global, which Vercel's Edge Runtime sets to its name (a
 * string); other runtimes leave it undefined.
 */
function edgeRuntimeName(): string | undefined {
  // Reflect.get is typed `any`; the type is the one Vercel documents.
  return Reflect.get(globalThis, 'EdgeRuntime') as string | undefined;
}

/**
 * One transport per client's TLS settings (the client passes the same object
 * on every call), so each client's private CA and client certificate reach
 * the TLS handshake. The files are read on that client's first HTTP call:
 * a client created after a certificate is rotated loads the new files, and
 * clients never share credentials through matching path strings.
 */
const tlsTransports = new WeakMap<HttpTlsFiles, HttpTransport>();

function transportFor(tls?: HttpTlsFiles): HttpTransport {
  if (
    !tls ||
    (!tls.rootCertFile && !tls.clientCertFile && !tls.clientKeyFile)
  ) {
    return { dispatcher: fetchDispatcher, httpsAgent };
  }
  let transport = tlsTransports.get(tls);
  if (!transport) {
    const options = {
      ca: tls.rootCertFile ? fs.readFileSync(tls.rootCertFile) : undefined,
      cert: tls.clientCertFile
        ? fs.readFileSync(tls.clientCertFile)
        : undefined,
      key: tls.clientKeyFile ? fs.readFileSync(tls.clientKeyFile) : undefined,
    };
    transport = {
      dispatcher: forGlobalFetch(
        new Agent({
          ...NODE_FETCH_DISPATCHER_OPTIONS,
          connect: options,
        }),
      ),
      httpsAgent: new https.Agent({ keepAlive: true, ...options }),
    };
    tlsTransports.set(tls, transport);
  }
  return transport;
}

class NodePlatformAdapter implements PlatformAdapter {
  supportsGrpc(): boolean {
    return true;
  }

  getUserAgent(): string {
    const osType = os.type();
    const osRelease = os.release();
    const osArch = os.machine();
    return `spice.js/${VERSION} (${osType}/${osRelease} ${osArch})`;
  }

  getPlatformName(): string {
    // Detect serverless/edge platforms based on environment variables
    if (process.env.AWS_LAMBDA_FUNCTION_NAME) {
      return `AWS Lambda ${process.env.AWS_EXECUTION_ENV || 'unknown'} Node.js ${process.version}`;
    }
    if (process.env.VERCEL) {
      return `Vercel ${process.env.VERCEL_ENV || 'unknown'} Node.js ${process.version}`;
    }
    if (process.env.NETLIFY) {
      return `Netlify Node.js ${process.version}`;
    }
    const edgeRuntime = edgeRuntimeName();
    if (typeof edgeRuntime !== 'undefined') {
      return `Vercel Edge Runtime ${edgeRuntime}`;
    }
    if (process.env.DENO_DEPLOYMENT_ID) {
      return `Deno Deploy ${process.version}`;
    }
    // Cloudflare Workers would use the browser adapter, not this one

    // Default: Node.js runtime information
    return `Node.js ${process.version} ${process.platform} ${process.arch}`;
  }

  async fetch(url: string, options: FetchOptions): Promise<FetchResponse> {
    const transport = transportFor(options.tls);
    let response: NodeFetchResponse;
    if (hasGlobalFetch()) {
      // Undici reads `dispatcher`; the DOM RequestInit type does not declare it.
      const init = {
        headers: { ...options.headers },
        method: options.method,
        body: options.body,
        signal: options.signal,
        dispatcher: transport.dispatcher,
      };
      response = await globalThis.fetch(url, init);
    } else {
      // Loaded only here, as a fallback: compiled to CommonJS this is the same
      // lazy require('node-fetch').
      const nodeFetch = await import('node-fetch');
      const fetchFn = nodeFetch.default ?? nodeFetch;
      const fetchOptions: NodeFetchRequestInit = {
        headers: new nodeFetch.Headers(options.headers),
        method: options.method,
        body: options.body,
        signal: options.signal,
      };
      if (url.startsWith('https://')) {
        fetchOptions.agent = transport.httpsAgent;
      }
      response = await fetchFn(url, fetchOptions);
    }

    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      headers: {
        get: (name: string) => response.headers.get(name),
      },
      text: () => response.text(),
      json: () => response.json(),
    };
  }
}

export const platform: PlatformAdapter = new NodePlatformAdapter();
