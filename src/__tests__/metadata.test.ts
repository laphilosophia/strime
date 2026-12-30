import { describe, expect, it, vi } from 'vitest'
import { build, Engine, query, subscribe, TokenizationError } from '../index'
import type { RecordMetadata, StrimeStats } from '../index'

const bytes = (s: string) => new TextEncoder().encode(s)
const text = (b: Uint8Array) => new TextDecoder().decode(b)
const fixture = ' [ {"id":"ü😃"}, {"id" 2}, {"id":3}  '
const input = bytes(fixture)
const records = ['{"id":"ü😃"}', '{"id" 2}', '{"id":3}']
const projected = [{ id: 'ü😃' }, { id: 2 }, { id: 3 }]
const quality = { complete: 1, recovered: 1, partial: 1 }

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
