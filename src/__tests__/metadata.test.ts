import { describe, expect, it, vi } from 'vitest'
import { build, Engine, query, subscribe, TokenizationError, Tokenizer } from '../index'
import type { RecordMetadata, StrimeStats } from '../index'

const bytes = (s: string) => new TextEncoder().encode(s)
const text = (b: Uint8Array) => new TextDecoder().decode(b)
const fixture = ' [ {"id":"ü😃"}, {"id" 2}, {"id":3}  '
const input = bytes(fixture)
const records = ['{"id":"ü😃"}', '{"id" 2}', '{"id":3}']
const projected = [{ id: 'ü😃' }, { id: 2 }, { id: 3 }]
const quality = { complete: 1, recovered: 1, partial: 1 }

describe('partial EOF diagnostics', () => {
  it('isolates telemetry from the record and document ranges', async () => {
    const result = await query('{"id":7', '{ id }', {
      allowPartial: true,
      metadata: true,
      sink: {
        onStats(stats) {
          if (stats.pendingToken) Object.assign(stats.pendingToken, { byteStart: 999 })
        },
      },
    })
    expect(result.metadata.pendingToken?.byteStart).toBe(6)
    expect(result.metadata.records[0].pendingToken?.byteStart).toBe(6)
  })

  it('requires reset before accepting more input after partial EOF', () => {
    const engine = new Engine({}, { allowPartial: true, metadata: true })
    engine.processChunk(bytes('[1'))
    const first = engine.getResult()
    expect(() => engine.processChunk(bytes('2]'))).toThrow(/reset/)
    expect(engine.getResult()).toEqual(first)
    engine.reset()
    expect(engine.execute(bytes('[12]')).metadata).not.toHaveProperty('pendingToken')
  })

  it.each([
    ['7', 'number', 'unconfirmed'],
    ['-0', 'number', 'unconfirmed'],
    ['-1.5', 'number', 'unconfirmed'],
    ['1e+9', 'number', 'unconfirmed'],
    ['-', 'number', 'incomplete'],
    ['0.', 'number', 'incomplete'],
    ['12e', 'number', 'incomplete'],
    ['12e-', 'number', 'incomplete'],
    ['tru', 'literal', 'incomplete'],
    ['nu', 'literal', 'incomplete'],
    ['"ü😃', 'string', 'incomplete'],
    ['"x\\', 'string', 'incomplete'],
    ['"\\u00', 'string', 'incomplete'],
  ])('keeps %s out of the projection across all byte splits', (suffix, kind, state) => {
    const prefix = '{"x":"ü","id":'
    const b = bytes(prefix + suffix)
    const pendingToken = {
      kind,
      state,
      byteStart: bytes(prefix).length,
      byteEnd: b.length,
      expected: 'value',
    }
    const onMatch = vi.fn()
    const engine = new Engine({ id: true }, { metadata: true, allowPartial: true, onMatch })
    for (let split = 0; split <= b.length; split++) {
      engine.reset()
      onMatch.mockClear()
      engine.processChunk(b.subarray(0, split))
      engine.processChunk(b.subarray(split))
      const result = engine.getResult()
      expect(result.data).toEqual({})
      expect(result.metadata.pendingToken).toStrictEqual(pendingToken)
      expect(result.metadata.records[0].pendingToken).toStrictEqual(pendingToken)
      expect(engine.getStats().pendingToken).toStrictEqual(pendingToken)
      expect(engine.getResult()).toEqual(result)
      expect(onMatch).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ pendingToken }))
    }
  })

  it('keeps document diagnostics for a dropped array item off the preceding record', async () => {
    const opts = { metadata: true, allowPartial: true } as const
    const r = await query('[{"id":1},7', '{ id }', opts)
    expect(r.data).toEqual([{ id: 1 }])
    expect(r.metadata.pendingToken).toMatchObject({
      kind: 'number',
      expected: 'value',
      state: 'unconfirmed',
    })
    expect(r.metadata.records).toHaveLength(1)
    expect(r.metadata.records[0]).not.toHaveProperty('pendingToken')
    const onStats = vi.fn(),
      onMatch = vi.fn()
    await query('[{"id":1},7', '{ id }', {
      ...opts,
      collectResults: false,
      sink: { onStats, onMatch },
    })
    expect(onMatch).toHaveBeenCalledTimes(1)
    expect(onStats).toHaveBeenCalledWith(
      expect.objectContaining({ matchedCount: 1, pendingToken: r.metadata.pendingToken })
    )
  })

  it('distinguishes an unfinished key from an unselected value and clears state on reset', () => {
    const engine = new Engine({ id: true }, { metadata: true, allowPartial: true })
    expect(engine.execute(bytes('{"id":7,"ü')).metadata.pendingToken.expected).toBe('key')
    engine.reset()
    const unselected = engine.execute(bytes('{"id":7,"hidden":["secret'))
    expect(unselected.metadata.pendingToken.expected).toBe('value')
    expect(JSON.stringify(unselected)).not.toContain('secret')
    engine.reset()
    const terminated = engine.execute(bytes('{"id":7 '))
    expect(terminated.data).toEqual({ id: 7 })
    expect(terminated.metadata).not.toHaveProperty('pendingToken')
    expect(engine.getStats()).not.toHaveProperty('pendingToken')
  })

  it('does not consume a prefix during a tokenizer inspection', () => {
    const tokenizer = new Tokenizer()
    const values: unknown[] = []
    tokenizer.processChunk(bytes('7'), (t) => values.push(t.value))
    expect(tokenizer.getPendingToken()?.state).toBe('unconfirmed')
    tokenizer.processChunk(bytes('12 '), (t) => values.push(t.value))
    expect(values).toEqual([712])
    expect(tokenizer.getPendingToken()).toBeUndefined()
  })

  it('keeps strict and metadata-disabled behavior unchanged', async () => {
    await expect(query('{"id":7', '{ id }', { metadata: true })).rejects.toThrow(TokenizationError)
    expect(await query('{"id":7', '{ id }', { allowPartial: true })).toEqual({})
    const root = await query('7', '{ id }', { metadata: true, allowPartial: true })
    expect(root.data).toBe(7)
    expect(root.metadata).not.toHaveProperty('pendingToken')
  })
})

describe('record metadata', () => {
  it('maps each record to original UTF-8 bytes at every split, including raw output', () => {
    const delivered: RecordMetadata[] = []
    const engine = new Engine(
      { id: true },
      {
        metadata: true,
        allowPartial: true,
        emitMode: 'raw',
        sink: {
          onRawMatch(raw, meta) {
            expect(text(raw)).toBe(records[delivered.length])
            delivered.push(meta!)
          },
        },
      }
    )
    for (let i = 0; i <= input.length; i++) {
      engine.reset()
      delivered.length = 0
      engine.processChunk(input.subarray(0, i))
      engine.processChunk(input.subarray(i))
      const result = engine.getResult()
      expect(engine.getResult()).toEqual(result)
      expect(result).toEqual({
        data: projected,
        metadata: { documentComplete: false, records: delivered },
      })
      expect(delivered.map((m) => m.status)).toEqual(['complete', 'recovered', 'partial'])
      for (const [index, m] of delivered.entries()) {
        expect(m.index).toBe(index)
        expect(text(input.slice(m.source.byteStart, m.source.byteEnd))).toBe(records[index])
      }
      expect(delivered[1].issues).toEqual([{ code: 'MISSING_COLON', position: input.indexOf(50) }])
      expect(delivered[2].issues).toEqual([{ code: 'UNEXPECTED_EOF', position: input.length }])
    }
    expect(engine.getStats().matchedCount).toBe((input.length + 1) * 3)
  })

  it('delivers metadata in order without collecting results and drains after async writes', async () => {
    const events: unknown[] = []
    let stats: StrimeStats | undefined
    const result = await query(input, '{ id }', {
      metadata: true,
      allowPartial: true,
      collectResults: false,
      sink: {
        async onMatch(row, meta) {
          await Promise.resolve()
          events.push([row.id, meta?.status])
        },
        onStats(s) {
          stats = s
        },
        async onDrain() {
          events.push('drain')
        },
      },
    })
    expect(result).toBeUndefined()
    expect(events).toEqual([['ü😃', 'complete'], [2, 'recovered'], [3, 'partial'], 'drain'])
    expect(stats).toMatchObject({
      quality,
      documentComplete: false,
      matchedCount: 3,
      processedBytes: input.length,
    })
  })

  it('does not invent a record for an unfinished array element', async () => {
    const r = await query('[{"id":1},{"id":2,', '{ id }', { allowPartial: true, metadata: true })
    expect(r.data).toEqual([{ id: 1 }])
    expect(r.metadata.documentComplete).toBe(false)
    expect(r.metadata.records.map((m) => m.status)).toEqual(['complete'])
  })

  it('locates the original event even when the projection changes its shape', async () => {
    const damaged = '{"actor":"Çağrı","action": !!! "deny","extra":1}'
    const source = bytes('[{"actor":"ü"},\n' + damaged + ']')
    const result = await query(source, '{ user: actor, action }', {
      metadata: true,
      allowPartial: true,
    })
    const record = result.metadata.records[1]
    expect(result.data).toEqual([{ user: 'ü' }, { user: 'Çağrı', action: 'deny' }])
    expect(record.status).toBe('recovered')
    expect(text(source.subarray(record.source.byteStart, record.source.byteEnd))).toBe(damaged)
    expect(record.issues?.map((issue) => issue.position)).toEqual(
      [0, 1, 2].map((i) => source.indexOf(33) + i)
    )
  })

  it('reports a truncated document even when all emitted items are complete', async () => {
    const onStats = vi.fn()
    await query('[{"id":1},', '{ id }', {
      metadata: true,
      allowPartial: true,
      collectResults: false,
      sink: { onStats },
    })
    expect(onStats).toHaveBeenCalledWith(
      expect.objectContaining({
        documentComplete: false,
        quality: { complete: 1, recovered: 0, partial: 0 },
      })
    )
  })

  it('includes partial root objects and enforces their budget', async () => {
    const s = '  {"id":42,"unused":"ü'
    const onRawMatch = vi.fn()
    const options = {
      metadata: true,
      allowPartial: true,
      emitMode: 'raw',
      sink: { onRawMatch },
    } as const
    await expect(
      query(s, '{ id }', { ...options, budget: { maxMatches: 0 } })
    ).rejects.toMatchObject({ code: 'BUDGET_EXHAUSTED_MATCHES' })
    expect(onRawMatch).not.toHaveBeenCalled()
    const r = await query(s, '{ id }', options)
    expect(r.data).toEqual({ id: 42 })
    expect(onRawMatch).toHaveBeenCalledWith(bytes(s.slice(2)), r.metadata.records[0])
    expect(r.metadata.records[0]).toMatchObject({
      status: 'partial',
      source: { byteStart: 2, byteEnd: bytes(s).length },
    })
  })

  it('bounds detail for damaged ignored fields and keeps the following record clean', async () => {
    const s = '[{"id":7,"x":' + '!'.repeat(1000) + '1},{"id":8}]'
    const r = await query(s, '{ id }', { metadata: true, allowPartial: true })
    const [a, b] = r.metadata.records
    expect(a.status).toBe('recovered')
    expect(a.issues).toHaveLength(16)
    expect(a.issues?.[0]).toEqual({ code: 'IGNORED_SEPARATOR', position: s.indexOf('!') })
    expect(a.omittedIssues).toBe(984)
    expect(b.status).toBe('complete')
    expect(b.issues).toBeUndefined()
    expect(r.metadata.documentComplete).toBe(true)
  })

  it('keeps strict validation and old callback arity when disabled', async () => {
    const onMatch = vi.fn()
    await expect(query(fixture, '{ id }', { metadata: true })).rejects.toThrow(TokenizationError)
    expect(await query(fixture, '{ id }', { allowPartial: true, onMatch })).toEqual(projected)
    expect(onMatch.mock.calls).toEqual([[projected[0]]])
  })

  it('keeps scalar offsets and fresh lists on repeated reads', async () => {
    const db = build('  [ -12 ,true,null,"ö",[] ] ', { metadata: true })
    const a = await db.read('{ id }')
    const b = await db.read('{ id }')
    expect(a).toEqual(b)
    expect(a.metadata.records).not.toBe(b.metadata.records)
    expect(a.metadata.records.map((m) => m.source)).toEqual(
      [
        [4, 7],
        [9, 13],
        [14, 18],
        [19, 23],
        [24, 26],
      ].map(([byteStart, byteEnd]) => ({ byteStart, byteEnd }))
    )
  })

  it('passes record status through subscriptions', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(input)
        c.close()
      },
    })
    const seen: string[] = []
    await new Promise<void>((resolve, reject) => {
      subscribe(stream, '{ id }', {
        metadata: true,
        allowPartial: true,
        onMatch(_, meta) {
          seen.push(meta!.status)
        },
        onComplete: resolve,
        onError: reject,
      })
    })
    expect(seen).toEqual(['complete', 'recovered', 'partial'])
  })
})
