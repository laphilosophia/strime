/**
 * Compression Sink - Streaming compression with worker pool
 *
 * Features:
 * - Non-blocking compression via worker pool
 * - Backpressure handling
 * - Stats tracking (compression ratio, throughput)
 * - Both Node.js and Web Streams support
 */

import { Writable } from 'node:stream'
import { OutputSink } from '../core/sink'
import { WorkerPool } from '../workers/worker-pool'

export interface CompressionSinkOptions {
  /**
   * Compression algorithm
   */
  algorithm: 'gzip' | 'brotli'

  /**
   * Compression level
   * - gzip: 1-9 (default: 6)
   * - brotli: 0-11 (default: 4)
   */
  level?: number

  /**
   * Number of gzip workers (default: 2). Brotli uses one continuous encoder.
   */
  workers?: number

  /**
   * Output stream (Node.js or Web Stream)
   */
  output: Writable | WritableStream<Uint8Array>

  /**
   * Stats callback
   */
  onStats?: (stats: CompressionStats) => void
}

export interface CompressionStats {
  bytesIn: number
  bytesOut: number
  compressionRatio: number
  throughputMbps: number
  chunksProcessed: number
}

export function createCompressionSink(options: CompressionSinkOptions): OutputSink {
  const { algorithm, level = algorithm === 'gzip' ? 6 : 4, workers = 2, output, onStats } = options

  if (!Number.isSafeInteger(workers) || workers < 1)
    throw new RangeError('workers must be a positive integer')
  const stream = output instanceof Writable ? Writable.toWeb(output) : output
  const writer = stream.getWriter()
  let pool: WorkerPool | undefined
  let bytesIn = 0
  let bytesOut = 0
  let chunksProcessed = 0
  let tail = Promise.resolve()
  const startTime = performance.now()

  function enqueue(data: Uint8Array, finish = false) {
    pool ??= new WorkerPool({
      size: algorithm === 'brotli' ? 1 : workers,
      scriptPath: 'compression-worker',
    })
    bytesIn += data.length
    const work = pool.execute<{ compressed: Uint8Array }>({ data, algorithm, level, finish })
    // Start independent gzip jobs concurrently and serialize only output.
    tail = Promise.all([tail, work]).then(async ([, { compressed }]) => {
      if (compressed.length) await writer.write(compressed)
      bytesOut += compressed.length
      if (!finish) chunksProcessed++
      onStats?.({
        bytesIn,
        bytesOut,
        compressionRatio: bytesIn / Math.max(1, bytesOut),
        throughputMbps: (bytesIn * 8) / (Math.max(1, performance.now() - startTime) * 1000),
        chunksProcessed,
      })
    })
    return tail
  }

  return {
    onRawMatch: (chunk) => enqueue(chunk),
    async onAbort() {
      try {
        await writer.abort()
      } finally {
        writer.releaseLock()
        await pool?.terminate()
      }
    },
    async onDrain() {
      try {
        await tail
        if (algorithm === 'brotli' || !chunksProcessed) await enqueue(new Uint8Array(), true)
        await writer.close()
      } finally {
        writer.releaseLock()
        await pool?.terminate()
      }
    },
  }
}
