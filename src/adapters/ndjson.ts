import { Engine } from '../core/engine'
import { AbortError, BudgetExhaustedError, StrimeError, TokenizationError } from '../core/errors'
import { StrimeParser } from '../core/parser'

/**
 * Information about an error that occurred while processing an NDJSON line.
 */
export interface NDJSONErrorInfo {
  /** The error that occurred */
  readonly error: StrimeError
  /** Line number where the error occurred (1-indexed) */
  readonly lineNumber: number
  /** Content of the line that caused the error (decoded as string) */
  readonly lineContent: string
}

/**
 * Options for NDJSON stream processing.
 */
export interface NDJSONOptions {
  /** Enable debug logging */
  readonly debug?: boolean

  /**
   * If true, skip lines that cause errors and continue processing.
   * If false (default), throw on first error.
   */
  readonly skipErrors?: boolean

  /**
   * Callback invoked when an error occurs (only when skipErrors is true).
   * Provides detailed error information including line number and content.
   */
  readonly onError?: (errorInfo: NDJSONErrorInfo) => void

  /**
   * Maximum allowed line length in bytes.
   * Prevents DoS attacks from extremely long lines.
   * Default: 10MB
   */
  readonly maxLineLength?: number
  /** Abort signal to stop processing */
  readonly signal?: AbortSignal
  /** Execution budget limits */
  readonly budget?: { maxMatches?: number; maxBytes?: number; maxDurationMs?: number }
}

/** Split on LF. Once a line exceeds the limit, discard through its delimiter. */
export async function* splitLines(stream: ReadableStream<Uint8Array>, options: NDJSONOptions) {
  const max = options.maxLineLength ?? 10 * 1024 * 1024
  const { signal, budget } = options
  let bytes = 0
  let lineNumber = 1
  let discard = false
  let buffer = new Uint8Array(0)
  let used = 0
  const reader = stream.getReader()
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  try {
    signal?.addEventListener('abort', cancel, { once: true })
    while (true) {
      if (signal?.aborted) throw new AbortError()
      const { done, value } = await reader.read()
      if (signal?.aborted) throw new AbortError()
      if (done) break
      let start = 0
      while (start < value.length) {
        if (signal?.aborted) throw new AbortError()
        const lf = value.indexOf(10, start)
        const end = lf < 0 ? value.length : lf
        const length = end - start
        bytes += length + (lf < 0 ? 0 : 1)
        if (budget?.maxBytes !== undefined && bytes > budget.maxBytes)
          throw new BudgetExhaustedError(`Byte limit exceeded: ${budget.maxBytes}`, 'BYTES')
        if (!discard && used + length > max) {
          const error = new StrimeError(
            `Line ${lineNumber} exceeds maximum length of ${max} bytes`,
            'LINE_TOO_LONG',
            undefined,
            lineNumber
          )
          if (!options.skipErrors) throw error
          options.onError?.({ error, lineNumber, lineContent: '[Line too long]' })
          discard = true
          used = 0
        }
        if (!discard) {
          const part = value.subarray(start, end)
          if (!used && lf >= 0) {
            if (length) yield { line: part, lineNumber }
          } else {
            if (used + length > buffer.length) {
              const next = new Uint8Array(Math.min(max, Math.max(used + length, buffer.length * 2)))
              next.set(buffer)
              buffer = next
            }
            buffer.set(part, used)
            used += length
            if (lf >= 0) {
              yield { line: buffer.subarray(0, used), lineNumber }
              used = 0
            }
          }
        }
        if (lf < 0) break
        discard = false
        lineNumber++
        start = lf + 1
      }
    }
    if (used) yield { line: buffer.subarray(0, used), lineNumber }
  } finally {
    signal?.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

export async function* ndjsonStream(
  stream: ReadableStream<Uint8Array>,
  schema: string,
  options: NDJSONOptions = {}
): AsyncGenerator<unknown, void, undefined> {
  const map = new StrimeParser(schema).parse()
  const engine = new Engine(map, {
    signal: options.signal,
    budget: options.budget,
    debug: options.debug,
  })
  for await (const { line, lineNumber } of splitLines(stream, options)) {
    engine.reset()
    let result: unknown
    try {
      result = engine.execute(line)
    } catch (error) {
      if (error instanceof StrimeError) error.line = lineNumber
      if (!options.skipErrors || !(error instanceof TokenizationError)) throw error
      options.onError?.({ error, lineNumber, lineContent: new TextDecoder().decode(line) })
      continue
    }
    yield result
  }
}
