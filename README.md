# spice.js

Spice.ai client library for Node.JS

See full documentation at [docs.spice.ai](https://docs.spice.ai/sdks/node.js-sdk).

## Installation

`npm install @spiceai/spice` or `yarn add @spiceai/spice`

## Usage

### High-Performance Apache Arrow Flight Query with <https://spice.ai> cloud

```js
import { SpiceClient } from '@spiceai/spice';

const main = async () => {
  const spiceClient = new SpiceClient({
    apiKey: 'API_KEY', // spice.ai api key,
    httpUrl: 'https://data.spiceai.io',
    flightUrl: 'flight.spiceai.io:443',
  });
  const table = await spiceClient.sql('SHOW TABLES;');
  console.table(table.toArray());
};

main();
```

Querying data is done through a `SpiceClient` object that initializes the connection with Spice endpoint. `SpiceClient` has the following arguments:

- `apiKey` (string, optional): API key to authenticate with the endpoint.
- `flightUrl` (string, optional): URL of the Flight endpoint to use (default: `127.0.0.1:50051`)
- `httpUrl` (string, optional): URL of the HTTP endpoint to use (default: `http://127.0.0.1:8090`). A trailing slash is ignored.
- `logging` (boolean, optional): Enable or disable logging output (default: `true`). Set to `false` to silence all library console output.

The runtime serves Flight and the HTTP API as one deployment, so the two endpoints
are resolved together: naming one leaves the other pointing at the same runtime.
Give only `flightUrl: 'flight.spiceai.io:443'` and the HTTP calls — health, readiness,
status, `refreshDataset`, `search`, `nsql`, active and async queries — address
Spice Cloud too; give only `httpUrl: 'http://127.0.0.1:8090'` and queries go to the
local Flight endpoint. Only the local runtime and Spice Cloud have a known pairing;
any other address may serve its HTTP API elsewhere, so name both when self-hosting.

An endpoint given as an empty or blank string is rejected when the client is
constructed, rather than read as unset. Pass `undefined`, not `''`, for an endpoint
you have not configured. An environment variable can be passed through as it is —
`flightUrl: process.env.SPICE_FLIGHT_URL` is `undefined` when the variable is unset,
and an error when it is set but empty — but don't default it with `?? ''`, and don't
turn `''` into `undefined` with `|| undefined`.

Read more about the Spice.ai Apache Arrow Flight API at [docs.spice.ai](https://docs.spice.ai/api/sql-query-api/apache-arrow-flight-api).

### Usage with locally running [spice runtime](https://github.com/spiceai/spiceai)

Follow the [quickstart guide](https://docs.spiceai.org/getting-started) to install and run spice locally

```js
import { SpiceClient } from '@spiceai/spice';

const main = async () => {
  // uses connection to local runtime by default
  const spiceClient = new SpiceClient();

  // or use custom connection params:
  // const spiceClient = new SpiceClient({
  //   httpUrl: 'http://my_spice_http_host',
  //   flightUrl: 'my_spice_flight_host',
  // });

  const table = await spiceClient.sql(
    'SELECT trip_distance, total_amount FROM taxi_trips ORDER BY trip_distance DESC LIMIT 10;',
  );
  console.table(table.toArray());
};

main();
```

### Automatic Transport Selection

The SpiceClient automatically selects the best available transport protocol in this order:

1. **Arrow Flight SQL** - gRPC protocol with server-side parameter binding
2. **HTTP/HTTPS** - Fallback for browser environments or when Flight is unavailable

For parameterized queries, the SDK provides secure parameter binding:

```js
// Parameterized query using Flight SQL or HTTP
const table = await client.sql(
  'SELECT * FROM taxi_trips WHERE passenger_count = $1 AND trip_distance > $2 LIMIT 10',
  { parameters: [2, 5.0] },
);
```

The SDK handles all protocol negotiation automatically - you just write standard SQL with parameters.

The Flight client accepts messages of up to 100 MiB, the same limit the runtime applies to messages it receives.
The runtime sends each record batch as one message, so a batch of wide rows (nested columns, long strings) can be larger than gRPC's default of 4 MiB.

On Node.js, the Flight client opens each channel with a 16 MiB HTTP/2 flow-control window.
gRPC's default window is 64 KiB, which on a high-latency link (for example, to Spice Cloud) limits a streamed result to about 64 KiB per round trip.
Set `flightFlowControlWindow` to change the window, or pass other `@grpc/grpc-js` channel options with `flightChannelOptions`; these override the client's defaults:

```js
const client = new SpiceClient({
  apiKey: 'API_KEY',
  flightFlowControlWindow: 32 * 1024 * 1024, // bytes, 65535 to 2147483647 (default 16 MiB)
  flightChannelOptions: { 'grpc.keepalive_time_ms': 30000 },
});
```

#### 64-bit integers over HTTP

Int64/UInt64 values outside JavaScript's safe integer range (±(2^53 - 1)) are returned exactly on every transport, including `httpOnly` mode and the HTTP fallback:

- `sql()` returns them as `bigint` in an `Int64` (or `Uint64`) column, as Arrow Flight does. Over HTTP, a column is typed `Int64` only when it holds such a value; integer columns that fit the safe range keep their previous `Float64`/`number` type. A List or Struct value holding such an integer is returned as exact JSON text.
- `sqlJson()` returns them as exact decimal strings (for example `"9007199254740993"`); safe-range integers stay `number`s.

Columns the server declares as Int8/Int16/Int32 or UInt8/UInt16/UInt32 are typed that way over HTTP (as on Arrow Flight) instead of `Float64`; their values stay `number`s.

#### Decimals over HTTP

Decimal128/Decimal256 values are exact on every transport. The HTTP path requests the SQL v1 JSON format (which carries the result schema) and decodes decimal columns without going through a double:

- `sql()` returns a `Decimal` column with the declared precision and scale, holding the same unscaled integers Arrow Flight returns (for example `999999999999999999` for `9999999999999999.99` in a `Decimal(18, 2)` column). Apply the column's `type.scale` to format them.
- `sqlJson()` returns a `number` when a double holds the value exactly (`12.34`) and the exact decimal text otherwise (`"9999999999999999.99"`, `"9999999999999999999999999999.9999999999"`).
- `toArray()` on a `sql()` result follows the same rule as `sqlJson()`, over HTTP and Arrow Flight alike: decimals that a double cannot hold are exact text instead of a rounded `number`.
- Decimals nested inside a List or Struct value are still returned as `number`s.

### Cancelling a query

Pass an `AbortSignal` to cancel a query. Over HTTP the request is aborted; over
Arrow Flight the result stream is cancelled. An aborted query is never retried.

```js
// Give the query five seconds, then cancel it
const table = await client.sql('SELECT * FROM taxi_trips', {
  signal: AbortSignal.timeout(5000),
});

// Or cancel it yourself
const controller = new AbortController();
const pending = client.sqlJson('SELECT * FROM taxi_trips', {
  signal: controller.signal,
});
controller.abort();
```

The promise rejects with the signal's own `reason` — a `TimeoutError` from
`AbortSignal.timeout()`, an `AbortError` from a bare `controller.abort()`, or
whatever value you pass to `abort(reason)`. Branch on `err.name`; an aborted
query is never retried.

Racing the returned promise against a timer is not equivalent: that only stops
your code waiting for the result, while the query keeps running, so a retry or
a subsequent call stacks more work on top of it.

Over Arrow Flight the SDK also asks the runtime to stop executing the query it
started. Over HTTP, aborting ends the request but the runtime may still run the
statement to completion — cancel it explicitly with `cancelActiveQuery()` if
that matters.

### Search

`search()` runs vector similarity, keyword, and hybrid search against datasets that have
an embedding column and a loaded embedding model.

```js
const results = await client.search('trips near the airport', {
  datasets: ['taxi_trips'],
  limit: 5,
  additional_columns: ['trip_distance'],
  keywords: ['airport'],
});

console.log(`${results.results.length} matches in ${results.duration_ms}ms`);

for (const match of results.results) {
  console.log(match.dataset, match.score, match.primary_key, match.data);
}
```

Each match carries the `dataset` it was found in, its similarity `score`, the matched
column values in `matches`, the dataset's `primary_key`, any `additional_columns` you
requested in `data`, and `metadata`. The four object fields are always present — they
default to `{}` when the runtime returns nothing for them, so you can read into them
without a guard.

## Upgrading from v2 to v3

Version 3.0 represents a major evolution of the SDK with cross-platform support, new APIs, and enhanced reliability.

### Quick Start: Code Changes Required

**Minimum Node.js Version: 22.19+**

```bash
# Check your Node.js version
node --version

# Upgrade if needed (using nvm)
nvm install 22
nvm use 22
```

**If upgrading from v1.x: Update parameter names from snake_case to camelCase**

```typescript
// ❌ v1.x (snake_case)
const client = new SpiceClient({
  api_key: 'your-api-key',
  http_url: 'https://data.spiceai.io',
  flight_url: 'flight.spiceai.io:443',
});

// ✅ v2.x/v3.x (camelCase)
const client = new SpiceClient({
  apiKey: 'your-api-key',
  httpUrl: 'https://data.spiceai.io',
  flightUrl: 'flight.spiceai.io:443',
});
```

**If upgrading from v1.x: Replace removed async query methods**

```typescript
// ❌ v1.x
const response = await client.queryAsync('my-query', sql, webhookUrl);
const results = await client.getQueryResults(response.query_id);

// ✅ v3.x
const table = await client.sql(sql);
// Or for JSON results:
const results = await client.sqlJson(sql);
```

**Package Installation**

```bash
npm install @spiceai/spice@latest
```

### What's New in v3

- ✅ **Browser Support**: Use the SDK directly in web applications with automatic platform detection
- ✅ **Platform-Optimized**: Node.js uses Apache Arrow Flight (gRPC), browsers use HTTP API
- ✅ **New Query Methods**: `sql()`, `sqlJson()`, and `nsql()` for flexible querying
- ✅ **Health Checks**: `isSpiceHealthy()` and `isSpiceReady()` for monitoring
- ✅ **Runtime Status**: `runtimeStatus()` for per-component state
- ✅ **Dataset Refresh**: `refreshDataset()` for on-demand dataset updates
- ✅ **HTTP Fallback**: Automatic fallback to HTTP in serverless environments
- ✅ **Proto Auto-Download**: Flight proto file automatically downloaded and cached when missing
- ✅ **TypeScript Strict Mode**: Enhanced type safety throughout the codebase
- ✅ **Updated Dependencies**: Apache Arrow 21.0.0, @grpc/grpc-js 1.14.0, TypeScript 5.7.2

### Breaking Changes (Detailed)

#### 1. Minimum Node.js Version

**v2.x**: Node.js 18+  
**v3.x**: Node.js 20+ through v3.3.0; Node.js 22.19+ after v3.3.0, which Undici 8 requires

```bash
# Check your Node.js version
node --version

# Upgrade if needed
nvm install 22
nvm use 22
```

#### 2. Package Structure (v3.0.2)

The package now includes separate builds for different platforms:

**v2.x**: Single build at `dist/`

```
dist/
  index.js
  client.js
  ...
```

**v3.x**: Platform-specific builds

```
dist/
  node/       # Node.js with gRPC support
  browser/    # Browser with HTTP-only
```

The correct version is automatically loaded via package.json `exports` field. **No code changes needed** unless you were importing from `dist/` directly.

```typescript
// ✅ Recommended (works in v2 and v3)
import { SpiceClient } from '@spiceai/spice';

// ❌ Don't do this (breaks in v3)
import { SpiceClient } from '@spiceai/spice/dist/client';
```

#### 3. Parameter Naming Convention (v2.0.0)

**v1.x**: snake_case parameters

```typescript
const client = new SpiceClient({
  api_key: 'your-api-key',
  http_url: 'https://data.spiceai.io',
  flight_url: 'flight.spiceai.io:443',
});
```

**v2.x/v3.x**: camelCase parameters

```typescript
const client = new SpiceClient({
  apiKey: 'your-api-key', // was: api_key
  httpUrl: 'https://data.spiceai.io', // was: http_url
  flightUrl: 'flight.spiceai.io:443', // was: flight_url
});
```

This applies to all configuration parameters including `apiKey`, `httpUrl`, `flightUrl`, and method options like `refreshDataset()`.

#### 4. Constructor Changes (v2.0.0)

**v1.x**: API key only

```typescript
const client = new SpiceClient('your-api-key');
```

**v2.x/v3.x**: Configuration object (API key string still supported for backwards compatibility)

```typescript
// New recommended way
const client = new SpiceClient({
  apiKey: 'your-api-key',
  httpUrl: 'https://data.spiceai.io',
  flightUrl: 'flight.spiceai.io:443',
});

// Still works (backwards compatible)
const client = new SpiceClient('your-api-key');
```

#### 5. Removed Methods (v2.0+)

If you're upgrading from v1.x, these methods were removed in v2.0:

- ❌ `queryAsync()`, `getQueryResults()`, `getQueryResultsAll()`, `getQueryResultsFromNotification()`

**Migration:** Use `sql()` or `sqlJson()` for direct queries instead of the old async query pattern.

### New Features You Can Use

#### 1. Modern Query Methods

```typescript
// Recommended: sql() with Apache Arrow
const table = await client.sql('SELECT * FROM my_table LIMIT 10');
console.table(table.toArray());

// Streaming for large results
await client.sql('SELECT * FROM large_table', (chunk) => {
  console.log('Chunk:', chunk.numRows, 'rows');
});

// JSON results with schema
const result = await client.sqlJson('SELECT name, age FROM users');
console.log(`${result.row_count} rows`, result.data);

// Natural language queries
const result = await client.nsql('Show top 10 customers by revenue');
console.log('Generated SQL:', result.sql);
console.log('Results:', result.data);
```

#### 2. Health Check Methods

```typescript
// Check if Spice runtime is healthy (unauthenticated)
const isHealthy = await client.isSpiceHealthy();

// Check if ready to accept queries (authenticated)
const isReady = await client.isSpiceReady();

// Wait for Spice to be ready before querying
async function waitForSpice(client, maxAttempts = 10) {
  for (let i = 0; i < maxAttempts; i++) {
    if (await client.isSpiceReady()) return true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}
```

#### 3. Dataset Refresh

```typescript
// Basic refresh
await client.refreshDataset('my_dataset');

// Advanced with options
await client.refreshDataset('my_dataset', {
  refresh_mode: 'append',
  refresh_sql: 'SELECT * FROM source WHERE updated_at > NOW() - INTERVAL 1 DAY',
  refresh_jitter_max: '1s',
});
```

#### 4. Browser Usage

```typescript
// Works in browser environments!
import { SpiceClient } from '@spiceai/spice';

const client = new SpiceClient({
  apiKey: 'your-api-key',
  httpUrl: 'https://data.spiceai.io',
});

const result = await client.sql('SELECT * FROM my_table LIMIT 10');
console.table(result.toArray());
```

### Migration Checklist

**Required:**

- [ ] Verify Node.js version is 22.19 or higher
- [ ] Update to v3: `npm install @spiceai/spice@latest`
- [ ] Test your application

**Recommended:**

- [ ] Use `sql()` instead of `query()` — `query()` now submits async jobs; see the Async queries section
- [ ] Add health checks with `isSpiceHealthy()` and `isSpiceReady()`
- [ ] Try `nsql()` for natural language queries
- [ ] Use `refreshDataset()` for on-demand dataset refresh

**If deploying to browsers:**

- [ ] Test the browser build
- [ ] Ensure your bundler supports package.json `exports` field

**If upgrading from v1.x:**

- [ ] Replace `queryAsync()`, `getQueryResults()`, etc. with `sql()` or `sqlJson()`
- [ ] Update `new SpiceClient('api-key')` to config object if needed

### No Changes Required For

If you're using these standard patterns, your code will work without changes:

✅ `SpiceClient` initialization with API key string or config object  
✅ Connection retry configuration via `setMaxRetries()`  
✅ Custom headers  
✅ Flight and HTTP URL configuration

### Upgrading

```bash
# Upgrade to v3.x
npm install @spiceai/spice@latest

# Or with yarn
yarn add @spiceai/spice@latest

# Or with pnpm
pnpm add @spiceai/spice@latest
```

### Troubleshooting

**Cannot find module '@spiceai/spice'**

- Ensure Node.js 22.19+ is installed
- Delete `node_modules` and reinstall: `rm -rf node_modules package-lock.json && npm install`

**Flight proto file not found in serverless environments**

- The SDK now automatically downloads and caches the proto file
- Ensure your deployment allows HTTPS requests to `data.spiceai.io`
- The SDK will automatically fallback to HTTP if gRPC fails

**Import errors in TypeScript**

- Ensure you're importing from `@spiceai/spice`, not internal paths
- Update `tsconfig.json` with `"moduleResolution": "node16"` or `"bundler"`

### Need Help?

- 📖 [Full Documentation](https://docs.spice.ai/sdks/node.js-sdk)
- 💬 [Join our Slack](http://spiceai.org/slack)
- 🐛 [Report Issues](https://github.com/spiceai/spice.js/issues)
- 📝 [View Changelog](https://github.com/spiceai/spice.js/releases)
- 📦 [npm Package](https://www.npmjs.com/package/@spiceai/spice)

## API Methods

### `sql(query: string, options?: SqlQueryOptions, onData?: callback)` - Execute SQL queries

The `sql()` method executes SQL queries and returns results as Apache Arrow tables. This is the recommended method for querying data.

```js
// Full result (recommended for most use cases)
const table = await spiceClient.sql('SELECT * FROM my_table LIMIT 10');
console.table(table.toArray());

// Streaming results (for large datasets)
await spiceClient.sql('SELECT * FROM large_table', (chunk) => {
  console.log('Received chunk with', chunk.numRows, 'rows');
  // Process chunk immediately
});
```

#### `sqlJson(query: string)` - Execute SQL queries with JSON results

The `sqlJson()` method executes SQL queries and returns results in a JSON format with schema information.

```js
const result = await spiceClient.sqlJson('SELECT name, age FROM users LIMIT 5');

console.log(`Returned ${result.row_count} rows`);
console.log('Schema:', result.schema);
console.log('Data:', result.data);
console.log(`Query took ${result.execution_time_ms}ms`);

// Access individual rows
result.data.forEach((row) => {
  console.log(`${row.name} is ${row.age} years old`);
});
```

The response includes:

- `row_count`: Number of rows returned
- `schema`: Schema information with field names and types
- `data`: Array of row objects (integers outside ±(2^53 - 1) and decimals a double cannot hold are exact strings)
- `execution_time_ms`: Query execution time in milliseconds

#### Custom Headers

Both `sql()` and `sqlJson()` methods support passing custom headers that are automatically translated to the appropriate transport mechanism:

- **HTTP headers** when using HTTP transport
- **Flight metadata** when using gRPC/Arrow Flight transport

```js
// Define custom headers
const headers = {
  'X-Custom-Header': 'custom-value',
  'X-Request-ID': '12345',
  'X-Tenant-ID': 'tenant-abc',
};

// Use with sql() - headers as 3rd parameter
const table = await spiceClient.sql(
  'SELECT * FROM my_table LIMIT 10',
  undefined, // no streaming callback
  headers, // custom headers
);

// Use with sqlJson() - headers as 2nd parameter
const result = await spiceClient.sqlJson(
  'SELECT * FROM my_table LIMIT 10',
  headers, // custom headers
);

// With streaming and custom headers
await spiceClient.sql(
  'SELECT * FROM large_table',
  (chunk) => {
    console.log('Chunk received:', chunk.numRows, 'rows');
  },
  headers, // custom headers
);
```

**TypeScript usage:**

```typescript
import { SpiceClient, QueryHeaders } from '@spiceai/spice';

const headers: QueryHeaders = {
  'X-Custom-Header': 'value',
  'X-Request-ID': '12345',
};

const result = await spiceClient.sqlJson('SELECT * FROM table', headers);
```

This is useful for:

- Request tracking and correlation
- Multi-tenancy scenarios
- Custom authentication/authorization
- Passing context to query execution

#### `isSpiceHealthy()` - Check Spice runtime health

The `isSpiceHealthy()` method checks if the Spice runtime is healthy. This endpoint is **unauthenticated** and does not require an API key.

```js
const isHealthy = await spiceClient.isSpiceHealthy();
if (isHealthy) {
  console.log('✅ Spice runtime is healthy');
} else {
  console.log('❌ Spice runtime is unhealthy');
}
```

#### `isSpiceReady()` - Check if Spice is ready

The `isSpiceReady()` method checks if the Spice runtime is ready to accept requests. This endpoint is **authenticated** and requires an API key if configured on the Spice runtime.

```js
const isReady = await spiceClient.isSpiceReady();
if (isReady) {
  console.log('✅ Spice is ready to accept queries');
} else {
  console.log('❌ Spice is not ready yet');
}

// Example: Wait for Spice to be ready before querying
async function waitForSpice(maxAttempts = 10) {
  for (let i = 0; i < maxAttempts; i++) {
    if (await spiceClient.isSpiceReady()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return false;
}

if (await waitForSpice()) {
  const result = await spiceClient.sql('SELECT * FROM my_table');
}
```

#### `runtimeStatus()` - Per-component runtime status

The `runtimeStatus()` method reports the status of each runtime connection. Where `isSpiceReady()` collapses the whole runtime to one boolean, this reports per-component state, so a runtime that is still initializing can be told apart from one whose Flight endpoint is failing.

```js
const details = await spiceClient.runtimeStatus();
for (const d of details) {
  console.log(`${d.name} @ ${d.endpoint}: ${d.status}`);
}
// http @ http://127.0.0.1:8090: Ready
// flight @ 127.0.0.1:50051: Ready
// metrics @ N/A: Disabled

// Example: fail fast when the data path specifically is unhealthy
const flight = details.find((d) => d.name === 'flight');
if (flight && flight.status !== 'Ready') {
  throw new Error(`Flight endpoint is ${flight.status}`);
}
```

Each entry is a `ConnectionDetails`:

- `name`: the connection — `'http'`, `'flight'`, `'metrics'` or `'opentelemetry'`
- `endpoint`: where it is served, or `'N/A'` when the component is disabled
- `status`: a `ComponentStatus` — `'Initializing'`, `'Ready'`, `'Disabled'`, `'Error'`, `'Refreshing'`, `'ShuttingDown'` or `'NotLoaded'`. A status added by a newer runtime is passed through rather than dropped.

#### `refreshDataset(dataset: string, options?)` - Trigger dataset refresh

The `refreshDataset()` method triggers an on-demand refresh for an accelerated dataset.
`refreshAcceleration()`, its earlier name, still works as a deprecated alias.

```js
// Basic refresh
const result = await spiceClient.refreshDataset('my_dataset');
console.log(result.message);

// Refresh with custom options
const result = await spiceClient.refreshDataset('my_dataset', {
  refresh_mode: 'full', // 'full', 'append', 'changes', or 'disabled'
  refresh_sql: 'SELECT * FROM source WHERE updated_at > NOW() - INTERVAL 1 DAY',
  refresh_jitter_max: '1s',
});
```

Options:

- `refresh_mode`: Controls how data is refreshed ('full', 'append', 'changes', 'disabled')
- `refresh_sql`: Custom SQL query to use for the refresh
- `refresh_jitter_max`: Maximum jitter time for refresh scheduling

#### `listActiveQueries()` / `cancelActiveQuery(queryId)` - List and cancel running queries

`listActiveQueries()` reports the synchronous queries this client currently has running — those started by `sql()`, `sqlJson()`, FlightSQL, `nsql()` and `search()`, but not `query()`'s async jobs (see `listQueries()` for those) — and `cancelActiveQuery()` stops one by id.

The runtime does not hand a query's id back to the client that submitted it, so the two are used together: list to find the query, then cancel it. Both are scoped to the caller, so a client only ever sees and cancels its own queries.

```js
const queries = await spiceClient.listActiveQueries();

for (const query of queries) {
  console.log(`${query.query_id} [${query.protocol}] ${query.sql_preview}`);
  console.log(`  started at ${new Date(query.started_at_ms).toISOString()}`);
}

// Cancel a long-running query by id.
if (queries.length > 0) {
  const result = await spiceClient.cancelActiveQuery(queries[0].query_id);
  console.log(`${result.query_id} is now ${result.status}`);
}
```

Each `ActiveQuery` carries `query_id`, `protocol` (`http`, `flight`, `flightsql`, or `internal`), a truncated `sql_preview`, and `started_at_ms` as milliseconds since the Unix epoch.

`cancelActiveQuery()` throws when the id is not a UUID, when the API key lacks write access, or when no such query is running — including the case where the id belongs to a different caller, which the runtime reports as not found rather than cancelling.

The boundary is the **caller's identity, not the client instance**: the runtime scopes both `listActiveQueries()` and `cancelActiveQuery()` to the authenticated principal. Two clients using the same API key therefore share one set and can cancel each other's queries, and unauthenticated requests all share the runtime's public scope. Do not rely on one `SpiceClient` seeing only its own queries.

Both work on Node and in the browser, since they use the HTTP control plane rather than Flight.

#### `nsql(request)` - Natural language to SQL (NSQL)

The `nsql()` method converts natural language queries into SQL and executes them, returning both the results and the generated SQL.

```js
// Basic natural language query
const result = await spiceClient.nsql(
  'Show me the top 5 customers by total sales',
);

console.log('Generated SQL:', result.sql);
console.log('Results:', result.data);
console.log(`Returned ${result.row_count} rows`);

// Advanced usage with options
const result = await spiceClient.nsql(
  'What are the average trip distances by payment type?',
  {
    datasets: ['taxi_trips'], // Limit to specific datasets
    model: 'nql', // Name of a model in the Spicepod; optional when it has exactly one
    sample_data_enabled: true, // Send sample rows to the model (off when omitted)
  },
);

// Access the generated SQL
console.log('AI generated this SQL:', result.sql);

// Process results
result.data.forEach((row) => {
  console.log(row);
});
```

Parameters:

- `query` (required): The natural language query to convert to SQL
- `options` (optional): Configuration object with the following properties:
  - `datasets` (optional): Array of dataset names to sample from, or `null` to use all datasets
  - `model` (optional): Name of the model to use for SQL generation. When omitted, the runtime uses the only compatible model in the Spicepod and returns an error if there is not exactly one. Runtimes before v2.0.0 look for a model named `"nql"` instead.
  - `sample_data_enabled` (optional): Whether to include sample rows from the datasets in the model's context. It can improve the generated SQL at the cost of sending data values to the model. When omitted, the runtime's default applies: `false` from runtime v2.0.0, `true` before it. Pass `false` to keep sampling off on any runtime version.

The response includes:

- `row_count`: Number of rows returned
- `schema`: Schema information with field names and types
- `data`: Array of row objects
- `sql`: The SQL query generated by the AI model

#### `nsqlGenerateSql(query, options)` - Generate SQL without running it

`nsqlGenerateSql()` takes the same arguments as `nsql()`, but only generates the SQL — it never runs it. Use it to inspect or edit the query before running it, or to run it through `sql()`/`sqlJson()` for Arrow-typed results instead of `nsql()`'s decoded JSON rows.

```js
const generatedSql = await spiceClient.nsqlGenerateSql(
  'Show me the top 5 customers by total sales',
);

console.log(generatedSql); // "SELECT ... FROM ... ORDER BY ... LIMIT 5"

// Run it yourself once you're happy with it
const table = await spiceClient.sql(generatedSql);
```

#### `query(sql, options)` / `queryWithParams(sql, parameters)` - Async queries

**Breaking change:** `query()` no longer executes synchronously. It now submits the query for asynchronous execution via the runtime's `/v1/queries` API and returns an `AsyncQuery` handle. Use `sql()` for the normal synchronous, streaming path — including with parameters, via `sql()`'s existing `options.parameters`.

Async queries require the runtime to be running in distributed/scheduler mode (`spiced --role scheduler` with `runtime.scheduler.state_location` configured).

```js
const job = await spiceClient.query('SELECT * FROM large_table');

// Wait for completion and fetch results as an Arrow Table
const table = await job.results();

// Or poll manually
const status = await job.status(); // 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'CLOSED'
await job.waitForCompletion({ timeoutMs: 60_000 });
await job.cancel();

// Parameterized
const job2 = await spiceClient.queryWithParams(
  'SELECT * FROM large_table WHERE status = $1',
  ['active'],
);
```

`listQueries({ status?, limit? })` lists async jobs submitted to the runtime — distinct from `listActiveQueries()`, which lists synchronous queries.

### Connection retry

From [version 1.0.1](https://github.com/spiceai/spice.js/releases/tag/v1.0.1) the `SpiceClient` implements connection retry mechanism (3 attempts by default).
The number of attempts can be configured via `setMaxRetries`:

```js
const spiceClient = new SpiceClient('API_KEY');
spiceClient.setMaxRetries(5); // Setting to 0 will disable retries
```

Retries are performed for connection and system internal errors. It is the SDK user's responsibility to properly
handle other errors, for example RESOURCE_EXHAUSTED (HTTP 429).

### Fallback behavior

The `SpiceClient` automatically handles environments where Apache Arrow Flight gRPC cannot be used (e.g., serverless environments like AWS Lambda, Vercel, Netlify). The fallback strategy is:

1. **Preferred**: Uses Apache Arrow Flight (gRPC) with gzip compression for optimal performance
2. **Automatic**: If the Flight proto file is missing, it's automatically downloaded from `https://data.spiceai.io/v1/proto/flight` and cached
3. **Fallback**: If gRPC cannot be initialized, automatically falls back to the HTTP `/v1/sql` endpoint

Both gRPC and HTTP modes support compression (gzip, deflate) to reduce bandwidth usage. This ensures the SDK works efficiently in any environment without configuration changes.

### TLS and mTLS (Node.js only)

> **Note:** mTLS (client certificate authentication) is an [Enterprise](https://docs.spice.ai/docs/enterprise) feature of the Spice.ai runtime.

The client accepts PEM certificate file paths for custom server verification and mutual TLS:

```js
const client = new SpiceClient({
  flightUrl: 'my-spice-host:50051',
  httpUrl: 'https://my-spice-host:8090',
  tlsRootCertFile: './certs/ca.pem', // custom CA for server verification (optional)
  tlsClientCertFile: './certs/client.pem', // ┐ provide both to enable mTLS
  tlsClientKeyFile: './certs/client.key', //  ┘
});
```

- `tlsRootCertFile` replaces the system certificate store for both the gRPC and HTTP transports, so `isSpiceReady()`, `refreshDataset()`, `runtimeStatus()` and the other HTTP calls trust the same private CA as queries.
- `tlsClientCertFile` and `tlsClientKeyFile` must be provided together; the client certificate is presented during the TLS handshake on both the gRPC and HTTP transports.
- The Spice runtime must be configured with `client_auth_mode: request` or `required`. See the [mTLS cookbook recipe](https://github.com/spiceai/cookbook/tree/trunk/mtls) for a complete walkthrough.

## Advanced

### Parameterized Queries

The SpiceClient automatically supports parameterized queries through its `.sql()` method. Parameters are handled transparently using the best available protocol (Flight SQL → HTTP).

**Basic usage:**

```js
import { SpiceClient } from '@spiceai/spice';

const client = new SpiceClient({
  apiKey: 'YOUR_API_KEY',
  httpUrl: 'https://data.spiceai.io',
  flightUrl: 'flight.spiceai.io:443',
});

// Positional parameters (using $1, $2, etc.)
const table = await client.sql(
  'SELECT * FROM taxi_trips WHERE trip_distance > $1 AND passenger_count >= $2 LIMIT 10',
  { parameters: [5.0, 2] },
);

console.table(table.toArray());
```

Named parameters work too, using `$name` placeholders:

```js
const table = await client.sql(
  'SELECT * FROM taxi_trips WHERE passenger_count = $passengers LIMIT 10',
  { parameters: { passengers: 2 } },
);
```

**Transport Hierarchy:**

When parameters are provided, the SDK automatically:

1. **Uses Flight SQL** - Binds parameters server-side via a prepared statement
2. **Falls back to HTTP** - Sends parameters as JSON if Flight is unavailable

Both paths bind on the server: values travel separately from the SQL text, as a typed
Arrow record batch over Flight or as JSON over HTTP. Nothing is substituted into the
query string on the client.

**Key benefits:**

- **SQL Injection Prevention**: Values are bound, never concatenated into the SQL text
- **Type Safety**: Parameters keep their declared Arrow types end to end
- **Range Checks**: An integer parameter outside the range of its type, such as `Param.int8(300)` or a `bigint` past 64 bits, throws a `ParameterRangeError` instead of binding a different number. So does a `Param.date32`, `Param.date64`, `Param.time32` or `Param.time64` count that is fractional, `NaN`, or outside its type, including an invalid `Date` and a time of day outside 0 to 24 hours. A `Param.fixedSizeBinary` value that is not a `Uint8Array` or `Buffer` of exactly `byteWidth` bytes throws it too, instead of being cut or padded with zeros. Over Arrow Flight, a finite `Param.float32` or `Param.float16` value past the type's range (for example `Param.float32(1e300)`) throws it instead of being bound as `Infinity`, and so does a string with an unpaired UTF-16 surrogate, which would be bound with U+FFFD in its place. A `Param.float16` value in range is bound as the nearest Float16 value. A `Param.decimal128` or `Param.decimal256` value that is not a number, has more fractional digits than its scale, or does not fit its precision throws it, as does a precision or scale outside the type's range and a `Param.timestamp` count outside the 64-bit range of its unit. A parameter that cannot be encoded for Arrow Flight fails the query: it is never retried over HTTP, where the value has no declared type. A whole `number` past the Int64 range is bound as a Float64. `NaN` and `Infinity` are bound as Float64 over Arrow Flight; a JSON request over HTTP (`httpOnly`, the HTTP fallback, `query()`) cannot carry them and throws a `ParameterRangeError`. A JSON request also throws it for a `bigint` outside the Int64 range, such as `Param.uint64(18446744073709551615n)`: the runtime would bind it as a rounded Float64, where Arrow Flight binds the exact UInt64
- **Automatic fallback**: Works in all environments (Node.js and browser)

For more information, see [docs/PARAMETERIZED_QUERIES.md](./docs/PARAMETERIZED_QUERIES.md).

## Documentation

Check out our [API documentation](https://docs.spice.ai/sdks/node.js-sdk) to learn more about how to use the Node.js SDK.

## Performance

The SpiceClient is optimized for high-performance query execution. Performance tests verify that `.sql()` and `.sqlJson()` operations meet strict performance thresholds across various scenarios including type conversions, streaming, and concurrent queries.

To run performance tests:

```bash
npm run test:perf
```

For more details, see [docs/PERFORMANCE_TESTING.md](./docs/PERFORMANCE_TESTING.md).

## Development

### Environment Setup

For development and testing, you'll need to set up environment variables:

1. Copy the example environment file:

   ```bash
   cp .env.example .env
   ```

2. Edit `.env` and add your [Spice.ai](https://spice.ai) API key:

   ```env
   SPICEAI_API_KEY=your_api_key_here
   ```

The `.env` file is automatically loaded by the test suite and can be used by examples.

### Running Tests Locally

Run the tests with `make test`. For more information, see [CONTRIBUTING.md](./CONTRIBUTING.md)
