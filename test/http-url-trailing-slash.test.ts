/**
 * Unit tests for an httpUrl that ends in a slash.
 * A Spice runtime answers 404 to a path that begins with two slashes.
 */

import { SpiceClient } from '../src';

const mockFetch = jest.fn();

const httpResponse = (status: number, body: unknown): unknown => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: '',
  headers: { get: () => null },
  json: async () => body,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

describe.each(['http://localhost:8090/', 'http://localhost:8090//'])(
  'SpiceClient with httpUrl %s',
  (httpUrl) => {
    let client: SpiceClient;

    beforeEach(() => {
      client = new SpiceClient({ httpUrl });
      (client as any)._platform = { fetch: mockFetch };
      mockFetch.mockReset();
    });

    it('requests /v1/status', async () => {
      mockFetch.mockResolvedValue(httpResponse(200, []));
      await client.runtimeStatus();
      expect(mockFetch.mock.calls[0][0]).toBe(
        'http://localhost:8090/v1/status',
      );
    });

    it('requests /health', async () => {
      mockFetch.mockResolvedValue(httpResponse(200, 'ok'));
      await client.isSpiceHealthy();
      expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:8090/health');
    });

    it('requests /v1/ready', async () => {
      mockFetch.mockResolvedValue(httpResponse(200, 'ready'));
      await client.isSpiceReady();
      expect(mockFetch.mock.calls[0][0]).toBe('http://localhost:8090/v1/ready');
    });

    it('requests the dataset refresh path', async () => {
      mockFetch.mockResolvedValue(httpResponse(201, {}));
      await client.refreshDataset('orders');
      expect(mockFetch.mock.calls[0][0]).toBe(
        'http://localhost:8090/v1/datasets/orders/acceleration/refresh',
      );
    });

    it('still pairs the Flight address with the HTTP host', () => {
      expect((client as any)._flightUrl).toBe('localhost:50051');
    });
  },
);
