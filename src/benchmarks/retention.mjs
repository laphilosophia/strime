import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Count allocations separately from timings. Instrumenting grow changes the hot path.
const { Engine } = await import(pathToFileURL(resolve(process.argv[2] ?? 'dist/index.js')).href)
const chunk = 65536
const large = 'x'.repeat(1024 ** 2 + 1)
const small = Buffer.from('{"id":1}')

function run(ignored, gap) {
  const engine = new Engine({ id: true })
  const tokenizer = engine.tokenizer
  const grow = tokenizer.grow.bind(tokenizer)
  let growths = 0
  let growthBytes = 0
  tokenizer.grow = () => {
    grow()
    growths++
    growthBytes += tokenizer.buffer.byteLength
  }
  const row = Buffer.from(JSON.stringify({ id: large, extra: Array(ignored).fill(1) }))
  for (let i = 0; i < 12; i++) {
    engine.reset()
    assert.deepEqual(engine.executeChunked(row, chunk), { id: large })
    for (let j = 0; j < gap; j++) {
      engine.reset()
      assert.deepEqual(engine.execute(small), { id: 1 })
    }
  }
  return { ignored, gap, growths, growthBytes, retainedBytes: tokenizer.buffer.byteLength }
}

console.table([run(0, 0), run(512, 0), run(2048, 64), run(0, 205), run(0, 1000)])
