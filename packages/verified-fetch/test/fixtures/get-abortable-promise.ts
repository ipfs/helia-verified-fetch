import { AbortError } from '@libp2p/interface'

/**
 * we need to emulate signal handling (blockBrokers/dnsResolvers/etc should
 * handle abort signals too) this is a simplified version of what libs we depend
 * on should do, and the tests in abort-handling.spec.ts verify how verified-fetch would
 * handle the failure
 *
 * the 5s fallback must stay well above the abort-handling suite timeout,
 * which is what detects a signal that never reaches the stub
 */
export async function getAbortablePromise <T> (signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      reject(new Error('timeout while resolving'))
    }, 5000)

    signal?.addEventListener('abort', () => {
      clearTimeout(timeoutId)
      reject(signal.reason ?? new AbortError('aborted'))
    })
  })
}
