import { MossError, ErrorCode } from '../errors.js';

/** Reject with USER_ABORTED when `signal` aborts before `promise` settles. */
export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // The caller may have started the operation before observing cancellation.
    void promise.catch(() => {});
    return Promise.reject(
      new MossError({ code: ErrorCode.USER_ABORTED, message: 'Operation aborted' })
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(new MossError({ code: ErrorCode.USER_ABORTED, message: 'Operation aborted' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

export function combineAbortSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (!a && !b) return undefined;
  if (a && !b) return a;
  if (b && !a) return b;
  if (a?.aborted) return a;
  if (b?.aborted) return b;

  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([a as AbortSignal, b as AbortSignal]);
  }

  const controller = new AbortController();
  const onAbortA = () => {
    b?.removeEventListener('abort', onAbortB);
    controller.abort();
  };
  const onAbortB = () => {
    a?.removeEventListener('abort', onAbortA);
    controller.abort();
  };
  a?.addEventListener('abort', onAbortA, { once: true });
  b?.addEventListener('abort', onAbortB, { once: true });
  return controller.signal;
}
