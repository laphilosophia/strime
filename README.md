# Strime

A streaming JSON projection engine. Selects and extracts fields from JSON without building a full object tree.

[![NPM Download](https://img.shields.io/badge/npm-strime-red.svg)](https://www.npmjs.com/package/@laphilosophia/strime)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache2.0-blue.svg)](LICENSE)
[Tests](src/__tests__)

---

## Why Strime

Strime validates JSON as it reads the input and only materializes selected values. The parser tracks nesting depth and the largest decoded token. A normal query also retains its projected result. Use `subscribe` or `collectResults: false` with a sink to process a root array one record at a time.

## Performance

Both streaming and indexed reads currently scan the complete input. Run `npm run bench` for projection and streaming benchmarks or `npm run bench:full` to include large inputs. See the [benchmark results](docs/benchmarks/2026-12-30.md) and [measurement method](docs/performance.md).

---

## Install

```bash
npm install @laphilosophia/strime
```

---

## Use

### Query

```typescript
import { query } from '@laphilosophia/strime'

const result = await query(data, '{ id, user { name, email } }')
```

### Stream NDJSON

```typescript
import { ndjsonStream } from '@laphilosophia/strime'

for await (const row of ndjsonStream(stream, '{ id, name }')) {
  console.log(row)
}
```

### Fault-Tolerant

```typescript
for await (const row of ndjsonStream(stream, '{ id, name }', {
  skipErrors: true,
  onError: (info) => console.error(`Line ${info.lineNumber}: ${info.error.message}`),
})) {
  console.log(row)
}
```

### Real-Time Subscribe

```typescript
import { subscribe } from '@laphilosophia/strime'

subscribe(telemetryStream, '{ lat, lon }', {
  onMatch: (data) => console.log(data),
  onComplete: () => console.log('Done'),
})
```

### CLI

```bash
strime data.json "{ name, meta { type } }"
cat massive.json | strime "{ actor { login } }"
tail -f telemetry.log | strime --ndjson "{ lat, lon }"
```

---

## Features

**Core**

- Reusable callback tokens
- String interning for repeated keys
- Integer fast-path parsing
- Binary line splitting for NDJSON

**API**

- Streaming and pull modes
- Parallel NDJSON processing (`ndjsonParallel`)
- Raw byte emission of complete records, including unselected fields
- Compression sink (gzip/brotli)
- Budget enforcement for DoS protection

**Error Handling**

- Typed errors with position tracking
- Fault-tolerant NDJSON streaming
- Controlled termination via AbortSignal

---

## Advanced

### Chunked Execution (Large Files)

To process a buffer in fixed-size chunks:

```typescript
import { Engine, StrimeParser } from '@laphilosophia/strime'
import { readFileSync } from 'fs'

const buffer = readFileSync('large-file.json')
const schema = new StrimeParser('{ id, name }').parse()
const engine = new Engine(schema)

const result = engine.executeChunked(buffer) // 64KB chunks (default)
engine.reset()
const second = engine.executeChunked(buffer, 32768) // Custom 32KB chunks
```

### Low-Level Tokenizer

```typescript
import { Tokenizer } from '@laphilosophia/strime'

const tokenizer = new Tokenizer()
const buffer = new TextEncoder().encode('{"key": "value"}')

// Callback mode
tokenizer.processChunk(buffer, (token) => {
  console.log(token.type, token.value)
})

// Iterator mode
tokenizer.reset()
for (const token of tokenizer.tokenize(buffer)) {
  console.log(token.type, token.value)
}
```

### Telemetry

```typescript
await query(stream, '{ id, name }', {
  sink: {
    onStats: (stats) => {
      console.log(`Throughput: ${stats.throughputMbps.toFixed(2)} Mbps`)
      console.log(`Skip ratio: ${(stats.skipRatio * 100).toFixed(1)}%`)
    },
  },
})
```

### Raw Emission

```typescript
await query(stream, '{ items { id } }', {
  emitMode: 'raw',
  sink: {
    onRawMatch: (bytes) => outputStream.write(bytes),
  },
})
```

---

## Documentation

- [Quick Start](docs/quick-start.md) — Getting started
- [Deployment Matrix](docs/howto-deployment-matrix.md) — Decision guide for API entry points
- [Real World Use Cases](docs/howto-use-cases.md) — Practical projection scenarios
- [Query Language](docs/query-language.md) — Syntax reference
- [API Reference](docs/api-reference.md) — Complete API
- [CLI Guide](docs/cli-guide.md) — Command-line usage
- [Performance](docs/performance.md) — Benchmarks and guarantees
- [Internals](docs/internals.md) — How it works

---

## Licensing

Strime is released under the **Apache 2.0**.

---

## Contact

Erdem Arslan
<me@erdem.work>
