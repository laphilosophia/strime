import { AbortError, TokenizationError } from './errors'

export enum TokenType {
  LEFT_BRACE,
  RIGHT_BRACE,
  LEFT_BRACKET,
  RIGHT_BRACKET,
  COLON,
  COMMA,
  STRING,
  NUMBER,
  TRUE,
  FALSE,
  NULL,
  EOF,
}

export interface Token {
  type: TokenType
  value?: unknown
  start: number
  end: number
}

/** A byte range only. Reading it never consumes or converts the current token. */
export interface PendingToken {
  readonly kind: 'string' | 'number' | 'literal'
  readonly state: 'unconfirmed' | 'incomplete'
  readonly byteStart: number
  readonly byteEnd: number
}

type State = 'idle' | 'string' | 'escape' | 'unicode' | 'number' | 'literal'
type NumberState =
  | 'sign'
  | 'zero'
  | 'integer'
  | 'point'
  | 'fraction'
  | 'exponent'
  | 'exponentSign'
  | 'digits'

interface TokenizerOptions {
  debug?: boolean
  signal?: AbortSignal
  /** Internal projection hooks. Standalone callers receive all values. */
  materialize?: () => boolean
  inSkippedContainer?: () => boolean
  recoverSeparator?: (byte: number, position: number) => boolean
  onStart?: (byte: number, position: number) => void
}

const initialCapacity = 64 * 1024
// Retain capacity across short bursts of small records between large values.
const reuseWindow = 1024

export class Tokenizer {
  private state: State = 'idle'
  private numberState: NumberState = 'zero'
  private buffer = new Uint8Array(initialCapacity)
  private recentPeak = 0
  private smallTokens = 0
  private length = 0
  private literal = ''
  private literalType = TokenType.NULL
  private pos = 0
  private start = 0
  private escaped = false
  private hexLeft = 0
  private continuation = 0
  private minByte = 128
  private maxByte = 191
  private keep = true
  private decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true })
  private stringCache: string[] = []
  private token: Token = { type: TokenType.NULL, start: 0, end: 0 }

  constructor(
    _source?: Uint8Array,
    private options: TokenizerOptions = {}
  ) {}

  public reset() {
    // An abandoned token will never reach emit(). Release its scratch space.
    if (this.state !== 'idle' && this.buffer.length > initialCapacity) {
      this.buffer = new Uint8Array(initialCapacity)
      this.smallTokens = this.recentPeak = 0
    }
    this.token.value = undefined
    this.state = 'idle'
    this.pos = this.start = this.length = 0
    this.continuation = 0
    this.minByte = 128
    this.maxByte = 191
  }

  /** The callback receives a reusable token. Clone it before retaining it. */
  public processChunk(chunk: Uint8Array, onToken: (token: Token) => void, check?: () => void) {
    const base = this.pos
    this.checkAbort()
    // Enter the retention check only on chunks that start with a grown buffer.
    // Keep it out of the common token loop.
    while (this.buffer.length > initialCapacity) {
      if (!this.scan(chunk, base, check)) return
      this.reviewCapacity()
      onToken(this.token)
    }
    while (this.scan(chunk, base, check)) onToken(this.token)
  }

  public *tokenize(chunk: Uint8Array): Generator<Token, void, undefined> {
    const base = this.pos
    this.checkAbort()
    while (this.scan(chunk, base)) {
      if (this.buffer.length > initialCapacity) this.reviewCapacity()
      yield { ...this.token }
    }
  }

  public getPendingToken(): PendingToken | undefined {
    if (this.state === 'idle') return undefined
    const kind = this.state === 'number' || this.state === 'literal' ? this.state : 'string'
    return {
      kind,
      state: kind === 'number' && this.numberCanEnd() ? 'unconfirmed' : 'incomplete',
      byteStart: this.start,
      byteEnd: this.pos,
    }
  }

  /** Flush a trailing number and reject incomplete tokens at end of input. */
  public finish(onToken: (token: Token) => void) {
    this.checkAbort()
    if (this.state === 'number') {
      this.endNumber()
      if (this.buffer.length > initialCapacity) this.reviewCapacity()
      onToken(this.token)
    } else if (this.state !== 'idle') throw new TokenizationError('Incomplete JSON token', this.pos)
  }

  public nextToken(): Token {
    if (this.state === 'number') {
      this.endNumber()
      if (this.buffer.length > initialCapacity) this.reviewCapacity()
      return { ...this.token }
    }
    this.finish(() => {})
    return { type: TokenType.EOF, start: this.pos, end: this.pos }
  }

  private checkAbort() {
    if (this.options.signal?.aborted) throw new AbortError()
  }

  private scan(chunk: Uint8Array, base: number, check?: () => void): boolean {
    for (let i = this.pos - base; i < chunk.length; i++) {
      if ((i & 32767) === 0) {
        this.checkAbort()
        check?.()
      }
      const b = chunk[i]
      const at = this.pos++
      if (this.state === 'idle') {
        if (b === 32 || b === 9 || b === 10 || b === 13) continue
        this.start = at
        this.options.onStart?.(b, at)
        switch (b) {
          case 123:
            return this.emit(TokenType.LEFT_BRACE)
          case 125:
            return this.emit(TokenType.RIGHT_BRACE)
          case 91:
            return this.emit(TokenType.LEFT_BRACKET)
          case 93:
            return this.emit(TokenType.RIGHT_BRACKET)
          case 58:
            return this.emit(TokenType.COLON)
          case 44:
            return this.emit(TokenType.COMMA)
          case 116:
            this.startLiteral('true', TokenType.TRUE)
            break
          case 102:
            this.startLiteral('false', TokenType.FALSE)
            break
          case 110:
            this.startLiteral('null', TokenType.NULL)
            break
          case 34:
            this.state = 'string'
            this.keep = this.options.materialize?.() ?? true
            this.escaped = false
            this.length = 0
            break
          default:
            if (b !== 45 && (b < 48 || b > 57)) {
              if (this.options.recoverSeparator?.(b, at)) continue
              throw new TokenizationError('Unexpected JSON byte', at)
            }
            this.state = 'number'
            this.numberState = b === 45 ? 'sign' : b === 48 ? 'zero' : 'integer'
            this.keep = this.options.materialize?.() ?? true
            this.length = 0
            if (this.keep) this.append(b)
        }
      } else if (this.state === 'string') {
        if (b >= 128 || this.continuation) this.validateUTF8(b, at)
        else if (b === 34)
          return this.emit(TokenType.STRING, this.keep ? this.decodeString() : undefined)
        else if (b === 92) {
          this.escaped = true
          this.state = 'escape'
        } else if (b < 32) throw new TokenizationError('Unescaped control character', at)
        else if (!this.keep || this.length >= 32) {
          // Scan ordinary ASCII in one run, stopping before the next budget
          // check or any byte needing JSON or UTF-8 state transitions.
          const limit = Math.min(chunk.length, i + 32768 - (i & 32767))
          let end = i + 1
          while (end < limit) {
            const next = chunk[end]
            if (next < 32 || next >= 128 || next === 34 || next === 92) break
            end++
          }
          if (this.keep && end - i < 16) {
            // Avoid constructing a typed-array view for short runs between
            // escapes or multibyte characters.
            for (let j = i; j < end; j++) this.append(chunk[j])
          } else if (this.keep) {
            const size = end - i
            if (this.length + size > this.buffer.length) this.grow()
            this.buffer.set(chunk.subarray(i, end), this.length)
            this.length += size
          }
          this.pos += end - i - 1
          i = end - 1
          continue
        }
        if (this.keep) this.append(b)
      } else if (this.state === 'escape') {
        if (b === 117) {
          this.state = 'unicode'
          this.hexLeft = 4
        } else {
          if (!'"\\/bfnrt'.includes(String.fromCharCode(b)))
            throw new TokenizationError('Invalid JSON escape', at)
          this.state = 'string'
        }
        if (this.keep) this.append(b)
      } else if (this.state === 'unicode') {
        if (!((b >= 48 && b <= 57) || (b >= 65 && b <= 70) || (b >= 97 && b <= 102)))
          throw new TokenizationError('Invalid Unicode escape', at)
        if (--this.hexLeft === 0) this.state = 'string'
        if (this.keep) this.append(b)
      } else if (this.state === 'number') {
        if (!this.numberByte(b)) {
          this.pos-- // delimiter belongs to the next token
          return this.endNumber()
        }
        if (this.keep) this.append(b)
      } else {
        if (b !== this.literal.charCodeAt(at - this.start))
          throw new TokenizationError('Invalid literal, expected ' + this.literal, at)
        if (this.pos - this.start === this.literal.length) return this.emit(this.literalType)
      }
    }
    return false
  }

  private emit(type: TokenType, value?: unknown): true {
    this.state = 'idle'
    this.token.type = type
    this.token.start = this.start
    this.token.end = this.pos
    this.token.value = value
    return true
  }

  // A skipped subtree can contain millions of tokens between two scratch uses.
  private reviewCapacity() {
    if (this.options.inSkippedContainer?.()) return
    const type = this.token.type
    const used = type === TokenType.STRING || type === TokenType.NUMBER ? this.length : 0
    if (used > this.buffer.length / 2) {
      this.smallTokens = this.recentPeak = 0
      return
    }
    this.recentPeak = Math.max(this.recentPeak, used)
    if (++this.smallTokens < reuseWindow) return
    let capacity = initialCapacity
    while (capacity < this.recentPeak) capacity *= 2
    this.buffer = new Uint8Array(capacity)
    this.smallTokens = this.recentPeak = 0
  }

  private startLiteral(literal: string, type: TokenType) {
    this.state = 'literal'
    this.literal = literal
    this.literalType = type
  }

  private grow() {
    const next = new Uint8Array(this.buffer.length * 2)
    next.set(this.buffer)
    this.buffer = next
  }

  private append(b: number) {
    if (this.length === this.buffer.length) this.grow()
    this.buffer[this.length++] = b
  }

  // Validate skipped strings too, without buffering them. Restrict the first
  // continuation byte to exclude overlong encodings, surrogates and > U+10FFFF.
  private validateUTF8(b: number, at: number) {
    if (this.continuation) {
      if (b < this.minByte || b > this.maxByte)
        throw new TokenizationError('Invalid UTF-8 continuation', at)
      this.continuation--
      this.minByte = 128
      this.maxByte = 191
      return
    }
    if (b < 0xc2 || b > 0xf4) throw new TokenizationError('Invalid UTF-8 lead byte', at)
    this.continuation = b < 0xe0 ? 1 : b < 0xf0 ? 2 : 3
    if (b === 0xe0) this.minByte = 0xa0
    if (b === 0xed) this.maxByte = 0x9f
    if (b === 0xf0) this.minByte = 0x90
    if (b === 0xf4) this.maxByte = 0x8f
  }

  private decodeString(): string {
    if (!this.escaped && this.length < 32) {
      if (!this.length) return ''
      // Look up a candidate without allocating a temporary string. The slot
      // is only a hint: verify every byte before returning the cached value.
      const slot = (this.length * 31 + this.buffer[0] * 17 + this.buffer[this.length - 1]) & 511
      const cached = this.stringCache[slot]
      if (cached?.length === this.length) {
        let i = 0
        while (i < this.length && this.buffer[i] === cached.charCodeAt(i)) i++
        if (i === this.length) return cached
      }
      return this.decodeCacheMiss(slot)
    }
    const text = this.decoder.decode(this.buffer.subarray(0, this.length))
    return this.escaped ? JSON.parse('"' + text + '"') : text
  }

  private decodeCacheMiss(slot: number): string {
    // Bound the cost of building a temporary ASCII prefix on a miss.
    if (this.length <= 16) {
      let key = ''
      for (let i = 0; i < this.length; i++) {
        if (this.buffer[i] >= 128) return this.decoder.decode(this.buffer.subarray(0, this.length))
        key += String.fromCharCode(this.buffer[i])
      }
      this.stringCache[slot] = key
      return key
    }
    const text = this.decoder.decode(this.buffer.subarray(0, this.length))
    // In valid UTF-8 only ASCII has one UTF-16 code unit per byte.
    if (text.length === this.length) this.stringCache[slot] = text
    return text
  }

  private numberByte(b: number): boolean {
    const state = this.numberState
    if (b >= 48 && b <= 57) {
      if (state === 'zero') throw new TokenizationError('Leading zero in number', this.pos - 1)
      if (state === 'sign') this.numberState = b === 48 ? 'zero' : 'integer'
      else if (state === 'point') this.numberState = 'fraction'
      else if (state === 'exponent' || state === 'exponentSign') this.numberState = 'digits'
    } else if (b === 46 && (state === 'integer' || state === 'zero')) this.numberState = 'point'
    else if (
      (b === 69 || b === 101) &&
      (state === 'integer' || state === 'zero' || state === 'fraction')
    )
      this.numberState = 'exponent'
    else if ((b === 43 || b === 45) && state === 'exponent') this.numberState = 'exponentSign'
    else if (b === 46 || b === 43 || b === 45 || b === 69 || b === 101)
      throw new TokenizationError('Invalid number', this.pos - 1)
    else return false
    return true
  }

  private numberCanEnd() {
    const state = this.numberState
    return state === 'zero' || state === 'integer' || state === 'fraction' || state === 'digits'
  }

  private endNumber() {
    if (!this.numberCanEnd()) throw new TokenizationError('Incomplete number', this.pos)
    return this.emit(TokenType.NUMBER, this.keep ? this.parseNumber() : undefined)
  }

  private parseNumber(): number {
    // All positive integers up to 15 digits fit in the safe range.
    if (
      this.length <= 15 &&
      this.buffer[0] !== 45 &&
      (this.numberState === 'zero' || this.numberState === 'integer')
    ) {
      let result = 0
      for (let i = 0; i < this.length; i++) result = result * 10 + (this.buffer[i] - 48)
      return result
    }
    return Number(this.decoder.decode(this.buffer.subarray(0, this.length)))
  }
}
