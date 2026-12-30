// Source-only worker loader. Packaged workers run compiled JavaScript directly.
import { workerData } from 'node:worker_threads'
import { tsImport } from 'tsx/esm/api'
await tsImport(workerData, import.meta.url)
