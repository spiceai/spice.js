/**
 * Tests for date/timestamp timezone handling in Arrow conversions
 */

import type { Table } from 'apache-arrow';
import { SpiceClient } from '../client-common';
import type { PlatformAdapter } from '../platform/types';
import type { RetryModule } from '../client-common';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** A value as a record of values; fails the test when it is not an object. */
function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`Expected an object, got ${String(value)}`);
  }
  return value;
}

/** A value as an array; fails the test when it is not one. */
function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`Expected an array, got ${String(value)}`);
  }
  return value;
}

/** A value as a string; fails the test when it is not one. */
function asString(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error(`Expected a string, got ${String(value)}`);
  }
  return value;
}

/** The rows of a result table, each as a record of its column values. */
function rowsOf(table: Table): Record<string, unknown>[] {
  const rows: unknown[] = table.toArray();
  return rows.map(asRecord);
}

// Mock platform adapter
const mockPlatform: PlatformAdapter = {
  getUserAgent: () => 'test-agent',
  getPlatformName: () => 'test',
  supportsGrpc: () => false,
  fetch: jest.fn(),
};

// Mock retry module
const mockRetry: RetryModule = {
  FLIGHT_QUERY_MAX_RETRIES: 3,
  dontRetry: jest.fn(),
  retryWithExponentialBackoff: jest
    .fn()
    .mockImplementation((operation: () => Promise<unknown>) => operation()),
};

describe('Timezone Conversions', () => {
  let client: SpiceClient;

  beforeEach(() => {
    client = new SpiceClient(
      {
        httpUrl: 'http://localhost:8090',
      },
      mockPlatform,
      mockRetry
    );
  });

  describe('Timestamp with timezone', () => {
    it('should preserve timezone info (keep Z suffix)', async () => {
      const mockResponse = {
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              schema: {
                fields: [
                  {
                    name: 'ts_with_tz',
                    data_type: 'Timestamp(Nanosecond, Some("UTC"))',
                    nullable: true,
                    dict_id: 0,
                    dict_is_ordered: false,
                    metadata: {},
                  },
                ],
              },
              data: [{ ts_with_tz: '2024-01-15T10:30:00.000Z' }],
            }),
          ),
      };

      (mockPlatform.fetch as jest.Mock).mockResolvedValue(mockResponse);

      const result = await client.sql('SELECT * FROM test');
      const rows = rowsOf(result);

      expect(rows[0].ts_with_tz).toBe('2024-01-15T10:30:00Z');
      expect(rows[0].ts_with_tz).toMatch(/Z$/); // Should end with Z
    });
  });

  describe('Timestamp without timezone', () => {
    it('should remove timezone info (no Z suffix)', async () => {
      const mockResponse = {
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              schema: {
                fields: [
                  {
                    name: 'ts_no_tz',
                    data_type: 'Timestamp(Nanosecond, None)',
                    nullable: true,
                    dict_id: 0,
                    dict_is_ordered: false,
                    metadata: {},
                  },
                ],
              },
              data: [{ ts_no_tz: '2024-01-15T10:30:00.000Z' }],
            }),
          ),
      };

      (mockPlatform.fetch as jest.Mock).mockResolvedValue(mockResponse);

      const result = await client.sql('SELECT * FROM test');
      const rows = rowsOf(result);

      expect(rows[0].ts_no_tz).toBe('2024-01-15T10:30:00');
      expect(rows[0].ts_no_tz).not.toMatch(/Z$/); // Should not end with Z
    });
  });

  describe('Date32/Date64 types', () => {
    it('should handle Date32 without timezone', async () => {
      const mockResponse = {
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              schema: {
                fields: [
                  {
                    name: 'date_col',
                    data_type: 'Date32',
                    nullable: true,
                    dict_id: 0,
                    dict_is_ordered: false,
                    metadata: {},
                  },
                ],
              },
              data: [{ date_col: '2024-01-15T00:00:00.000Z' }],
            }),
          ),
      };

      (mockPlatform.fetch as jest.Mock).mockResolvedValue(mockResponse);

      const result = await client.sql('SELECT * FROM test');
      const rows = rowsOf(result);

      expect(rows[0].date_col).toBe('2024-01-15T00:00:00');
      expect(rows[0].date_col).not.toMatch(/Z$/); // Date types don't have timezone
    });
  });

  describe('Nested structures with dates', () => {
    it('should preserve timezone in lists of timestamps', async () => {
      const mockResponse = {
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              schema: {
                fields: [
                  {
                    name: 'ts_list',
                    data_type: 'List',
                    nullable: true,
                    dict_id: 0,
                    dict_is_ordered: false,
                    metadata: {},
                    children: [
                      {
                        name: 'item',
                        data_type: 'Timestamp(Nanosecond, Some("UTC"))',
                        nullable: true,
                        dict_id: 0,
                        dict_is_ordered: false,
                        metadata: {},
                      },
                    ],
                  },
                ],
              },
              data: [
                {
                  ts_list: [
                    '2024-01-15T10:30:00.000Z',
                    '2024-01-16T15:45:00.000Z',
                  ],
                },
              ],
            }),
          ),
      };

      (mockPlatform.fetch as jest.Mock).mockResolvedValue(mockResponse);

      const result = await client.sql('SELECT * FROM test');
      const rows = rowsOf(result);

      // List is returned as JSON string
      const tsList: unknown = JSON.parse(asString(rows[0].ts_list));
      expect(tsList).toEqual(['2024-01-15T10:30:00Z', '2024-01-16T15:45:00Z']);
      asArray(tsList).forEach((ts) => {
        expect(ts).toMatch(/Z$/);
      });
    });

    it('should handle struct with mixed timezone timestamps', async () => {
      const mockResponse = {
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              schema: {
                fields: [
                  {
                    name: 'event',
                    data_type: 'Struct',
                    nullable: true,
                    dict_id: 0,
                    dict_is_ordered: false,
                    metadata: {},
                    children: [
                      {
                        name: 'created_at',
                        data_type: 'Timestamp(Nanosecond, Some("UTC"))',
                        nullable: true,
                        dict_id: 0,
                        dict_is_ordered: false,
                        metadata: {},
                      },
                      {
                        name: 'local_time',
                        data_type: 'Timestamp(Nanosecond, None)',
                        nullable: true,
                        dict_id: 0,
                        dict_is_ordered: false,
                        metadata: {},
                      },
                    ],
                  },
                ],
              },
              data: [
                {
                  event: {
                    created_at: '2024-01-15T10:30:00.000Z',
                    local_time: '2024-01-15T10:30:00.000Z',
                  },
                },
              ],
            }),
          ),
      };

      (mockPlatform.fetch as jest.Mock).mockResolvedValue(mockResponse);

      const result = await client.sql('SELECT * FROM test');
      const rows = rowsOf(result);

      const event = asRecord(rows[0].event);
      expect(event.created_at).toBe('2024-01-15T10:30:00Z');
      expect(event.created_at).toMatch(/Z$/);

      expect(event.local_time).toBe('2024-01-15T10:30:00');
      expect(event.local_time).not.toMatch(/Z$/); // Should not have Z without timezone
    });
  });

  describe('sqlJson timezone handling', () => {
    it('should preserve timezone in JSON response', async () => {
      const mockResponse = {
        ok: true,
        json: () =>
          Promise.resolve({
            schema: {
              fields: [
                {
                  name: 'ts_with_tz',
                  data_type: 'Timestamp(Nanosecond, Some("UTC"))',
                  nullable: true,
                },
                {
                  name: 'ts_no_tz',
                  data_type: 'Timestamp(Nanosecond, None)',
                  nullable: true,
                },
              ],
            },
            data: [
              {
                ts_with_tz: '2024-01-15T10:30:00Z',
                ts_no_tz: '2024-01-15T10:30:00',
              },
            ],
          }),
      };

      (mockPlatform.fetch as jest.Mock).mockResolvedValue(mockResponse);

      const result = await client.sqlJson('SELECT * FROM test');
      const data = asArray(result.data).map(asRecord);

      expect(data[0].ts_with_tz).toMatch(/Z$/);
      expect(data[0].ts_no_tz).not.toMatch(/Z$/);
    });
  });

  describe('Double Z bug prevention', () => {
    it('should not add double Z suffix for timestamps with non-.000 milliseconds', async () => {
      const mockResponse = {
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              schema: {
                fields: [
                  {
                    name: 'created_at',
                    data_type: 'Timestamp(Nanosecond, Some("UTC"))',
                    nullable: true,
                    dict_id: 0,
                    dict_is_ordered: false,
                    metadata: {},
                  },
                ],
              },
              data: [
                { created_at: '2025-10-03T18:56:10.790Z' },
                { created_at: '2025-10-03T18:56:10.000Z' },
                { created_at: '2025-10-03T18:56:10Z' },
              ],
            }),
          ),
      };

      (mockPlatform.fetch as jest.Mock).mockResolvedValue(mockResponse);

      const result = await client.sql('SELECT created_at FROM test');
      const rows = rowsOf(result);

      // Should not have double Z
      expect(rows[0].created_at).toBe('2025-10-03T18:56:10.790Z');
      expect(rows[0].created_at).not.toContain('ZZ');

      expect(rows[1].created_at).toBe('2025-10-03T18:56:10Z');
      expect(rows[1].created_at).not.toContain('ZZ');

      expect(rows[2].created_at).toBe('2025-10-03T18:56:10Z');
      expect(rows[2].created_at).not.toContain('ZZ');
    });

    it('should handle timestamps in nested structures without double Z', async () => {
      const mockResponse = {
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              schema: {
                fields: [
                  {
                    name: 'events',
                    data_type: 'List',
                    nullable: true,
                    dict_id: 0,
                    dict_is_ordered: false,
                    metadata: {},
                    children: [
                      {
                        name: 'item',
                        data_type: 'Struct',
                        nullable: true,
                        dict_id: 0,
                        dict_is_ordered: false,
                        metadata: {},
                        children: [
                          {
                            name: 'timestamp',
                            data_type: 'Timestamp(Nanosecond, Some("UTC"))',
                            nullable: true,
                            dict_id: 0,
                            dict_is_ordered: false,
                            metadata: {},
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
              data: [
                {
                  events: [
                    { timestamp: '2025-10-03T18:56:10.790Z' },
                    { timestamp: '2025-10-03T18:56:11.123Z' },
                  ],
                },
              ],
            }),
          ),
      };

      (mockPlatform.fetch as jest.Mock).mockResolvedValue(mockResponse);

      const result = await client.sql('SELECT events FROM test');
      const rows = rowsOf(result);

      const events = asArray(JSON.parse(asString(rows[0].events))).map(
        asRecord,
      );
      expect(events[0].timestamp).toBe('2025-10-03T18:56:10.790Z');
      expect(events[0].timestamp).not.toContain('ZZ');
      expect(events[1].timestamp).toBe('2025-10-03T18:56:11.123Z');
      expect(events[1].timestamp).not.toContain('ZZ');
    });

    it('should not add double Z in sqlJson responses', async () => {
      const mockResponse = {
        ok: true,
        json: () =>
          Promise.resolve({
            schema: {
              fields: [
                {
                  name: 'created_at',
                  data_type: 'Timestamp(Nanosecond, Some("UTC"))',
                  nullable: true,
                },
              ],
            },
            data: [
              { created_at: '2025-10-03T18:56:10.790Z' },
              { created_at: '2025-10-03T18:56:10.000Z' },
              { created_at: '2025-10-03T18:56:10Z' },
            ],
          }),
      };

      (mockPlatform.fetch as jest.Mock).mockResolvedValue(mockResponse);

      const result = await client.sqlJson('SELECT created_at FROM test');
      const data = asArray(result.data).map(asRecord);

      expect(data[0].created_at).toBe('2025-10-03T18:56:10.790Z');
      expect(data[0].created_at).not.toContain('ZZ');

      expect(data[1].created_at).toBe('2025-10-03T18:56:10Z');
      expect(data[1].created_at).not.toContain('ZZ');

      expect(data[2].created_at).toBe('2025-10-03T18:56:10Z');
      expect(data[2].created_at).not.toContain('ZZ');
    });
  });
});
