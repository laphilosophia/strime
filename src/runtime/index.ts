import { Engine } from '../core/engine'
import { StrimeParser } from '../core/parser'
import { AbortError } from '../core/errors'
import { FanOutLimits } from '../core/fan-out-guard'
import { OutputSink, ProjectionResult, RecordMetadata } from '../core/sink'

export type StrimeSource = string | Uint8Array | object | ReadableStream<Uint8Array>

export type StrimeMode = 'streaming' | 'indexed'

export interface StrimeOptions {
  metadata?: boolean
  allowPartial?: boolean
  collectResults?: boolean
  fanOutLimits?: FanOutLimits
  mode?: StrimeMode
  debug?: boolean
  signal?: AbortSignal
  budget?: { maxMatches?: number; maxBytes?: number; maxDurationMs?: number }
  onMatch?: (data: any, metadata?: RecordMetadata) => void
  sink?: OutputSink
  emitMode?: 'object' | 'raw'
}

type ReadMode = 'data' | 'metadata' | 'stream'
type ReadResult<T, Mode extends ReadMode> = Mode extends 'stream'
  ? undefined
  : Mode extends 'metadata'
    ? ProjectionResult<T>
    : T

export interface StrimeInstance<Mode extends ReadMode = 'data'> {
  read: <T = any>(schema: string) => Promise<ReadResult<T, Mode>>
}

export function build(
  source: StrimeSource,
  options: StrimeOptions & { collectResults: false }
): StrimeInstance<'stream'>
export function build(
  source: StrimeSource,
  options: StrimeOptions & { metadata: true; collectResults?: true }
): StrimeInstance<'metadata'>
export function build(
  source: StrimeSource,
  options?: StrimeOptions & { metadata?: false; collectResults?: true }
): StrimeInstance
export function build(source: StrimeSource, options?: StrimeOptions): StrimeInstance<ReadMode>
export function build(source: StrimeSource, options: StrimeOptions = {}): StrimeInstance<ReadMode> {
  // An arbitrary index offset lacks the enclosing JSON grammar and key context.
  // Until the index stores complete verified ranges, always start at byte zero.
  return {
    async read<T = any>(schema: string): Promise<T> {
      const sink = options.sink ?? (options.onMatch ? { onMatch: options.onMatch } : undefined)
      let pending: Promise<void> | undefined
      // Keep sync sinks synchronous. Serialize async writes within a bounded
      // input window, then wait before consuming the next window.
      function deliver(write: () => void | Promise<void>) {
        if (pending) pending = pending.then(write)
        else {
          const result = write()
          if (result) pending = Promise.resolve(result)
        }
      }
      const wrapped: OutputSink | undefined = sink
        ? {
            onMatch: (value, meta) => {
              deliver(() => (meta ? sink.onMatch?.(value, meta) : sink.onMatch?.(value)))
            },
            onRawMatch: (bytes, meta) => {
              deliver(() => (meta ? sink.onRawMatch?.(bytes, meta) : sink.onRawMatch?.(bytes)))
            },
          }
        : undefined
      try {
        const map = new StrimeParser(schema).parse()
        const engine = new Engine(map, { ...options, sink: wrapped })
        async function consume(bytes: Uint8Array) {
          if (!sink) {
            engine.processChunk(bytes)
            return
          }
          for (let i = 0; i < bytes.length; i += 4096) {
            engine.processChunk(bytes.subarray(i, i + 4096))
            if (pending) {
              await pending
              pending = undefined
            }
          }
        }

        if (source instanceof ReadableStream) {
          const reader = source.getReader()
          const cancel = () => {
            void reader.cancel().catch(() => {})
          }
          const signal = options.signal
          try {
            signal?.addEventListener('abort', cancel, { once: true })
            while (true) {
              if (signal?.aborted) throw new AbortError()
              const { done, value } = await reader.read()
              if (signal?.aborted) throw new AbortError()
              if (done) break
              await consume(value)
            }
          } finally {
            signal?.removeEventListener('abort', cancel)
            reader.releaseLock()
          }
        } else await consume(prepareBuffer(source))
        const result = engine.getResult()
        if (pending) await pending
        if (options.signal?.aborted) throw new AbortError()
        options.sink?.onStats?.(engine.getStats())
        await options.sink?.onDrain?.()
        return result as T
      } catch (error) {
        // Preserve the original failure even if an outstanding write also fails.
        await pending?.catch(() => {})
        await options.sink?.onAbort?.().catch(() => {})
        throw error
      }
    },
  }
}

export function query<T = unknown>(
  source: StrimeSource,
  schema: string,
  options: StrimeOptions & { collectResults: false }
): Promise<ReadResult<T, 'stream'>>
export function query<T = unknown>(
  source: StrimeSource,
  schema: string,
  options: StrimeOptions & { metadata: true; collectResults?: true }
): Promise<ProjectionResult<T>>
export function query<T = any>(
  source: StrimeSource,
  schema: string,
  options?: StrimeOptions & { metadata?: false; collectResults?: true }
): Promise<T>
export function query<T = unknown>(
  source: StrimeSource,
  schema: string,
  options?: StrimeOptions
): Promise<ReadResult<T, ReadMode>>
export async function query(
  source: StrimeSource,
  schema: string,
  options?: StrimeOptions
): Promise<unknown> {
  const { read } = build(source, options)
  return read<unknown>(schema)
}

function prepareBuffer(source: StrimeSource): Uint8Array {
  if (source instanceof Uint8Array) return source
  if (typeof source === 'string') return new TextEncoder().encode(source)
  if (typeof source === 'object') return new TextEncoder().encode(JSON.stringify(source))
  throw new Error('Invalid source provided')
}
