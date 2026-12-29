/**
 * Retry logic for Node.js with gRPC error codes
 */

import * as retry from 'retry';
import * as grpc from '@grpc/grpc-js';

//default max retry value
const FLIGHT_QUERY_MAX_RETRIES = 3;
const SPICE_NO_RETRY = '_SPICE_NO_RETRY';
// A frozen error takes no property, so the mark is also kept here.
const notRetryable = new WeakSet<object>();

/**
 * A failure that carries a gRPC status code, as grpc-js's `ServiceError` does.
 */
type GrpcStatusError = Error & { code: grpc.status };

/** How the retried operation finally ended. */
type Outcome<Type> = { ok: true; value: Type } | { ok: false; error: unknown };

/**
 * Whether `value` holds properties: `value[key]` reads one off any object or
 * function. Every other value has none of the properties read here.
 */
function isPropertyBag(value: unknown): value is Record<string, unknown> {
  return (
    (typeof value === 'object' && value !== null) || typeof value === 'function'
  );
}

function dontRetry(err: unknown): void {
  if (!isPropertyBag(err)) {
    // Strict-mode code throws a TypeError when it sets a property on a
    // primitive, as `err[SPICE_NO_RETRY] = true` did on one.
    throw new TypeError(`Cannot mark a ${typeof err} as not retryable`);
  }
  notRetryable.add(err);
  try {
    err[SPICE_NO_RETRY] = true;
  } catch {
    // not extensible
  }
}

function shouldRetryOperationForError(err: unknown): err is GrpcStatusError {
  if (!isPropertyBag(err)) {
    return false;
  }

  // error marked as permanent so operation should not be retried
  if (notRetryable.has(err) || err[SPICE_NO_RETRY]) {
    return false;
  }

  // the caller cancelled, so retrying would restart the work they just stopped
  const name = err.name;
  if (name === 'AbortError' || name === 'TimeoutError') {
    return false;
  }

  const code = err.code;

  if (!code) {
    return false;
  }

  return (
    typeof code === 'number' &&
    [
      grpc.status.UNAVAILABLE,
      grpc.status.DEADLINE_EXCEEDED,
      grpc.status.ABORTED,
      grpc.status.INTERNAL,
      grpc.status.UNKNOWN,
    ].includes(code)
  );
}

async function retryWithExponentialBackoff<Type>(
  operation: () => Promise<Type>,
  maxRetries: number
): Promise<Type> {
  if (maxRetries < 0) {
    throw new Error('maxRetries must be greater than or equal to 0');
  }

  const outcome = await new Promise<Outcome<Type>>((settle) => {
    const operationRetry = retry.operation({
      retries: maxRetries,
      // the exponential factor that will be used
      factor: 1.5,
    });

    operationRetry.attempt(() => {
      operation()
        .then((value) => settle({ ok: true, value }))
        .catch((err: unknown) => {
          const shouldRetry = shouldRetryOperationForError(err);

          if (shouldRetry && operationRetry.retry(err)) {
            return;
          }

          // in case we didn't try to retry the operation then mainError will be null
          // so we need to pass err for this scenario as an alternative
          settle({ ok: false, error: operationRetry.mainError() || err });
        });
    });
  });

  // The operation's own failure, passed on as it was raised.
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.value;
}

export { FLIGHT_QUERY_MAX_RETRIES, dontRetry, retryWithExponentialBackoff };
