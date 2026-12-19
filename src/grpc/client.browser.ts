/**
 * No-op gRPC client for browser environments
 */

export class GrpcFlightClient {
  constructor(
    _apiKey: string | undefined,
    _flightUrl: string,
    _userAgent: string,
    _flightTlsEnabled: boolean,
  ) {
    // No-op constructor
  }

  ensureInitialized(): Promise<boolean> {
    return Promise.resolve(false);
  }

  executeQuery(
    _queryText: string,
    _headers?: { [key: string]: string },
  ): Promise<never> {
    return Promise.reject(
      new Error('gRPC is not supported in browser environments'),
    );
  }
}
