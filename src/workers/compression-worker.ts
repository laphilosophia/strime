import { parentPort } from 'node:worker_threads'
import { constants, createBrotliCompress, gzipSync } from 'node:zlib'

interface CompressionMessage {
  data: Uint8Array
  algorithm: 'gzip' | 'brotli'
  level: number
  finish: boolean
}

// A sink uses a single Brotli encoder. Concatenating independent Brotli
// streams would cause decoders to stop at the first record.
let brotli: ReturnType<typeof createBrotliCompress> | undefined
const parts: Buffer[] = []
function fail(error: unknown) {
  parentPort?.postMessage({ error: error instanceof Error ? error.message : String(error) })
}
function send(bytes: Uint8Array) {
  // zlib can return views into non-transferable buffer pools.
  const compressed = new Uint8Array(bytes)
  parentPort?.postMessage({ compressed }, [compressed.buffer])
}
function sendParts() {
  send(Buffer.concat(parts))
  parts.length = 0
}

parentPort?.on('message', ({ data, algorithm, level, finish }: CompressionMessage) => {
  try {
    if (algorithm === 'gzip') {
      send(gzipSync(data, { level }))
      return
    }
    if (!brotli) {
      brotli = createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: level } })
      brotli.on('data', (chunk: Buffer) => {
        parts.push(chunk)
      })
      brotli.once('error', fail)
    }
    if (finish) {
      brotli.once('end', sendParts)
      brotli.end()
    } else {
      brotli.write(data, (error) => {
        if (!error) sendParts()
      })
    }
  } catch (error) {
    fail(error)
  }
})
