import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { gunzipSync, brotliDecompressSync } from 'node:zlib'
import { checkRecordContract } from '../benchmarks/reference.mjs'

const temp = resolve(tmpdir())
const dir = mkdtempSync(join(temp, 'strime-package-'))
function npm(cwd, ...args) {
  return execFileSync(
    process.execPath,
    [
      process.env.npm_execpath,
      ...args,
      '--ignore-scripts',
      '--offline',
      '--cache',
      join(dir, 'cache'),
    ],
    { cwd, encoding: 'utf8' }
  )
}

try {
  const [pack] = JSON.parse(npm(process.cwd(), 'pack', '--pack-destination', dir, '--json'))
  npm(dir, 'install', '--prefix', dir, '--no-audit', '--no-fund', join(dir, pack.filename))
  const dist = join(dir, 'node_modules', '@laphilosophia', 'strime', 'dist')
  const api = await import(pathToFileURL(join(dist, 'index.js')).href)
  checkRecordContract(api)
  const { ndjsonParallel, ndjsonStream, query, createCompressionSink } = api
  const records = Array.from({ length: 100 }, (_, id) => ({ id, name: 'Müller', extra: [id] }))
  const source = () =>
    new ReadableStream({
      start(c) {
        for (const record of records) c.enqueue(Buffer.from(JSON.stringify(record) + '\n'))
        c.close()
      },
    })
  async function collect(iterator) {
    const rows = []
    for await (const row of iterator) rows.push(row)
    return rows
  }
  const schema = '{ id, name }'
  const serial = await collect(ndjsonStream(source(), schema))
  assert.deepEqual(
    serial,
    records.map(({ id, name }) => ({ id, name }))
  )
  for (const workers of [1, 4]) {
    const rows = await collect(ndjsonParallel(source(), schema, { parallel: true, workers }))
    assert.deepEqual(rows, serial)
  }
  for (const [algorithm, decode] of [
    ['gzip', gunzipSync],
    ['brotli', brotliDecompressSync],
  ]) {
    const chunks = []
    const output = new WritableStream({
      write(chunk) {
        chunks.push(chunk)
      },
    })
    const sink = createCompressionSink({ output, algorithm })
    const input = records.slice(0, 3)
    await query(input, schema, { sink, emitMode: 'raw' })
    assert.equal(
      decode(Buffer.concat(chunks)).toString(),
      input.map((row) => JSON.stringify(row)).join('')
    )
  }
  const cli = spawnSync(process.execPath, [join(dist, 'cli', 'index.js'), '{ amount }'], {
    input: '{"amount":12e}',
    encoding: 'utf8',
  })
  assert.equal(cli.status, 1)
  assert.equal(cli.stdout, '')
  assert.match(cli.stderr, /number/i)
  const payload = 'x'.repeat(50 * 1024 * 1024 - 1) + 'Z'
  const large = Buffer.from(JSON.stringify({ id: 1, payload }))
  assert.deepEqual(await query(large, '{ id }'), { id: 1 })
  assert.ok((await query(large, '{ payload }')).payload === payload, '50 MiB payload changed')
  console.log(
    'Installed package passed record, NDJSON, compression, CLI and 50 MiB content checks.'
  )
} finally {
  if (dirname(resolve(dir)) === temp) rmSync(dir, { recursive: true, force: true })
}
