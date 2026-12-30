import { describe, expect, it, vi } from 'vitest'
import { Engine, StrimeParser, Tokenizer, TokenType, query, build } from '../index'

const bytes = (s: string) => new TextEncoder().encode(s)
const id = new StrimeParser('{ id }').parse()

describe('TD-01 / #6', () => {
  it('keeps colliding keys and values distinct across cache and chunk boundaries', () => {
    const prefix = 'a'.repeat(29)
    const bodies = [
      'a'.repeat(14) + 'ü',
      'a'.repeat(15) + 'ü',
      'a'.repeat(13) + '😀',
      'a'.repeat(16),
      'a'.repeat(17),
      'a'.repeat(17),
      prefix + 'xa',
      prefix + 'ya',
      prefix + 'xa',
      prefix + 'ü',
      prefix + 'aü',
      'a'.repeat(27) + '😀',
      'a'.repeat(28) + '😀',
      'a'.repeat(25) + '\\u00fc',
      'a'.repeat(26) + '\\u00fc',
      '\\uD800',
      '\\uFEFF',
      '\uFEFF',
    ]
    const json = '[' + bodies.map((s) => '{"amber":"ignored","actor":"' + s + '"}').join(',') + ']'
    const expected = JSON.parse(json).map(({ actor }: { actor: string }) => ({ actor }))
    const input = bytes(json)
    const engine = new Engine(new StrimeParser('{ actor }').parse())
    for (const size of [1, 2, 3, 7, 31, 32, input.length]) {
      engine.reset()
      expect(engine.executeChunked(input, size)).toStrictEqual(expected)
    }
  })

  it.each([
    'Muller',
    'Müller',
    'a'.repeat(29) + 'ü',
    'a'.repeat(30) + 'ü',
    'M\\u00fcller',
    '\\uD83D\\uDE00',
    'a\\nb\\tc\\rd\\be\\ff',
    'x'.repeat(40) + '\\u00fc',
    'M\\\\u00fcller',
    'a\\"b\\/c\\\\d',
    '\uFEFF' + 'x'.repeat(30),
  ])('decodes %j exactly once', async (body) => {
    const json = '{"name":"' + body + '"}'
    expect(await query(json, '{ name }')).toStrictEqual(JSON.parse(json))
  })

  it.each(['processChunk', 'tokenize'])(
    '%s preserves key and value across byte boundaries',
    (method) => {
      for (const json of [
        '{"şehir":"Köln"}',
        '{"\\u015fehir":"K\\u00f6ln\\n\\uD83D\\uDE00"}',
        '{"name":"a\\"b\\\\c"}',
      ]) {
        const input = bytes(json)
        const expected = Object.entries(JSON.parse(json)).flat()
        const t = new Tokenizer()
        const check = (chunks: Iterable<Uint8Array>) => {
          t.reset()
          const strings: unknown[] = []
          const collect = (token: { type: TokenType; value?: unknown }) => {
            if (token.type === TokenType.STRING) strings.push(token.value)
          }
          for (const chunk of chunks) {
            if (method === 'processChunk') t.processChunk(chunk, collect)
            else for (const token of t.tokenize(chunk)) collect(token)
          }
          expect(strings).toStrictEqual(expected)
        }
        check(Array.from(input, (b) => Uint8Array.of(b)))
        for (let i = 0; i <= input.length; i++) check([input.subarray(0, i), input.subarray(i)])
      }
    }
  )

  it('matches escaped keys', async () => {
    expect(await query('{"\\u0069d":7}', '{ id }')).toEqual({ id: 7 })
  })

  it.each([65536, 65537, 131074])('preserves %i bytes and split UTF-8', async (size) => {
    for (const name of ['a'.repeat(size - 1) + 'Z', 'a'.repeat(size - 1) + 'ü']) {
      const result = await query({ name }, '{ name }')
      expect(result.name.length).toBe(name.length)
      expect(result.name).toBe(name)
    }
  })
})

describe('TD-02/06', () => {
  it.each([
    '{"extra":{"memo":"hello"},"id":7}',
    JSON.stringify({ extra: [{ memo: 'ä\\"}][', a: [null, true, 2.4e-7] }], id: 7 }),
  ])('preserves projection and raw bytes at every split of %s', (json) => {
    const input = bytes(json)
    const raw: string[] = []
    const engine = new Engine(id, {
      emitMode: 'raw',
      sink: {
        onRawMatch(b) {
          raw.push(new TextDecoder().decode(b))
        },
      },
    })
    for (let i = 0; i <= input.length; i++) {
      engine.reset()
      engine.processChunk(input.subarray(0, i))
      engine.processChunk(input.subarray(i))
      expect(engine.getResult()).toStrictEqual({ id: 7 })
      expect(raw.splice(0)).toEqual([json])
    }
  })
  it.each([4096, 65536])('keeps state for %i-byte chunks', (size) => {
    const input = bytes(JSON.stringify({ extra: { memo: 'x'.repeat(65536) }, id: 7 }))
    expect(new Engine(id).executeChunked(input, size)).toEqual({ id: 7 })
  })
})

it('TD-03 converts whole numeric tokens exactly as JSON.parse does', async () => {
  for (const value of [
    '1.' + '0'.repeat(65534) + 'e2',
    '1234567890123456780',
    '-0',
    '9007199254740991',
    '-12.34',
    '1.234e2',
    '0.1',
  ]) {
    const json = '{"id":' + value + '}'
    expect((await query(json, '{ id }')).id).toBe(JSON.parse(json).id)
  }
})

it('TD-07 starts repeated reads in the root context', async () => {
  const input = bytes(
    JSON.stringify({ padding: Array(1100).fill('x'.repeat(1000)), id: 7, name: 'sample' })
  )
  const db = build(input, { mode: 'indexed' })
  for (const schema of ['{ id }', '{ id }', '{ name }', '{ id, name }'])
    expect(await db.read(schema)).toEqual(await query(input, schema))
})

it('TD-09 matches only explicit fields and safely assigns aliases', async () => {
  const json =
    '{"id":7,"constructor":"a","toString":2,"child":{"id":8,"constructor":3,"toString":{},"__proto__":1}}'
  expect(await query(json, '{ id, child { id } }')).toStrictEqual({ id: 7, child: { id: 8 } })
  expect(
    await query(json, '{ __proto__: child { value: __proto__ }, toString: id }')
  ).toStrictEqual({ ['__proto__']: { value: 1 }, toString: 7 })
})

it('TD-10 counts completed records and separates raw callbacks', async () => {
  const onMatch = vi.fn()
  const onRawMatch = vi.fn()
  const sink = { onMatch, onRawMatch }
  const data = { id: 7, amount: 12 }
  await query(data, '{ id, amount }', { sink, budget: { maxMatches: 1 } })
  expect(onMatch.mock.calls).toEqual([[data]])
  await query(data, '{ id, amount }', { sink, emitMode: 'raw' })
  expect(onMatch).toHaveBeenCalledTimes(1)
  expect(onRawMatch).toHaveBeenCalledTimes(1)
})
