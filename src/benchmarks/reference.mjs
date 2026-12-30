import assert from 'node:assert/strict'

// Compute boundaries from the original encoded rows, independently of Strime.
function fixture(rows, closed = true) {
  const chunks = [Buffer.from(' \n[\t')]
  let offset = chunks[0].length
  const sources = rows.map((row, i) => {
    if (i) {
      const separator = Buffer.from(i % 2 ? ' ,\r\n  ' : ',')
      chunks.push(separator)
      offset += separator.length
    }
    const raw = Buffer.from(row)
    chunks.push(raw)
    const byteStart = offset
    offset += raw.length
    return { byteStart, byteEnd: offset }
  })
  if (closed) chunks.push(Buffer.from(' ]\n'))
  return { input: Buffer.concat(chunks), sources }
}

function verify(api, sample, schema, data, metadata, allowPartial) {
  const { input, sources } = sample
  const map = new api.StrimeParser(schema).parse()
  const raw = sources.map(
    ({ byteStart, byteEnd }) => new Uint8Array(input.subarray(byteStart, byteEnd))
  )
  const quality = { complete: 0, recovered: 0, partial: 0 }
  for (const record of metadata.records) quality[record.status]++
  for (const enabled of [false, true]) {
    // Without metadata, snapshots are returned but only intact records reach sinks.
    const delivered = (_, i) => enabled || metadata.records[i].status === 'complete'
    const expectedObjects = data.filter(delivered)
    const expectedBytes = raw.filter(delivered)
    const expectedDetails = enabled ? metadata.records : expectedObjects.map(() => undefined)
    for (const emitMode of ['object', 'raw']) {
      for (const collectResults of [true, false]) {
        for (const size of [1, 31, 4096, 65536, input.length]) {
          const objects = [],
            bytes = [],
            details = []
          const engine = new api.Engine(map, {
            allowPartial,
            metadata: enabled,
            collectResults,
            emitMode,
            sink: {
              onMatch(value, meta) {
                objects.push(value)
                details.push(meta)
              },
              onRawMatch(value, meta) {
                bytes.push(value)
                details.push(meta)
              },
            },
          })
          const result = engine.executeChunked(input, size)
          const label = JSON.stringify({ schema, emitMode, collectResults, size, enabled })
          const expected = enabled ? { data, metadata } : data
          assert.deepStrictEqual(result, collectResults ? expected : undefined, label)
          assert.deepStrictEqual(objects, emitMode === 'object' ? expectedObjects : [], label)
          assert.deepStrictEqual(bytes, emitMode === 'raw' ? expectedBytes : [], label)
          assert.deepStrictEqual(details, expectedDetails, label)
          const stats = engine.getStats()
          assert.deepStrictEqual(stats.quality, enabled ? quality : undefined, label)
          assert.equal(
            stats.matchedCount,
            enabled ? data.length : data.length - quality.partial,
            label
          )
          assert.equal(stats.processedBytes, input.length, label)
          assert.equal(
            stats.documentComplete,
            enabled ? metadata.documentComplete : undefined,
            label
          )
        }
      }
    }
  }
}

export function checkRecordContract(api) {
  const rows = Array.from({ length: 64 }, (_, i) => {
    const id = ['-0', '9007199254740993', '1.234e-7', String(i)][i % 4]
    const rest = JSON.stringify({
      actor: { name: ['Çağrı', '😃', 'a"\\}][', 'x\nü'][i % 4], active: i % 2 === 0 },
      log: [null, { id: i, text: i === 32 ? 'x'.repeat(65536) + 'ü' : String(i) }],
      seq: i,
    })
    return `{"\\u0069d":${id},${rest.slice(1)}`
  })
  const sample = fixture(rows)
  const decoded = JSON.parse(sample.input.toString('utf8'))
  const metadata = {
    documentComplete: true,
    records: sample.sources.map((source, index) => ({ index, source, status: 'complete' })),
  }
  for (const [schema, select] of [
    ['{ seq }', ({ seq }) => ({ seq })],
    [
      '{ id, user: actor { name }, seq }',
      ({ id, actor, seq }) => ({ id, user: { name: actor.name }, seq }),
    ],
    ['{ id, actor { name, active }, log { id, text }, seq }', (row) => row],
  ])
    verify(api, sample, schema, decoded.map(select), metadata, false)

  // Recovery expectations are explicit. Malformed input has no JSON.parse oracle.
  const damaged = fixture(['{"id":1,"note":"ü"}', '{"id" 2}', '{"id":3}'], false)
  const records = damaged.sources.map((source, index) => ({
    index,
    source,
    status: ['complete', 'recovered', 'partial'][index],
  }))
  records[1].issues = [{ code: 'MISSING_COLON', position: records[1].source.byteStart + 6 }]
  records[2].issues = [{ code: 'UNEXPECTED_EOF', position: damaged.input.length }]
  verify(
    api,
    damaged,
    '{ id }',
    [{ id: 1 }, { id: 2 }, { id: 3 }],
    { documentComplete: false, records },
    true
  )
}
