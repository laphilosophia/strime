import { describe, it, expect, vi } from 'vitest'
import {
  AbortError,
  BudgetExhaustedError,
  Engine,
  FanOutLimitError,
  ndjsonParallel,
  ndjsonStream,
  ParseError,
  query,
  StrimeParser,
  subscribe,
  TokenizationError,
} from '../index'

const bytes = (text: string) => new TextEncoder().encode(text)
function stream(...parts: string[]) {
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const part of parts) c.enqueue(bytes(part))
      c.close()
    },
  })
}
async function collect(rows: AsyncIterable<unknown>) {
  const result = []
  for await (const row of rows) result.push(row)
  return result
}

describe('NDJSON record boundaries', () => {
  it.each([true, false])('preserves whole rows and bytes (parallel=%s)', async (parallel) => {
    const lines = ['[{"id":1},{"id":2}]', '{"id":3,"x":true}', '[]', 'null']
    for (const emitMode of ['object', 'raw'] as const) {
      const rows = await collect(
        ndjsonParallel(stream(...lines.join('\n')), '{ id }', { parallel, workers: 2, emitMode })
      )
      expect(rows).toEqual(
        emitMode === 'raw' ? lines.map(bytes) : [[{ id: 1 }, { id: 2 }], { id: 3 }, [], null]
      )
    }
  })
  it('propagates worker errors in order and releases a live source', async () => {
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes('{"id":7}\n{"id":12e}\n{"id":9}\n'))
      },
    })
    const rows = ndjsonParallel(source, '{ id }', { parallel: true, workers: 2 })
    expect((await rows.next()).value).toEqual({ id: 7 })
    await expect(rows.next()).rejects.toMatchObject({ line: 2, code: 'TOKENIZATION_ERROR' })
    expect(source.locked).toBe(false)
  })
  it('terminates workers and releases a pending read on early return', async () => {
    const source = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes('{"id":7}\n'))
      },
    })
    for await (const row of ndjsonParallel(source, '{ id }', { parallel: true, workers: 1 })) {
      expect(row).toEqual({ id: 7 })
      break
    }
    expect(source.locked).toBe(false)
  })
  it('reports one error per discarded line through LF and EOF', async () => {
    const errors: number[] = []
    const source = stream(
      ' '.repeat(11),
      ' '.repeat(11),
      '{"id":7}\n{"id":8}\n',
      '{"id":',
      '\n',
      'x'.repeat(11),
      'more'
    )
    expect(
      await collect(
        ndjsonStream(source, '{ id }', {
          maxLineLength: 10,
          skipErrors: true,
          onError: (e) => errors.push(e.lineNumber),
        })
      )
    ).toEqual([{ id: 8 }])
    expect(errors).toEqual([1, 3, 4])
  })
  it('rejects truncated final lines', async () => {
    await expect(collect(ndjsonStream(stream('{"id":7,"amount":12'), '{ id }'))).rejects.toThrow(
      TokenizationError
    )
  })
  it('keeps budget and abort errors fatal with skipErrors', async () => {
    const onError = vi.fn()
    for (const budget of [{ maxBytes: 9 }, { maxMatches: 1 }]) {
      await expect(
        collect(
          ndjsonStream(stream('{"id":1}\n{"id":2}'), '{ id }', {
            skipErrors: true,
            onError,
            budget,
          })
        )
      ).rejects.toThrow(BudgetExhaustedError)
    }
    const c = new AbortController()
    const source = new ReadableStream<Uint8Array>()
    const read = collect(
      ndjsonStream(source, '{ id }', { skipErrors: true, signal: c.signal, onError })
    )
    c.abort()
    await expect(read).rejects.toThrow(AbortError)
    expect(source.locked).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })
})

describe('TD-11/12/14', () => {
  it('keeps explicit zeroes and defaults missing or null aliased fields', async () => {
    expect(await query('[{},{"x":null},{"x":0}]', '{ y: x @default(value:"pending") }')).toEqual([
      { y: 'pending' },
      { y: 'pending' },
      { y: 0 },
    ])
    expect(
      await query({ a: 12.78, b: 'text' }, '{ a @formatNumber(dec:0), b @substring(len:0) }')
    ).toEqual({ a: 13, b: '' })
  })
  it.each([
    '{}',
    '{ name @substring() }',
    '{ id } trailing',
    '{ id @missing }',
    '{ name @substring(len:) }',
    '{ id, }',
    '{ id name }',
    '{ x @default(value:"bad\\q") }',
  ])('rejects %s with a typed parse error', async (schema) => {
    await expect(query('{}', schema)).rejects.toThrow(ParseError)
  })
  it('releases both valid and failed query streams', async () => {
    const good = stream('{"id":7}')
    const bad = stream('{"id":')
    await query(good, '{ id }')
    await expect(query(bad, '{ id }')).rejects.toThrow(TokenizationError)
    expect(good.locked || bad.locked).toBe(false)
  })
  it('limits sink concurrency and allows streaming without result collection', async () => {
    let running = 0,
      peak = 0
    const matches: number[] = []
    const rows = Array.from({ length: 100 }, (_, id) => ({ id }))
    const result = await query(stream(JSON.stringify(rows)), '{ id }', {
      collectResults: false,
      sink: {
        async onMatch(item) {
          peak = Math.max(peak, ++running)
          await Promise.resolve()
          matches.push(item.id)
          running--
        },
      },
    })
    expect(result).toBeUndefined()
    expect(matches).toEqual(rows.map((r) => r.id))
    expect(peak).toBe(1)
  })
  it('does not report completion on unsubscribe during read', async () => {
    const onComplete = vi.fn(),
      onError = vi.fn()
    const source = new ReadableStream<Uint8Array>()
    const sub = subscribe(source, '{ id }', { onMatch: vi.fn(), onComplete, onError })
    sub.unsubscribe()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(source.locked).toBe(false)
    expect(onComplete).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })
  it.each(['{"x":[[1],2]}', '{"x":{"y":{"id":1},"z":2}}', '[{},{}]'])(
    'checks nested and skipped fan-out per container in %s',
    (json) => {
      const engine = new Engine(new StrimeParser('{ id }').parse(), {
        fanOutLimits: { maxArraySize: 1, maxObjectKeys: 1 },
      })
      expect(() => engine.executeChunked(bytes(json), 1)).toThrow(FanOutLimitError)
      engine.reset()
      expect(engine.execute(bytes('{"id":1}'))).toEqual({ id: 1 })
    }
  )
  it('emits one raw slice per scalar or structure across single-byte chunks', () => {
    const raw: string[] = []
    const engine = new Engine(new StrimeParser('{ id }').parse(), {
      emitMode: 'raw',
      sink: {
        onRawMatch: (b) => {
          raw.push(new TextDecoder().decode(b))
        },
      },
    })
    const items = ['"a\\"b"', '-1.20e+3', 'null', '[1,2]', '{"id": 1,"ignored":true}']
    engine.executeChunked(bytes('[ ' + items.join(' , ') + ' ]'), 1)
    expect(raw).toEqual(items)
    expect(engine.getStats().matchedCount).toBe(items.length)
  })
})
