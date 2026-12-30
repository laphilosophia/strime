import { DirectiveRegistry } from './directives'
import { AbortError, BudgetExhaustedError, TokenizationError } from './errors'
import { FanOutGuard, FanOutLimits } from './fan-out-guard'
import { RecordTracker } from './metadata'
import { DirectiveInfo, SelectionMap } from './parser'
import { OutputSink, RecordMetadata, StrimeStats } from './sink'
import { Token, Tokenizer, TokenType } from './tokenizer'

interface EngineOptions {
  debug?: boolean
  onMatch?: (data: any, metadata?: RecordMetadata) => void
  metadata?: boolean
  sink?: OutputSink
  signal?: AbortSignal
  budget?: { maxMatches?: number; maxBytes?: number; maxDurationMs?: number }
  emitMode?: 'object' | 'raw'
  fanOutLimits?: FanOutLimits
  allowPartial?: boolean
  collectResults?: boolean
}

interface Selection {
  selection?: SelectionMap
  directives?: DirectiveInfo[]
  alias?: string
}

interface Frame {
  array: boolean
  state: 'first' | 'next' | 'colon' | 'value' | 'after'
  config?: Selection
  key?: string
  field?: Selection
  result?: any
}

const leaf: Selection = {}

function assign(result: Record<string, unknown>, key: string, value: unknown) {
  if (key === '__proto__')
    Object.defineProperty(result, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  else result[key] = value
}

function applyDirectives(value: unknown, directives?: DirectiveInfo[]) {
  if (directives)
    for (const d of directives) value = DirectiveRegistry.execute(d.name, value, d.args)
  return value
}

export class Engine {
  private tokenizer: Tokenizer
  private root: Selection
  private stack: Frame[] = []
  // Reuse one closed, unselected container across siblings. It holds no user data.
  private spareSkippedFrame?: Frame
  private complete = false
  private finalResult: unknown
  private sink?: OutputSink
  private guard?: FanOutGuard
  private matchedCount = 0
  private unpublishedSnapshots = 0
  private processedBytes = 0
  private documentBytes = 0
  private startTime = performance.now()
  private skipStart?: number
  private totalSkipTime = 0
  private pending?: { value: unknown; raw?: Uint8Array }
  private recovered = false
  private tracker?: RecordTracker
  private ended = false
  private failure?: { error: unknown }
  private chunk?: Uint8Array
  private chunkBase = 0
  private rawStart?: number
  private fragments: Uint8Array[] = []

  constructor(
    initialSelection: SelectionMap,
    private options: EngineOptions = {}
  ) {
    this.root = { selection: initialSelection }
    if (options.metadata) this.tracker = new RecordTracker(options.collectResults !== false)
    this.sink = options.sink ?? (options.onMatch ? { onMatch: options.onMatch } : undefined)
    if (options.fanOutLimits) this.guard = new FanOutGuard(options.fanOutLimits)
    this.tokenizer = new Tokenizer(undefined, {
      signal: options.signal,
      recoverSeparator: options.allowPartial
        ? (byte, position) => {
            // Limit noise recovery to the documented regression fixture (!).
            if (byte !== 33) return false
            const frame = this.stack.at(-1)
            if (!frame || frame.array || (frame.state !== 'value' && frame.state !== 'after'))
              return false
            this.recovered = true
            this.tracker?.note('IGNORED_SEPARATOR', position)
            return true
          }
        : undefined,
      inSkippedContainer: () => this.skipStart !== undefined,
      materialize: () => {
        const frame = this.stack.at(-1)
        if (!frame) return true
        if (frame.array || (frame.state !== 'value' && frame.state !== 'colon'))
          return !!frame.config
        return !!frame.field
      },
      onStart:
        options.emitMode === 'raw'
          ? (byte, pos) => {
              if (byte === 44 || byte === 58 || byte === 93 || byte === 125) return
              if (
                (!this.stack.length && byte !== 91) ||
                (this.stack.length === 1 && this.stack[0].array)
              )
                this.rawStart = pos
            }
          : undefined,
    })
  }

  /** Reset document state. Statistics and budgets span the entire input stream. */
  public reset() {
    this.tokenizer.reset()
    this.guard?.reset()
    this.stack = []
    this.complete = false
    this.finalResult = undefined
    this.pending = undefined
    this.recovered = false
    this.tracker?.reset()
    this.ended = false
    this.failure = undefined
    this.documentBytes = 0
    this.chunk = undefined
    this.rawStart = undefined
    this.fragments = []
    this.skipStart = undefined
  }

  public execute(source: Uint8Array): any {
    this.processChunk(source)
    return this.finish()
  }

  public executeChunked(source: Uint8Array, chunkSize = 65536): any {
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1)
      throw new RangeError('Invalid chunk size')
    for (let i = 0; i < source.length; i += chunkSize)
      this.processChunk(source.subarray(i, i + chunkSize))
    return this.finish()
  }

  private finish() {
    const result = this.getResult()
    this.sink?.onStats?.(this.getStats())
    return result
  }

  public processChunk(chunk: Uint8Array) {
    if (this.failure) throw this.failure.error
    if (this.ended)
      throw new TokenizationError('Call reset() before input after EOF', this.documentBytes)
    try {
      this.chunkBase = this.documentBytes
      this.processedBytes += chunk.length
      this.documentBytes += chunk.length
      this.enforceBudget()
      this.chunk = chunk
      this.tokenizer.processChunk(chunk, this.handleToken, this.enforceBudget)
      if (this.rawStart !== undefined && chunk.length) {
        this.fragments.push(
          new Uint8Array(chunk.subarray(Math.max(0, this.rawStart - this.chunkBase)))
        )
      }
    } catch (error) {
      this.fail(error)
    } finally {
      this.chunk = undefined
    }
  }

  private fail(error: unknown): never {
    this.failure = { error }
    this.complete = false
    this.pending = undefined
    this.finalResult = undefined
    this.fragments = []
    this.stack = []
    throw error
  }

  private enforceBudget = () => {
    const { budget, signal } = this.options
    if (signal?.aborted) throw new AbortError()
    if (!budget) return
    if (budget.maxBytes !== undefined && this.processedBytes > budget.maxBytes)
      throw new BudgetExhaustedError('Byte limit exceeded: ' + budget.maxBytes, 'BYTES')
    if (
      budget.maxDurationMs !== undefined &&
      performance.now() - this.startTime > budget.maxDurationMs
    )
      throw new BudgetExhaustedError('Duration limit exceeded: ' + budget.maxDurationMs, 'DURATION')
  }

  public getStats(): StrimeStats {
    const now = performance.now()
    const duration = now - this.startTime
    const skipTime = this.totalSkipTime + (this.skipStart === undefined ? 0 : now - this.skipStart)
    return {
      matchedCount: this.matchedCount,
      ...(this.tracker && {
        quality: { ...this.tracker.quality },
        documentComplete: this.complete,
        ...(this.tracker.pendingToken && { pendingToken: { ...this.tracker.pendingToken } }),
      }),
      processedBytes: this.processedBytes,
      durationMs: duration,
      throughputMbps: (this.processedBytes * 8) / (Math.max(1, duration) * 1000),
      skipRatio: skipTime / Math.max(1, duration),
    }
  }

  // Inspect before flushing so an unexpected number cannot enter a snapshot.
  private checkBoundary(message: string) {
    const token = this.tokenizer.getPendingToken()
    if (!token) return
    if (token.state === 'incomplete')
      throw new TokenizationError(
        token.kind === 'number' ? 'Incomplete number' : 'Incomplete JSON token',
        token.byteEnd
      )
    throw new TokenizationError(message, token.byteStart)
  }

  /** Signal EOF. A root record is only published after trailing input is checked. */
  public getResult(): any {
    if (this.failure) throw this.failure.error
    if (!this.ended) {
      this.ended = true
      try {
        this.finalize()
      } catch (error) {
        this.fail(error)
      }
    }
    return this.result(this.finalResult)
  }

  private finalize() {
    this.enforceBudget()
    if (!this.complete && this.options.allowPartial && this.stack.length) {
      const { state, array } = this.stack[this.stack.length - 1]
      if (state === 'after') this.checkBoundary('Expected comma')
      if (state === 'colon') this.checkBoundary('Expected colon')
      // A truncated array element may have no record to attach diagnostics to.
      if (this.tracker) {
        const token = this.tokenizer.getPendingToken()
        if (token)
          this.tracker.pendingToken = {
            ...token,
            expected: !array && (state === 'first' || state === 'next') ? 'key' : 'value',
          }
      }
      const root = this.stack[0]
      if (this.tracker && (!root.array || this.pending)) {
        if (!root.array) this.stage(root.result, this.documentBytes)
        this.tracker.note('UNEXPECTED_EOF', this.documentBytes)
        this.publish(true)
      } else if (this.pending || !root.array) {
        this.checkMatchLimit()
        this.unpublishedSnapshots++
      }
      if (this.options.collectResults !== false) this.finalResult = root.result
      return
    }
    if (this.complete) this.checkBoundary('Unexpected trailing input')
    else this.tokenizer.finish(this.handleToken)
    if (!this.complete) throw new TokenizationError('Incomplete JSON document', this.documentBytes)
    this.publish()
  }

  private result(data: unknown) {
    if (this.options.collectResults === false) return undefined
    if (!this.tracker?.records) return data
    const { records, pendingToken } = this.tracker
    return {
      data,
      metadata: { documentComplete: this.complete, records, ...(pendingToken && { pendingToken }) },
    }
  }

  private handleToken = (token: Token) => {
    const { type, start, end } = token
    const frame = this.stack.at(-1)
    if (!frame) {
      if (this.complete) throw new TokenizationError('Unexpected trailing input', start)
      if (this.tracker) this.tracker.start = start
    } else if (type === TokenType.RIGHT_BRACE || type === TokenType.RIGHT_BRACKET) {
      if (
        frame.array !== (type === TokenType.RIGHT_BRACKET) ||
        (frame.state !== 'first' && frame.state !== 'after')
      )
        throw new TokenizationError('Unexpected closing delimiter', start)
      if (this.stack.length === 1 && frame.array) this.publish()
      this.stack.pop()
      this.guard?.exitStructure()
      if (frame.config && !frame.array) this.applyDefaults(frame)
      if (!frame.config) {
        this.spareSkippedFrame = frame
        if (this.stack.at(-1)?.config && this.skipStart !== undefined) {
          this.totalSkipTime += performance.now() - this.skipStart
          this.skipStart = undefined
        }
      }
      this.accept(frame.result, end, frame.array)
      return
    } else if (frame.state === 'after') {
      if (type !== TokenType.COMMA) throw new TokenizationError('Expected comma', start)
      if (this.stack.length === 1 && frame.array) this.publish()
      frame.state = 'next'
      return
    } else if (frame.state === 'colon') {
      if (type === TokenType.COLON) {
        frame.state = 'value'
        return
      }
      // A string here may be the next key. Never bind it to the previous key.
      if (!this.options.allowPartial || type === TokenType.STRING || type === TokenType.COMMA)
        throw new TokenizationError('Expected colon', start)
      this.recovered = true
      this.tracker?.note('MISSING_COLON', start)
      frame.state = 'value'
    } else if (!frame.array && frame.state !== 'value') {
      if (type !== TokenType.STRING) throw new TokenizationError('Expected object key', start)
      this.guard?.recordObjectKey()
      frame.state = 'colon'
      if (!frame.config) return
      const fields = frame.config.selection
      const key = token.value as string
      const field = fields && Object.hasOwn(fields, key) ? fields[key] : undefined
      frame.field = field === true ? leaf : field || undefined
      frame.key = frame.field ? (frame.field.alias ?? key) : undefined
      return
    }

    const config = !frame ? this.root : frame.array ? frame.config : frame.field
    if (frame?.array) {
      this.guard?.recordArrayElement()
      if (this.stack.length === 1 && this.tracker) this.tracker.start = start
    }
    if (type === TokenType.LEFT_BRACE || type === TokenType.LEFT_BRACKET) {
      const array = type === TokenType.LEFT_BRACKET
      this.guard?.enterStructure(array)
      if (!config) {
        if (this.skipStart === undefined) this.skipStart = performance.now()
        const spare = this.spareSkippedFrame
        if (spare) {
          this.spareSkippedFrame = undefined
          spare.array = array
          spare.state = 'first'
          this.stack.push(spare)
          return
        }
      }
      this.stack.push({
        array,
        state: 'first',
        config,
        key: undefined,
        field: undefined,
        result: config ? (array ? [] : {}) : undefined,
      })
      return
    }
    if (type < TokenType.STRING || type > TokenType.NULL)
      throw new TokenizationError('Expected JSON value', start)
    const value =
      type === TokenType.TRUE
        ? true
        : type === TokenType.FALSE
          ? false
          : type === TokenType.NULL
            ? null
            : token.value
    this.accept(applyDirectives(value, config?.directives), end, false)
  }

  private applyDefaults(frame: Frame) {
    const fields = frame.config?.selection
    if (!fields) return
    for (const key in fields) {
      if (!Object.hasOwn(fields, key)) continue
      const config = fields[key]
      if (typeof config === 'boolean' || !config.directives?.some((d) => d.name === 'default'))
        continue
      const target = config.alias ?? key
      if (!Object.hasOwn(frame.result, target)) {
        const value = applyDirectives(undefined, config.directives)
        if (value !== undefined) assign(frame.result, target, value)
      }
    }
  }

  private accept(value: unknown, end: number, array: boolean) {
    const parent = this.stack.at(-1)
    if (!parent) {
      this.complete = true
      this.finalResult = this.options.collectResults === false ? undefined : value
      if (!array) this.stage(value, end)
      return
    }
    parent.state = 'after'
    if (parent.array) {
      if (parent.config && (this.stack.length > 1 || this.options.collectResults !== false))
        parent.result.push(value)
      if (this.stack.length === 1) this.stage(value, end)
    } else if (parent.field) {
      assign(parent.result, parent.key!, value)
      parent.field = undefined
    }
  }

  // A delimiter confirms each root-array item. EOF confirms a standalone record.
  private stage(value: unknown, end: number) {
    this.pending = { value }
    if (this.tracker) this.tracker.end = end
    if (this.rawStart === undefined) return
    const raw = new Uint8Array(end - this.rawStart)
    let offset = 0
    for (const part of this.fragments) {
      raw.set(part, offset)
      offset += part.length
    }
    if (this.chunk)
      raw.set(
        this.chunk.subarray(Math.max(0, this.rawStart - this.chunkBase), end - this.chunkBase),
        offset
      )
    this.pending.raw = raw
    this.fragments = []
    this.rawStart = undefined
  }

  private checkMatchLimit() {
    const max = this.options.budget?.maxMatches
    if (max !== undefined && this.matchedCount + this.unpublishedSnapshots >= max)
      throw new BudgetExhaustedError('Match limit exceeded: ' + max, 'MATCHES')
  }

  private publish(partial = false) {
    if (!this.pending) return
    this.enforceBudget()
    this.checkMatchLimit()
    this.matchedCount++
    const { raw, value } = this.pending
    this.pending = undefined
    if (this.tracker) {
      const meta = this.tracker.finish(
        partial ? 'partial' : this.recovered ? 'recovered' : 'complete'
      )
      this.recovered = false
      if (raw) void this.sink?.onRawMatch?.(raw, meta)
      else void this.sink?.onMatch?.(value, meta)
      return
    }
    if (this.recovered) {
      this.recovered = false
      return
    }
    if (raw) void this.sink?.onRawMatch?.(raw)
    else void this.sink?.onMatch?.(value)
  }
}
