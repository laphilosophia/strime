import { Worker } from 'node:worker_threads'
import { TokenizationError } from '../core/errors'

export interface WorkerPoolOptions {
  size: number
  scriptPath: 'compression-worker' | 'ndjson-worker'
}

interface Task {
  data: unknown
  resolve: (value: any) => void
  reject: (error: Error) => void
}

export class WorkerPool {
  private workers: Worker[] = []
  private available: Worker[] = []
  private running = new Map<Worker, Task>()
  private queued: Task[] = []
  private failure?: Error
  private closing?: Promise<void>

  constructor({ size, scriptPath }: WorkerPoolOptions) {
    if (!Number.isSafeInteger(size) || size < 1)
      throw new RangeError('workers must be a positive integer')
    const source = import.meta.url.endsWith('.ts')
    try {
      for (let i = 0; i < size; i++) {
        const worker = source
          ? new Worker(new URL('./bootstrap.mjs', import.meta.url), {
              workerData: './' + scriptPath + '.ts',
            })
          : new Worker(new URL('./workers/' + scriptPath + '.js', import.meta.url))
        this.workers.push(worker)
        this.available.push(worker)
        worker.on('message', (response) => {
          const task = this.running.get(worker)
          if (!task) return
          this.running.delete(worker)
          if (response.error !== undefined) {
            const error =
              response.code === 'TOKENIZATION_ERROR'
                ? new TokenizationError(response.error, response.position)
                : new Error(response.error)
            if (error instanceof TokenizationError) error.line = response.lineNumber
            task.reject(error)
          } else task.resolve(response)
          this.available.push(worker)
          this.dispatch()
        })
        worker.on(
          'error',
          (error) => void this.terminate(error instanceof Error ? error : new Error(String(error)))
        )
        worker.on('exit', (code) => {
          if (!this.failure) void this.terminate(new Error('Unexpected worker exit: ' + code))
        })
      }
    } catch (error) {
      void this.terminate()
      throw error
    }
  }

  execute<T = unknown>(data: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.failure) {
        reject(this.failure)
        return
      }
      this.queued.push({ data, resolve, reject })
      this.dispatch()
    })
  }

  private dispatch() {
    while (this.available.length && this.queued.length) {
      const worker = this.available.pop()!
      const task = this.queued.shift()!
      this.running.set(worker, task)
      try {
        worker.postMessage(task.data)
      } catch (error) {
        this.running.delete(worker)
        this.available.push(worker)
        task.reject(error as Error)
      }
    }
  }

  terminate(error = new Error('Worker pool terminated')): Promise<void> {
    if (this.closing) return this.closing
    this.failure = error
    for (const task of this.queued) task.reject(error)
    for (const task of this.running.values()) task.reject(error)
    this.queued = []
    this.running.clear()
    this.available = []
    this.closing = Promise.all(this.workers.map((worker) => worker.terminate())).then(() => {})
    return this.closing
  }

  get queueSize() {
    return this.queued.length
  }
  get activeWorkers() {
    return this.running.size
  }
}
