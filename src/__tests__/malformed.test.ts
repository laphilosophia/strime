import { describe, expect, it, vi } from 'vitest'
import { Engine, StrimeParser, TokenizationError, query } from '../index'

describe('Partial JSON recovery', () => {
  const map = new StrimeParser('{ id, amount }').parse()
  const encode = (text: string) => new TextEncoder().encode(text)

  it.each([
    ['{"id": !!! "ü😃" !!!, "amount":12}', { id: 'ü😃', amount: 12 }],
    ['{"id" 7,"amount":12}', { id: 7, amount: 12 }],
    ['{"id":7,"extra" {"id":8},"amount":12}', { id: 7, amount: 12 }],
    ['{"id":7,"amount":"unfinished', { id: 7 }],
  ] as const)('recovers %s independently of chunk boundaries', (json, expected) => {
    const input = encode(json)
    expect(() => new Engine(map).execute(input)).toThrow(TokenizationError)
    const onMatch = vi.fn()
    const engine = new Engine(map, { allowPartial: true, onMatch })
    for (let i = 0; i <= input.length; i++) {
      engine.reset()
      engine.processChunk(input.subarray(0, i))
      engine.processChunk(input.subarray(i))
      expect(engine.getResult()).toEqual(expected)
    }
    expect(onMatch).not.toHaveBeenCalled()
  })

  it.each([
    '{"id" "amount":12}',
    '{"id" "amou',
    '{"id":!!!,"amount":12}',
    '{"id":12!3}',
    '{"id":12!3',
    '{"id":12e}',
    '{"id":truX}',
    '{"id":!!!"\\q"}',
    '{"id":7,"extra":[1,]}',
    '{"id":7}!!!',
  ])('rejects ambiguous or corrupt input %s', (json) => {
    const onMatch = vi.fn()
    const engine = new Engine(map, { allowPartial: true, onMatch })
    expect(() => engine.executeChunked(encode(json), 1)).toThrow(TokenizationError)
    expect(onMatch).not.toHaveBeenCalled()
  })

  it('validates UTF-8 even in an ignored field after recovery', () => {
    const prefix = encode('{"id" 7,"extra":"')
    const engine = new Engine(map, { allowPartial: true })
    engine.processChunk(prefix)
    expect(() => engine.processChunk(Uint8Array.of(255))).toThrow(
      expect.objectContaining({ code: 'TOKENIZATION_ERROR', position: prefix.length })
    )
  })

  it.each(['object', 'raw'] as const)(
    'isolates recovered records from the %s sink',
    async (emitMode) => {
      const onMatch = vi.fn()
      const onRawMatch = vi.fn()
      const result = await query('[{"id":1},{"id" 2},{"id":3}]', '{ id }', {
        allowPartial: true,
        emitMode,
        sink: { onMatch, onRawMatch },
      })
      expect(result).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
      expect(onMatch.mock.calls).toEqual(emitMode === 'object' ? [[{ id: 1 }], [{ id: 3 }]] : [])
      expect(onRawMatch.mock.calls).toEqual(
        emitMode === 'raw' ? [[encode('{"id":1}')], [encode('{"id":3}')]] : []
      )
    }
  )

  it('charges recovered items even when only intact items are delivered', async () => {
    const onMatch = vi.fn()
    const input = '[{"id" 7},{"id":8}]'
    const options = { onMatch, collectResults: false, allowPartial: true }
    await expect(query(input, '{ id }', { ...options, budget: { maxMatches: 1 } })).rejects.toThrow(
      expect.objectContaining({ code: 'BUDGET_EXHAUSTED_MATCHES' })
    )
    expect(onMatch).not.toHaveBeenCalled()
    await expect(query(input, '{ id }', options)).resolves.toBeUndefined()
    expect(onMatch.mock.calls).toEqual([[{ id: 8 }]])
  })

  it('preserves a closed last item at EOF without bypassing the match limit', () => {
    const input = encode('[{"id":7},{"id":8}')
    for (const maxMatches of [1, 2]) {
      const onMatch = vi.fn()
      const engine = new Engine(map, { allowPartial: true, budget: { maxMatches }, onMatch })
      const read = () => engine.executeChunked(input, 1)
      if (maxMatches === 1)
        expect(read).toThrow(expect.objectContaining({ code: 'BUDGET_EXHAUSTED_MATCHES' }))
      else expect(read()).toEqual([{ id: 7 }, { id: 8 }])
      expect(onMatch.mock.calls).toEqual([[{ id: 7 }]])
    }
  })
})

describe('TD-04 / document validation', () => {
  it.each([
    '',
    ' ',
    '{"id":7,"amount":12',
    '{"amount":12e}',
    '{"id":7,"x":truX}',
    '{"id":1}x',
    '{"id":"x',
    '{"id": !!! 7}',
    '{"id":1,}',
    '{"id":1 "x":2}',
    '{"id" 1}',
    '{"id":}',
    '{1:2}',
    '{"x":[1,]}',
    '{"x":[1 2]}',
    '{"x":[}',
    '{"x":{]}',
    '{"x":{"ignored":12e}}',
    '{"x":"\\q"}',
    '{"x":"\\u00gg"}',
    '{"x":"a\nb"}',
    '{}{}',
    '[',
    '[1',
    'true false',
    '01',
    '-',
    '1.',
    '1.e2',
    '1e+',
    'nul',
  ])('rejects invalid input %j', async (json) => {
    const onMatch = vi.fn()
    await expect(query(json, '{ id, amount }', { onMatch })).rejects.toBeInstanceOf(
      TokenizationError
    )
    expect(onMatch).not.toHaveBeenCalled()
  })

  it('reports absolute offsets inside a skipped subtree', () => {
    const engine = new Engine(new StrimeParser('{ id }').parse())
    const prefix = new TextEncoder().encode('{"x":{"ä":')
    engine.processChunk(prefix)
    expect(() => engine.processChunk(Uint8Array.of(33))).toThrow(
      expect.objectContaining({ position: prefix.length })
    )
  })

  it.each([0, 31, 128, 255])('rejects byte %i after a long skipped ASCII run', (byte) => {
    const engine = new Engine(new StrimeParser('{ id }').parse())
    const prefix = new TextEncoder().encode('{"extra":"' + 'x'.repeat(65536))
    const input = new Uint8Array(prefix.length + 1)
    input.set(prefix)
    input[prefix.length] = byte
    expect(() => engine.execute(input)).toThrow(
      expect.objectContaining({ code: 'TOKENIZATION_ERROR', position: prefix.length })
    )
  })

  it('requires explicit partial reads for incomplete input', async () => {
    expect(
      await query('{"id":7,"name":"unfinished', '{ id, name }', { allowPartial: true })
    ).toEqual({ id: 7 })
    await expect(query('{"id":!!!}', '{ id }', { allowPartial: true })).rejects.toThrow(
      TokenizationError
    )
  })
})
