import { describe, expect, it, vi } from 'vitest'
import { Engine, StrimeParser, type FanOutLimits } from '../index'

const encode = (text: string) => new TextEncoder().encode(text)
const prefix = encode('{"extra":{"x":')
const suffix = encode('},"id":7}')
const selections = ['{ id }', '{ extra { x }, id }'].map((s) => new StrimeParser(s).parse())

function* layouts(input: Uint8Array) {
  yield [input]
  for (let i = 1; i < input.length; i++) yield [input.subarray(0, i), input.subarray(i)]
  yield Array.from(input, (byte) => Uint8Array.of(byte))
}

function checkRejected(
  body: string | Uint8Array,
  expected: { code: string; position?: number; limit?: number; actual?: number },
  fanOutLimits?: FanOutLimits
) {
  const value = typeof body === 'string' ? encode(body) : body
  const input = new Uint8Array([...prefix, ...value, ...suffix])
  for (const map of selections) {
    const onMatch = vi.fn()
    const engine = new Engine(map, { onMatch, fanOutLimits })
    for (const parts of layouts(input)) {
      engine.reset()
      expect(() => {
        for (const part of parts) engine.processChunk(part)
        engine.getResult()
      }).toThrow(expect.objectContaining(expected))
    }
    expect(onMatch).not.toHaveBeenCalled()
    expect(engine.getStats().matchedCount).toBe(0)
  }
}

describe('selection-independent validation', () => {
  it.each([
    '{"extra":{"x":"a\\"b}][ü😃"},"id":7}',
    '{"extra":{"x":[null,{"k":"\\u0022}","v":[false,1.3e-7]}]},"id":7}',
    '{"a":{"s":"ü"},"id":7,"b":[{"id":99},[]],"c":{"k":"x"}}',
    '{"a":[{},[],{"b":[{"x":"ü"}]}],"b":{"id":77},"id":7}',
  ])('preserves the selected sibling and original bytes for %s', (json) => {
    const input = encode(json)
    const onRawMatch = vi.fn()
    const engine = new Engine(selections[0], { emitMode: 'raw', sink: { onRawMatch } })
    for (const parts of layouts(input)) {
      engine.reset()
      onRawMatch.mockClear()
      for (const part of parts) engine.processChunk(part)
      expect(engine.getResult()).toStrictEqual({ id: 7 })
      expect(onRawMatch).toHaveBeenCalledExactlyOnceWith(input)
    }
  })

  it.each([
    ['truX', 3],
    ['12e', 3],
    ['[1,]', 3],
    ['[1}', 2],
    ['"\\q"', 2],
    ['{"a" 2}', 5],
    [Uint8Array.of(34, 0xc0, 0xaf, 34), 1],
    [Uint8Array.of(34, 0xe0, 0x9f, 0xbf, 34), 2],
    [Uint8Array.of(34, 0xed, 0xa0, 0x80, 34), 2],
    [Uint8Array.of(34, 0xf0, 0x8f, 0xbf, 0xbf, 34), 2],
    [Uint8Array.of(34, 0xf4, 0x90, 0x80, 0x80, 34), 2],
    [Uint8Array.of(34, 0xf0, 0x90, 0x80, 34), 4],
  ] as const)('reports the same offending byte for %j', (body, offset) => {
    checkRejected(body, { code: 'TOKENIZATION_ERROR', position: prefix.length + offset })
  })

  it.each([
    ['[[1]]', { maxDepth: 2 }, 'DEPTH'],
    ['[1,2,3]', { maxArraySize: 2 }, 'ARRAY_SIZE'],
    ['{"a":0,"b":1,"c":2}', { maxObjectKeys: 2 }, 'OBJECT_KEYS'],
  ] as const)('enforces %j limits across scanner boundaries', (body, limits, code) => {
    checkRejected(body, { code: 'ERR_Strime_FANOUT_' + code, limit: 2, actual: 3 }, limits)
  })

  it('retains recovery diagnostics even when a subtree is omitted', () => {
    const input = encode('{"extra":{"x" 12},"id":7}')
    for (const [i, map] of selections.entries()) {
      const engine = new Engine(map, { allowPartial: true, metadata: true })
      for (const parts of layouts(input)) {
        engine.reset()
        for (const part of parts) engine.processChunk(part)
        const { data, metadata } = engine.getResult()
        expect(data).toStrictEqual(i ? { extra: { x: 12 }, id: 7 } : { id: 7 })
        expect(metadata.records[0]).toMatchObject({
          status: 'recovered',
          issues: [{ code: 'MISSING_COLON', position: input.indexOf(49) }],
        })
      }
    }
  })
})
