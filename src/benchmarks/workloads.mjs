import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const KiB = 1024
const MiB = 1024 * KiB
const rows = 30000
const simple = '{ id }'

function arrayBuffer(count, makeRow) {
  return Buffer.from(`[${Array.from({ length: count }, (_, i) => makeRow(i)).join(',')}]`)
}

// Only the extra inspection pass installs counters. Include ASCII cache hits
// in decodeString calls, and distinguish object keys from string values.
function instrument(engine, counts) {
  const tokenizer = engine.tokenizer
  const decode = tokenizer.decodeString.bind(tokenizer)
  const number = tokenizer.parseNumber.bind(tokenizer)
  tokenizer.decodeString = () => {
    const parent = engine.stack.at(-1)
    if (parent && !parent.array && (parent.state === 'first' || parent.state === 'next'))
      counts.keys++
    else counts.strings++
    return decode()
  }
  tokenizer.parseNumber = () => {
    counts.numbers++
    return number()
  }
}

function forceConversion(engine) {
  assert.equal(typeof engine.tokenizer.options.materialize, 'function')
  engine.tokenizer.options.materialize = () => true
  return engine
}

function projection(api, input, schema, expected, records, { chunk, eager, native, inspect }) {
  const map = new api.StrimeParser(schema).parse()
  function execute(counts) {
    const engine = new api.Engine(map)
    if (eager) forceConversion(engine)
    if (counts) instrument(engine, counts)
    return chunk ? engine.executeChunked(input, chunk) : engine.execute(input)
  }
  const verify = (result) => assert.deepStrictEqual(result, expected)
  return {
    input,
    records,
    run: native ?? (() => execute()),
    verify,
    inspect: inspect
      ? () => {
          const counts = { keys: 0, strings: 0, numbers: 0 }
          verify(execute(counts))
          if (Array.isArray(inspect)) {
            const [keys, strings, numbers] = inspect
            assert.deepStrictEqual(counts, {
              keys: keys * records,
              strings: strings * records,
              numbers: numbers * records,
            })
          }
          return counts
        }
      : undefined,
  }
}

function project(api, input, schema, select, options = {}) {
  const expected = JSON.parse(input.toString('utf8')).map(select)
  return projection(api, input, schema, expected, expected.length, {
    ...options,
    native: options.native ? () => JSON.parse(input.toString('utf8')).map(select) : undefined,
  })
}

function numeric(api, mode, variant, inspect = false) {
  const status = [
    'ok',
    'Müller',
    `${'a'.repeat(29)}ü`,
    `${'a'.repeat(30)}ü`,
    'a\\nb',
    '\\uD83D\\uDE00',
  ]
  const ids = ['9007199254740991', '9007199254740992', '1234567890123456780', '-0']
  const input = arrayBuffer(
    rows,
    (i) =>
      '{"id":' +
      ids[i % ids.length] +
      ',"amount":-12.34,"qty":' +
      i +
      ',"rate":1.234e-2,"status":"' +
      status[i % status.length] +
      '"}'
  )
  const [schema, select] = {
    status: ['{ status }', ({ status }) => ({ status })],
    mixed: ['{ id, amount, status }', ({ id, amount, status }) => ({ id, amount, status })],
    full: [
      '{ id, amount, qty, rate, status }',
      ({ id, amount, qty, rate, status }) => ({ id, amount, qty, rate, status }),
    ],
  }[mode]
  return project(api, input, schema, select, {
    eager: variant === 'eager',
    native: variant === 'native',
    inspect: inspect && [5, 1, variant === 'eager' ? 4 : { status: 0, mixed: 2, full: 4 }[mode]],
    chunk: inspect ? 64 * KiB : undefined,
  })
}

function nestedText(api, mode, variant) {
  const labels = ['ü', '\n', '"', '😃']
  const input = arrayBuffer(12000, (i) => {
    const length = i < 3 ? 65535 + i : 2048
    return JSON.stringify({
      id: i,
      status: i % 2 ? 'ok' : 'retry',
      info: {
        tag: 'x'.repeat(29 + (i % 2)) + 'ü',
        memo: 'm'.repeat(length - 4) + 'ü' + labels[i % labels.length],
        count: i + 0.25,
      },
    })
  })
  const [schema, select] = {
    low: ['{ id }', ({ id }) => ({ id })],
    medium: [
      '{ id, status, info { tag } }',
      ({ id, status, info }) => ({ id, status, info: { tag: info.tag } }),
    ],
    full: ['{ id, status, info { tag, memo, count } }', (row) => row],
  }[mode]
  const perRow = { low: [3, 0, 1], medium: [6, 2, 1], full: [6, 3, 2] }
  return project(api, input, schema, select, {
    chunk: 64 * KiB,
    eager: variant === 'eager',
    inspect: perRow[variant === 'eager' ? 'full' : mode],
  })
}

function selectionCases() {
  const cases = {}
  for (const variant of ['lazy', 'eager']) {
    for (const [level, mode] of [
      ['low', 'status'],
      ['medium', 'mixed'],
      ['full', 'full'],
    ]) {
      cases[`numeric-${level}-${variant}`] = (api) => numeric(api, mode, variant, true)
      cases[`text-${level}-${variant}`] = (api) => nestedText(api, level, variant)
    }
  }
  return cases
}

function skipped(api, chunk) {
  const input = arrayBuffer(4096, (i) =>
    JSON.stringify({ extra: [{ memo: `ó\\"[}]${'a'.repeat(4096)}`, counter: i }], id: i })
  )
  return project(api, input, simple, ({ id }) => ({ id }), { chunk })
}

// Same projection and chunk size, different token density in the ignored subtree.
function skippedPayload(api, dense) {
  const payload = dense
    ? '[' + '{"u":12,"v":"xx"},'.repeat(150000) + '0]'
    : '"' + 'x'.repeat(4 * MiB) + '"'
  const input = Buffer.from(`{"extra":{"x":${payload}},"id":7}`)
  const map = new api.StrimeParser(simple).parse()
  return {
    input,
    records: 1,
    run: () => new api.Engine(map).executeChunked(input, 64 * KiB),
    verify: (result) => assert.deepStrictEqual(result, { id: 7 }),
  }
}

function metadataDelivery(api, metadata, damaged) {
  const input = arrayBuffer(
    rows,
    (i) => `{"id"${damaged && i % 10 === 0 ? ' ' : ':'}${i},"unused":"${'x'.repeat(180)}"}`
  )
  const map = new api.StrimeParser(simple).parse()
  const expected = damaged ? rows / 10 : 0
  return {
    input,
    records: rows,
    run() {
      let count = 0
      let recovered = 0
      const engine = new api.Engine(map, {
        metadata,
        allowPartial: damaged,
        collectResults: false,
        onMatch(row, meta) {
          if (meta?.status === 'recovered') recovered++
          if (meta && meta.index !== row.id) throw new Error('Incorrect record index')
          count++
        },
      })
      const result = engine.executeChunked(input)
      return { count, recovered, result, stats: engine.getStats() }
    },
    verify({ count, recovered, result, stats }) {
      assert.equal(result, undefined)
      assert.equal(count, metadata ? rows : rows - expected)
      assert.equal(recovered, metadata ? expected : 0)
      assert.equal(stats.matchedCount, rows)
      if (metadata)
        assert.deepStrictEqual(stats.quality, {
          complete: rows - expected,
          recovered: expected,
          partial: 0,
        })
    },
  }
}

function delivery(api, raw) {
  const makeRow = (i) => JSON.stringify({ id: i, unused: 'x'.repeat(180), status: 'paid' })
  const input = arrayBuffer(rows, makeRow)
  const map = new api.StrimeParser(simple).parse()
  const expected = Array.from({ length: rows }, (_, i) =>
    raw ? new Uint8Array(Buffer.from(makeRow(i))) : { id: i }
  )
  return {
    input,
    records: rows,
    run() {
      const matches = []
      const receive = (value) => {
        matches.push(value)
      }
      const engine = new api.Engine(map, {
        collectResults: false,
        emitMode: raw ? 'raw' : 'object',
        sink: { onMatch: receive, onRawMatch: receive },
      })
      engine.executeChunked(input)
      return matches
    },
    verify: (result) => assert.deepStrictEqual(result, expected),
  }
}

function strings(api, select) {
  const payload = `${'a'.repeat(50 * MiB - 1)}Z`
  const input = Buffer.from(
    JSON.stringify({ metadata: { description: payload }, payload, id: 123 })
  )
  return {
    input,
    records: 1,
    run: () => api.query(input, select ? '{ payload }' : simple),
    verify(result) {
      if (select) {
        assert.deepStrictEqual(Object.keys(result), ['payload'])
        assert.ok(result.payload === payload, '50 MiB string changed')
      } else assert.deepStrictEqual(result, { id: 123 })
    },
  }
}

function gigabyte(api) {
  // One complete JSON array. Fill directly to avoid the V8 string size limit.
  const row = Buffer.from(`{"extra":{"memo":"${'x'.repeat(4064)}"},"id":7},`)
  const input = Buffer.allocUnsafe(1_000_000_000)
  const records = Math.floor((input.length - 1) / row.length)
  const end = 1 + records * row.length
  input[0] = 91
  input.fill(row, 1, end)
  input[end - 1] = 93
  input.fill(32, end)
  const map = new api.StrimeParser(simple).parse()
  return {
    input,
    records,
    run() {
      let count = 0
      const engine = new api.Engine(map, {
        collectResults: false,
        onMatch(record) {
          if (record.id !== 7 || Object.keys(record).length !== 1)
            throw new Error('Incorrect large document projection')
          count++
        },
      })
      engine.executeChunked(input)
      return count
    },
    verify: (count) => assert.equal(count, records),
  }
}

function ndjson(api, count, workers) {
  const lines = Array.from(
    { length: 1000 },
    (_, id) =>
      `${JSON.stringify({
        id,
        timestamp: 1700000000000 + id,
        data: 'X'.repeat(100),
        meta: { index: id, type: 'telemetry' },
      })}\n`
  )
  const input = Buffer.from(lines.join(''))
  const copies = count / lines.length
  return {
    input,
    copies,
    records: count,
    async run() {
      let remaining = copies
      let pos = 0
      const stream = new ReadableStream({
        pull(controller) {
          if (pos === input.length) {
            if (--remaining === 0) return controller.close()
            pos = 0
          }
          const end = Math.min(input.length, pos + 64 * KiB)
          controller.enqueue(input.subarray(pos, end))
          pos = end
        },
      })
      const schema = '{ id, meta { type } }'
      const iter =
        workers === null
          ? api.ndjsonStream(stream, schema)
          : api.ndjsonParallel(stream, schema, { parallel: workers > 0, workers })
      let i = 0
      for await (const record of iter) {
        if (
          record.id !== i % 1000 ||
          record.meta.type !== 'telemetry' ||
          Object.keys(record).length !== 2 ||
          Object.keys(record.meta).length !== 1
        )
          throw new Error(`Wrong row at ${i}`)
        i++
      }
      return i
    },
    verify: (result) => assert.equal(result, count),
  }
}

function local(api, native) {
  const input = readFileSync('data/large-file.json')
  return project(
    api,
    input,
    '{ id, actor { login }, repo { name } }',
    ({ id, actor, repo }) => ({ id, actor: { login: actor.login }, repo: { name: repo.name } }),
    { native }
  )
}

// The jsongen fixture is larger than a single V8 string. In this file the
// two arrays below store one complete JSON object per line. Parse those
// records independently outside the timer to verify the whole projection.
function dataset(api, key, fields, variant) {
  const input = readFileSync('data/data_1gb.json')
  const start = input.indexOf(`\n  "${key}": [`)
  assert.ok(start >= 0, `Missing array ${key}`)
  let pos = input.indexOf(10, start + 1) + 1
  const end = input.indexOf('\n  ]', pos)
  assert.ok(pos > 0 && end > pos, 'Unexpected array layout')
  const expected = []
  while (pos < end) {
    const lf = input.indexOf(10, pos)
    assert.ok(lf > pos && lf <= end)
    const row = JSON.parse(input.toString('utf8', pos, lf).trimEnd().replace(/,$/, ''))
    const selected = {}
    for (const field of fields) {
      assert.ok(Object.hasOwn(row, field), `Missing field ${field}`)
      selected[field] = row[field]
    }
    expected.push(selected)
    pos = lf + 1
  }
  return projection(
    api,
    input,
    `{ ${key} { ${fields.join(', ')} } }`,
    { [key]: expected },
    expected.length,
    { chunk: 64 * KiB, eager: variant === 'eager', inspect: !!variant }
  )
}

function nesting(api) {
  const input = Buffer.from(`{"skip":${'{"a":'.repeat(1000)}0${'}'.repeat(1000)},"id":7}`)
  const map = new api.StrimeParser(simple).parse()
  const repetitions = 200
  return {
    input,
    records: 1,
    repetitions,
    run() {
      const results = []
      for (let i = 0; i < repetitions; i++) results.push(new api.Engine(map).execute(input))
      return results
    },
    verify: (results) => assert.deepStrictEqual(results, Array(repetitions).fill({ id: 7 })),
  }
}

function textCases() {
  // Equal source widths isolate the short-string threshold. The collision
  // pair shares its length and boundary bytes but differs near the end.
  const cases = {
    'ascii-5': () => 'actor',
    'ascii-5-collision': (i) => (i % 2 ? 'actor' : 'amber'),
    'ascii-5-unique': (i) => String(i).padStart(5, '0'),
    'ascii-8-unique': (i) => String(i).padStart(8, '0'),
    'ascii-9-unique': (i) => String(i).padStart(9, '0'),
    'ascii-16-unique': (i) => String(i).padStart(16, '0'),
    'ascii-17-unique': (i) => String(i).padStart(17, '0'),
    'ascii-31': () => 'a'.repeat(31),
    'ascii-32': () => 'a'.repeat(32),
    'ascii-collision': (i) => 'a'.repeat(29) + (i % 2 ? 'x' : 'y') + 'a',
    'ascii-unique': (i) => String(i).padStart(31, '0'),
    'utf8-31': () => 'a'.repeat(27) + '😀',
    'utf8-32': () => 'a'.repeat(28) + '😀',
    'escape-31': () => 'a'.repeat(25) + '\\u00fc',
    'escape-32': () => 'a'.repeat(26) + '\\u00fc',
  }
  return Object.fromEntries(
    Object.entries(cases).map(([name, body]) => [
      name,
      (api) =>
        project(
          api,
          arrayBuffer(rows, (i) => '{"name":"' + body(i) + '"}'),
          '{ name }',
          ({ name }) => ({ name }),
          { chunk: 64 * KiB }
        ),
    ])
  )
}

export const suites = {
  text: textCases(),
  selection: selectionCases(),
  'selection-dataset': {
    'transactions-lazy': (api) =>
      dataset(api, 'transactions', ['id', 'currency', 'total', 'status'], 'lazy'),
    'transactions-eager': (api) =>
      dataset(api, 'transactions', ['id', 'currency', 'total', 'status'], 'eager'),
  },
  core: {
    ...Object.fromEntries(
      ['status', 'mixed', 'full'].flatMap((mode) =>
        ['lazy', 'eager', 'native'].map((variant) => [
          `${mode}-${variant}`,
          (api) => numeric(api, mode, variant),
        ])
      )
    ),
    'utf8-escaped': (api) =>
      project(
        api,
        arrayBuffer(4096, (i) => JSON.stringify({ name: 'aü字😀\\\"'.repeat(128) + i })),
        '{ name }',
        ({ name }) => ({ name }),
        { chunk: 4096 }
      ),
    'skip-buffer': (api) => skipped(api, 0),
    'skip-4k': (api) => skipped(api, 4 * KiB),
    'skip-64k': (api) => skipped(api, 64 * KiB),
    'skip-dense': (api) => skippedPayload(api, true),
    'skip-ascii': (api) => skippedPayload(api, false),
    'sink-object': (api) => delivery(api, false),
    'sink-raw': (api) => delivery(api, true),
    'metadata-off': (api) => metadataDelivery(api, false, false),
    'metadata-on': (api) => metadataDelivery(api, true, false),
    'recovery-off': (api) => metadataDelivery(api, false, true),
    'recovery-on': (api) => metadataDelivery(api, true, true),
    'depth-1000': nesting,
  },
  stream: {
    'ndjson-stream': (api) => ndjson(api, 20000, null),
    'ndjson-serial': (api) => ndjson(api, 20000, 0),
    'ndjson-2w': (api) => ndjson(api, 20000, 2),
    'ndjson-4w': (api) => ndjson(api, 20000, 4),
  },
  stress: {
    'string-skip': (api) => strings(api, false),
    'string-select': (api) => strings(api, true),
    'ndjson-million': (api) => ndjson(api, 1_000_000, null),
    'json-gb': gigabyte,
  },
  local: {
    'events-strime': (api) => local(api, false),
    'events-native': (api) => local(api, true),
  },
  dataset: {
    'dataset-transactions': (api) =>
      dataset(api, 'transactions', ['id', 'currency', 'total', 'status']),
    'dataset-logs': (api) => dataset(api, 'logs', ['level', 'service']),
  },
}

export function prepare(module, name) {
  const factory = Object.values(suites).find((group) => Object.hasOwn(group, name))[name]
  const scenario = factory(module)
  const { input, copies = 1 } = scenario
  const digest = createHash('sha256')
  for (let i = 0; i < copies; i++) digest.update(input)
  return {
    ...scenario,
    bytes: input.byteLength * copies,
    sha256: digest.digest('hex'),
  }
}

export function checkCore({ Engine, StrimeParser }, includeEager = false) {
  const map = new StrimeParser('{ id, name }').parse()
  const input = Buffer.from(
    `{"skip":["\\"}ü",{"x":1}],"\\u0069d":-0,"name":"${'a'.repeat(65535)}ü\\u00fc"}`
  )
  const { id, name } = JSON.parse(input.toString())
  const invalid = [
    ['{"id":1,"skip":12e}', 18],
    ['{"id":1', 7],
    ['{"skip":[1,]}', 11],
    [Buffer.concat([Buffer.from('{"skip":"'), Buffer.from([255]), Buffer.from('"}')]), 9],
  ]
  for (const eager of includeEager ? [false, true] : [false]) {
    const create = () => (eager ? forceConversion(new Engine(map)) : new Engine(map))
    for (const chunk of [1, 31, 32, 4096, 65536])
      assert.deepStrictEqual(create().executeChunked(input, chunk), { id, name })
    for (const [bad, position] of invalid) {
      const bytes = Buffer.from(bad)
      for (const chunk of [1, bytes.length])
        assert.throws(() => create().executeChunked(bytes, chunk), {
          code: 'TOKENIZATION_ERROR',
          position,
        })
    }
  }
}
