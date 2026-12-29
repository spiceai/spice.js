/**
 * Retry logic for browser environments (no gRPC)
 */

//default max retry value
const FLIGHT_QUERY_MAX_RETRIES = 3;
const SPICE_NO_RETRY = '_SPICE_NO_RETRY';
// A frozen error takes no property, so the mark is also kept here.
const notRetryable = new WeakSet<object>();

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

function shouldRetryOperationForError(err: unknown): boolean {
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

  // For HTTP errors, retry on 5xx server errors and some 4xx
  if (err.status) {
    const status = err.status;
    // Retry on 5xx server errors, 408 Request Timeout, and 429 Too Many Requests.
    // `Number` makes explicit the coercion `>=` applies to a non-number status.
    return Number(status) >= 500 || status === 408 || status === 429;
  }

  return false;
}

async function retryWithExponentialBackoff<Type>(
  operation: () => Promise<Type>,
  maxRetries: number
): Promise<Type> {
  if (maxRetries < 0) {
    throw new Error('maxRetries must be greater than or equal to 0');
  }

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (err) {
      lastError = err;

      const shouldRetry = shouldRetryOperationForError(err);

      if (!shouldRetry || attempt === maxRetries) {
        throw err;
      }

      // Exponential backoff with factor 1.5
      const delay = Math.pow(1.5, attempt) * 1000;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw lastError;
}

export { FLIGHT_QUERY_MAX_RETRIES, dontRetry, retryWithExponentialBackoff };
