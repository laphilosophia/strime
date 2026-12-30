import { query } from './index'
import type { RecordMetadata } from '../core/sink'

export interface SubscriptionOptions {
  onMatch: (data: any, metadata?: RecordMetadata) => unknown
  metadata?: boolean
  allowPartial?: boolean
  onComplete?: () => void
  onError?: (err: Error) => void
  debug?: boolean
  signal?: AbortSignal
  budget?: { maxMatches?: number; maxBytes?: number; maxDurationMs?: number }
}

export interface StrimeSubscription {
  unsubscribe: () => void
}

/**
 * Strime Subscription
 * Connects a stream directly to a callback-based projection.
 * Ideal for real-time telemetry and high-intensity monitoring.
 */
export function subscribe(
  stream: ReadableStream<Uint8Array>,
  schema: string,
  options: SubscriptionOptions
): StrimeSubscription {
  const controller = new AbortController()
  let active = true
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal
  void query(stream, schema, {
    signal,
    debug: options.debug,
    budget: options.budget,
    metadata: options.metadata,
    allowPartial: options.allowPartial,
    collectResults: false,
    sink: {
      onMatch(value, meta) {
        if (!active || signal.aborted) return
        const result = meta ? options.onMatch(value, meta) : options.onMatch(value)
        if (result instanceof Promise) return result as Promise<void>
      },
    },
  })
    .then(() => {
      if (active) options.onComplete?.()
    })
    .catch((error) => {
      if (active) options.onError?.(error)
    })
  return {
    unsubscribe() {
      active = false
      controller.abort()
    },
  }
}
