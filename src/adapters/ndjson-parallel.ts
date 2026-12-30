import { Engine } from '../core/engine'
import { StrimeParser } from '../core/parser'
import { WorkerPool } from '../workers/worker-pool'
import { splitLines } from './ndjson'
import { OrderingGate, type OrderingMode } from './ordering-gate'

export interface NDJSONParallelOptions {
  /**
   * Enable parallel processing (default: false)
   */
  parallel?: boolean

  /**
   * Number of worker threads (default: 4)
   */
  workers?: number

  /**
   * Result ordering mode (default: 'preserve')
   * - preserve: Maintain original line order (deterministic)
   * - relaxed: Emit results as they arrive (max throughput)
   */
  ordering?: OrderingMode

  /**
   * Maximum line length in bytes (default: 10MB)
   * DoS protection
   */
  maxLineLength?: number

  /**
   * Emit mode (default: 'object')
   */
  emitMode?: 'object' | 'raw'
}

/**
 * Process NDJSON stream with optional parallelization
 */
export async function* ndjsonParallel(
  stream: ReadableStream<Uint8Array>,
  query: string,
  options: NDJSONParallelOptions = {}
): AsyncGenerator<any> {
  const {
    parallel = false,
    workers = 4,
    ordering = 'preserve',
    maxLineLength = 10 * 1024 * 1024, // 10MB
    emitMode = 'object',
  } = options

  const map = new StrimeParser(query).parse()
  if (!parallel) {
    const engine = new Engine(map)
    for await (const { line } of splitLines(stream, { maxLineLength })) {
      engine.reset()
      const result = engine.execute(line)
      yield emitMode === 'raw' ? new Uint8Array(line) : result
    }
    return
  }

  const pool = new WorkerPool({ size: workers, scriptPath: 'ndjson-worker' })
  const controller = new AbortController()
  type Outcome = { result: unknown } | { error: unknown }
  const results: Outcome[] = []
  let wake: (() => void) | undefined
  let resume: (() => void) | undefined
  let done = false
  let outstanding = 0
  let id = 0
  const gate = new OrderingGate<Outcome>(ordering, workers, (outcome) => {
    results.push(outcome)
    wake?.()
  })
  const pending = new Set<Promise<void>>()

  // Bound both in-flight tasks and completed results waiting for a slow consumer.
  const produce = async () => {
    try {
      for await (const { line, lineNumber } of splitLines(stream, {
        maxLineLength,
        signal: controller.signal,
      })) {
        const sequence = id++
        outstanding++
        const task = pool
          .execute<{ result: unknown }>({
            id: sequence,
            line: new Uint8Array(line),
            query,
            emitMode,
            lineNumber,
          })
          .then(
            ({ result }) => {
              gate.push(sequence, { result })
            },
            (error) => {
              gate.push(sequence, { error })
            }
          )
          .finally(() => pending.delete(task))
        pending.add(task)
        if (outstanding >= workers * 2)
          await new Promise<void>((resolve) => {
            resume = resolve
          })
        if (controller.signal.aborted) break
      }
    } catch (error) {
      if (!controller.signal.aborted) gate.push(id, { error })
    } finally {
      await Promise.all(pending)
      done = true
      wake?.()
    }
  }
  const producer = produce()
  try {
    while (!done || results.length) {
      if (!results.length) {
        await new Promise<void>((resolve) => {
          wake = resolve
        })
        wake = undefined
        continue
      }
      const outcome = results.shift()!
      if ('error' in outcome) throw outcome.error
      outstanding--
      resume?.()
      resume = undefined
      yield outcome.result
    }
  } finally {
    controller.abort()
    resume?.()
    await pool.terminate()
    await producer
  }
}
