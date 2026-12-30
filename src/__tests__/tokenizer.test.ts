import { describe, expect, it } from 'vitest'
import { Tokenizer, TokenType } from '../core/tokenizer'
import { Engine } from '../core/engine'

describe('token buffer retention', () => {
  const initial = 65536
  const encode = (value: string) => new TextEncoder().encode(value)
  const large = 'a'.repeat(8 * initial) + 'ü'
  const input = encode(JSON.stringify(large))
  const small = encode('{"id":1}')

  it('reuses scratch across records with dense ignored arrays', () => {
    const engine = new Engine({ id: true })
    const row = encode(JSON.stringify({ id: large, extra: Array(2048).fill(1) }))
    const tokenizer = engine['tokenizer']
    engine.executeChunked(row, initial)
    const grown = tokenizer['buffer']
    expect(grown.byteLength).toBe(16 * initial)
    engine.reset()
    engine.executeChunked(row, initial)
    expect(tokenizer['buffer'] === grown).toBe(true)
  })

  it('releases unmatched keys before scanning the value', () => {
    const engine = new Engine({ id: true })
    engine.processChunk(encode('{"' + large + '":['))
    expect(engine['stack'][0].key === undefined).toBe(true)
    engine.processChunk(encode('1],"id":2}'))
    expect(engine.getResult()).toEqual({ id: 2 })
  })

  it('still shrinks during a long run of selected nulls', () => {
    const engine = new Engine({}, { collectResults: false })
    engine.processChunk(encode('[' + JSON.stringify(large)))
    engine.processChunk(encode(',null'.repeat(1024) + ']'))
    engine.getResult()
    expect(engine['tokenizer']['buffer'].byteLength).toBe(initial)
  })

  it('keeps the same buffer across nearby large documents and shrinks after small ones', () => {
    const engine = new Engine({ id: true })
    const tokenizer = engine['tokenizer']
    const row = encode(JSON.stringify({ id: large }))
    expect(engine.execute(row)).toEqual({ id: large })
    const grown = tokenizer['buffer']
    expect(grown.byteLength).toBe(16 * initial)
    for (let i = 0; i < 64; i++) {
      engine.reset()
      engine.execute(small)
    }
    engine.reset()
    expect(engine.executeChunked(row, 4096)).toEqual({ id: large })
    expect(tokenizer['buffer'] === grown).toBe(true)
    for (let i = 0; i < 1000; i++) {
      engine.reset()
      engine.execute(small)
    }
    expect(tokenizer['buffer'].byteLength).toBe(initial)
    engine.reset()
    expect(engine.executeChunked(row, initial)).toEqual({ id: large })
  })

  it('does not retain a decoded root string or abandoned token after reset', () => {
    const tokenizer = new Tokenizer()
    const [token] = [...tokenizer.tokenize(input)]
    tokenizer.reset()
    expect(tokenizer['token'].value).toBeUndefined()
    expect(token.value).toBe(large)
    tokenizer.processChunk(input.subarray(0, -1), () => {
      throw Error('unexpected output')
    })
    tokenizer.reset()
    expect(tokenizer['buffer'].byteLength).toBe(initial)
    expect(tokenizer.getPendingToken()).toBeUndefined()
  })

  it('keeps a useful intermediate capacity for a stream of medium-sized values', () => {
    const tokenizer = new Tokenizer()
    const medium = encode(JSON.stringify('z'.repeat(initial + 1)))
    Array.from(tokenizer.tokenize(input))
    for (let i = 0; i < 1024; i++) {
      const [item] = [...tokenizer.tokenize(i % 100 === 0 ? medium : encode('"ok"'))]
      expect(item.end - item.start).toBe(i % 100 === 0 ? medium.length : 4)
    }
    expect(tokenizer['buffer'].byteLength).toBe(2 * initial)
  })

  it('shrinks inside a streamed array without discarding an in-progress token', () => {
    const values: unknown[] = []
    const engine = new Engine(
      { id: true },
      { collectResults: false, onMatch: (v) => values.push(v) }
    )
    engine.processChunk(encode('["'))
    engine.processChunk(input.subarray(1, -2))
    for (let i = 0; i < 1100; i++) engine.processChunk(new Uint8Array())
    engine.processChunk(input.subarray(-2))
    engine.processChunk(encode(',0'.repeat(1024) + ']'))
    expect(engine.getResult()).toBeUndefined()
    expect(values[0]).toBe(large)
    expect(values).toHaveLength(1025)
    expect(engine['tokenizer']['buffer'].byteLength).toBe(initial)
  })

  it('tracks large keys, skips unselected values and skips keys in ignored subtrees', () => {
    const engine = new Engine({ id: true })
    expect(
      engine.execute(encode(JSON.stringify({ x: large, y: { [large]: true }, id: 1 })))
    ).toEqual({ id: 1 })
    expect(engine['tokenizer']['buffer'].byteLength).toBe(initial)
    engine.reset()
    expect(engine.execute(encode(JSON.stringify({ [large]: 1, id: 2 })))).toEqual({ id: 2 })
    expect(engine['tokenizer']['buffer'].byteLength).toBe(16 * initial)
  })

  it('accounts for numbers terminated by EOF across resets', () => {
    const tokenizer = new Tokenizer()
    const number = encode('0.' + '0'.repeat(initial))
    tokenizer.processChunk(number, () => {})
    expect(tokenizer.nextToken().value).toBe(0)
    for (let i = 0; i < 1024; i++) {
      tokenizer.reset()
      tokenizer.processChunk(Uint8Array.of(49), () => {})
      tokenizer.finish((t) => expect(t.value).toBe(1))
    }
    expect(tokenizer['buffer'].byteLength).toBe(initial)
  })
})

describe('Tokenizer', () => {
  it('verifies colliding short strings before reusing a cache entry', () => {
    const strings = ['actor', 'amber', 'actor', 'actor', 'aüer', 'aüer', 'amber', '']
    const tokens = new Tokenizer().tokenize(new TextEncoder().encode(JSON.stringify(strings)))
    expect([...tokens].filter((t) => t.type === TokenType.STRING).map((t) => t.value)).toEqual(
      strings
    )
  })

  it('preserves budget checks and offsets across long ASCII runs', () => {
    const value = 'a'.repeat(65534) + 'ü' + 'b'.repeat(32768) + String.fromCharCode(34, 10) + 'end'
    const input = new TextEncoder().encode(JSON.stringify(value))
    let checks = 0
    const tokens: unknown[] = []
    new Tokenizer().processChunk(
      input,
      (token) => tokens.push({ ...token }),
      () => {
        checks++
      }
    )
    expect(checks).toBe(Math.ceil(input.length / 32768))
    expect(tokens).toEqual([{ type: TokenType.STRING, start: 0, end: input.length, value }])
  })

  it('should tokenize a simple object', () => {
    const json = '{"a": 1, "b": true}'
    const buffer = new TextEncoder().encode(json)
    const tokenizer = new Tokenizer()

    const tokens: Array<{ type: TokenType; value?: unknown }> = []
    tokenizer.processChunk(buffer, (token) => {
      // Clone token because it's reused
      tokens.push({
        type: token.type,
        value: token.value,
      })
    })

    expect(tokens[0].type).toBe(TokenType.LEFT_BRACE)
    expect(tokens[1].type).toBe(TokenType.STRING) // "a"
    expect(tokens[1].value).toBe('a')
    expect(tokens[2].type).toBe(TokenType.COLON)
    expect(tokens[3].type).toBe(TokenType.NUMBER) // 1
    expect(tokens[3].value).toBe(1)
    expect(tokens[4].type).toBe(TokenType.COMMA)
    expect(tokens[5].type).toBe(TokenType.STRING) // "b"
    expect(tokens[6].type).toBe(TokenType.COLON)
    expect(tokens[7].type).toBe(TokenType.TRUE)
    expect(tokens[8].type).toBe(TokenType.RIGHT_BRACE)
  })

  it('should handle chunked data', () => {
    const tokenizer = new Tokenizer()
    const chunk1 = new TextEncoder().encode('{"name": "Leanne')
    const chunk2 = new TextEncoder().encode(' Graham"}')

    const tokens1: Array<{ type: TokenType }> = []
    tokenizer.processChunk(chunk1, (token) => {
      tokens1.push({ type: token.type })
    })
    expect(tokens1).toHaveLength(3) // {, "name", :

    const tokens2: Array<{ type: TokenType; value?: unknown }> = []
    tokenizer.processChunk(chunk2, (token) => {
      tokens2.push({ type: token.type, value: token.value })
    })
    expect(tokens2).toHaveLength(2) // "Leanne Graham", }
    expect(tokens2[0].value).toBe('Leanne Graham')
  })
})
