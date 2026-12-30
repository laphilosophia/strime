import { parentPort } from 'node:worker_threads'
import { StrimeParser } from '../core/parser'
import { Engine } from '../core/engine'
import { StrimeError } from '../core/errors'

interface WorkerMessage {
  id: number
  line: Uint8Array
  query: string
  lineNumber: number
  emitMode: 'object' | 'raw'
}

let schema: string | undefined
let engine: Engine | undefined
parentPort?.on('message', ({ id, line, query, emitMode, lineNumber }: WorkerMessage) => {
  try {
    if (!engine || schema !== query) {
      engine = new Engine(new StrimeParser(query).parse())
      schema = query
    }
    engine.reset()
    const result = engine.execute(line)
    parentPort!.postMessage({ id, result: emitMode === 'raw' ? line : result })
  } catch (error) {
    parentPort!.postMessage({
      id,
      error: error instanceof Error ? error.message : String(error),
      lineNumber,
      code: error instanceof StrimeError ? error.code : undefined,
      position: error instanceof StrimeError ? error.position : undefined,
    })
  }
})
