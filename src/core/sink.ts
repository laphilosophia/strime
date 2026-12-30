import type { PendingToken } from './tokenizer'

export interface PendingInput extends PendingToken {
  readonly expected: 'key' | 'value'
}

export type RecordStatus = 'complete' | 'recovered' | 'partial'

export interface RecordIssue {
  code: 'MISSING_COLON' | 'IGNORED_SEPARATOR' | 'UNEXPECTED_EOF'
  position: number
}

export interface RecordMetadata {
  index: number
  /** Zero-based UTF-8 byte offsets within this document, end exclusive. */
  source: { byteStart: number; byteEnd: number }
  status: RecordStatus
  issues?: RecordIssue[]
  omittedIssues?: number
  pendingToken?: PendingInput
}

export interface ProjectionResult<T> {
  data: T
  metadata: { documentComplete: boolean; records: RecordMetadata[]; pendingToken?: PendingInput }
}

/**
 * Performance metrics for a Strime execution.
 */
export interface StrimeStats {
  matchedCount: number
  processedBytes: number
  durationMs: number
  throughputMbps: number
  skipRatio: number
  quality?: Record<RecordStatus, number>
  documentComplete?: boolean
  pendingToken?: PendingInput
}

/**
 * Interface for Strime output delivery.
 * Decouples the engine from specific emission formats or targets.
 *
 * Callbacks may return Promises for async operations (e.g., compression, I/O).
 * The engine does NOT await these promises - backpressure is handled at the runtime layer.
 */
export interface OutputSink {
  /**
   * Called when a new projected object/value is ready.
   * May return a Promise for async processing (e.g., writing to disk).
   */
  onMatch?(data: any, metadata?: RecordMetadata): void | Promise<void>

  /**
   * Called when raw source bytes for a match are requested (emitRaw mode).
   * May return a Promise for async processing (e.g., compression).
   */
  onRawMatch?(chunk: Uint8Array, metadata?: RecordMetadata): void | Promise<void>

  /**
   * Called periodically or at completion with performance metrics.
   */
  onStats?(stats: StrimeStats): void

  /**
   * Called when the stream is complete and all data has been emitted.
   * Used for graceful shutdown, flushing buffers, closing files, etc.
   *
   * Runtime adapters should call this after all processing is complete.
   * Core engine does NOT call this - it's a runtime-layer concern.
   */
  onDrain?(): Promise<void>
  /** Release resources if the input or output fails before drain. */
  onAbort?(): Promise<void>
}
