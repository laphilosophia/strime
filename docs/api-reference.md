# Strime API Reference

This document provides the complete public API surface of Strime. All signatures are verified against the source code.

## Runtime

### `query<T>(source, schema, options?): Promise<T>`

One-shot query execution. By default the promise resolves to the projection. With `metadata: true` it resolves to `ProjectionResult<T>`. With `collectResults: false` it resolves to `undefined` in either mode.

```ts
import { query } from '@laphilosophia/strime'

const result = await query(data, '{ id, name }')
```

**Parameters:**

- `source`: `string | Uint8Array | object | ReadableStream<Uint8Array>`
- `schema`: `string` — Strime query
- `options`: `StrimeOptions` (optional)

### `build(source, options?): StrimeInstance`

Creates a reusable instance for multiple queries against the same source.

```ts
import { build } from '@laphilosophia/strime'

const instance = build(buffer, { mode: 'indexed' })
const result = await instance.read('{ id }')
```

**Parameters:**

- `source`: `string | Uint8Array | object | ReadableStream<Uint8Array>`
- `options`: `StrimeOptions` (optional)

The instance's `read<T>(schema)` follows the same result rules as `query<T>()`.

### `subscribe(stream, schema, options): StrimeSubscription`

Push-mode subscription for real-time processing.

```ts
import { subscribe } from '@laphilosophia/strime'

const sub = subscribe(stream, '{ id }', {
  onMatch: (data) => console.log(data),
  onComplete: () => console.log('done'),
  onError: (err) => console.error(err),
})

sub.unsubscribe() // Cancel
```

**Parameters:**

- `stream`: `ReadableStream<Uint8Array>`
- `schema`: `string`
- `options`: `SubscriptionOptions`

## Options

### `StrimeOptions`

```ts
interface StrimeOptions {
  metadata?: boolean
  allowPartial?: boolean
  collectResults?: boolean
  fanOutLimits?: { maxDepth?: number; maxArraySize?: number; maxObjectKeys?: number }
  mode?: 'streaming' | 'indexed'
  debug?: boolean
  signal?: AbortSignal
  budget?: {
    maxMatches?: number
    maxBytes?: number
    maxDurationMs?: number
  }
  onMatch?: (data: any, metadata?: RecordMetadata) => void
  sink?: OutputSink
  emitMode?: 'object' | 'raw'
}
```

Reads require a complete JSON document by default. NDJSON always requires a complete document per nonempty line.

With `allowPartial: true`, premature EOF inside a container returns the available root projection. A partial root object or a closed array item awaiting its delimiter consumes one match from the budget, even with metadata disabled. By default these snapshots do not trigger callbacks or increment `matchedCount`. An unfinished root array item consumes no match.

Experimental structural recovery also accepts `!` around object values and a missing colon before a non-string value. A string after a key could be the next key, so that case fails. Invalid literals, malformed numbers such as `12e}`, bad escapes and invalid UTF-8 still fail during scanning.

Structurally recovered records count against the budget and appear in the collected result. By default only intact records reach callbacks. Enable metadata to receive the recovery status with each record.

An object or scalar root counts as one match at EOF. Each root array element counts once when its delimiter arrives. Earlier completed elements can reach the sink before a later error. `maxMatches` counts these records. In raw mode only `onRawMatch` receives the original record bytes, including unselected fields.

`collectResults: false` returns `undefined` and avoids retaining the root array. Subscriptions use this behavior. The runtime waits for asynchronous writes in order. `mode: 'indexed'` currently performs a complete scan on every read.

### Numeric precision

Projected JSON numbers follow JavaScript `number` semantics, as in `JSON.parse`.
Distinct identifiers can round to the same value. Decimal scale and exponent
spelling are lost, and extreme exponents can yield infinity or signed zero.
Record status `complete` describes parsing and recovery, not numeric precision.

```ts
const source = '{"id":9007199254740993,"amount":1.2300}'
await query(source, '{ id, amount }')
// { id: 9007199254740992, amount: 1.23 }
await query(source, '{ id @coerce(type: "string"), amount @coerce(type: "string") }')
// { id: "9007199254740992", amount: "1.23" }
```

Directives run after conversion. For exact identifiers or decimal amounts,
send JSON strings such as `{"id":"9007199254740993","amount":"1.2300"}`.
The consumer can then parse integer strings with `BigInt` or apply its own
decimal and rounding rules.

For unquoted numbers, `emitMode: 'raw'` with `sink.onRawMatch` preserves the
whole input record, including unselected fields. Use a precision-aware reader
on those bytes. The collected projection still uses `number`. Pass the original
JSON text, bytes or stream. Object inputs are serialized with `JSON.stringify`
and cannot recover the original numeric spelling.

### Record metadata and telemetry

```ts
const result = await query<Array<{ id: number }>>(
  '[{"id":1},{"id" 2},{"id":3}',
  '{ id }',
  { metadata: true, allowPartial: true }
)
// result.data contains all three projected objects
// result.metadata.documentComplete is false
// result.metadata.records.map(r => r.status) yields ['complete', 'recovered', 'partial']
```

Metadata alone keeps strict parsing. With both options on, **callbacks also receive
recovered and partial data**. Check the status before writing to downstream systems.
Raw callbacks receive the original bytes, which may be invalid JSON.

- `complete` indicates that the parser accepted the record without recovery.
- `recovered` indicates structural recovery anywhere in the record, including ignored fields.
- `partial` indicates an EOF snapshot of a root object or a closed array item awaiting its delimiter. An unfinished item inside a root array is omitted. EOF takes precedence over structural recovery.

The records array has one entry per root array item or one for a standalone value.
`index` starts at zero. `source.byteStart` is inclusive and `source.byteEnd` exclusive.
Offsets refer to the input document's UTF-8 bytes, including any leading bytes before
the record. For JS objects the source is the encoded JSON serialization. String
indices cannot be used as byte offsets. The first 16 issues per record include
`code` and `position`. `omittedIssues` counts additional issues. `MISSING_COLON`
points to the following value, `IGNORED_SEPARATOR` to each ignored byte and
`UNEXPECTED_EOF` to the document length.

```ts
await query(stream, '{ id }', {
  metadata: true, allowPartial: true, collectResults: false,
  sink: {
    onMatch(row, meta) {
      if (meta?.status === 'complete') return store(row)
      return review(row, meta)
    },
    onStats(stats) {
      console.log(stats.quality, stats.documentComplete)
    }
  }
})
```

With metadata enabled, each delivered snapshot also increments `matchedCount`.
`stats.quality` holds the three status counts, which sum to `matchedCount`.
`documentComplete` reports root closure, even when recovery was needed. A truncated
array can have only complete records. Engine reset restarts offsets and indices,
while counters and budgets span documents. Collection retains one metadata entry
per record. Streaming with collection disabled retains no history of delivered
records in the tracker. NDJSON adapters use their own line/error APIs.

#### An unfinished token at EOF

With both `allowPartial` and `metadata` enabled, an open container can end while
the tokenizer is still reading a key or value. Inspect `metadata.pendingToken`
or `stats.pendingToken` after EOF. A partial root object also carries it on the
record passed to the callback. An unfinished array item has no record of its own.
Its diagnostic stays on the document and never attaches to the preceding item.

```ts
const result = await query('{"id":7', '{ id }', { allowPartial: true, metadata: true })
// result.data is {}
// result.metadata.pendingToken is
// { kind: 'number', state: 'unconfirmed', byteStart: 6, byteEnd: 7, expected: 'value' }
```

`unconfirmed` means the current digits could form a valid number but more digits
could follow. A space after the 7 confirms the value. In contrast, `7e`, `tru`
and an unclosed string are `incomplete`. A valid standalone number can end at EOF.
The diagnostic contains the UTF-8 range and the grammatical expectation
(`key` or `value`). It omits the token contents, including those of ignored fields.
If only a closing bracket or brace is missing, there may be no pending token.
Low-level `Tokenizer.getPendingToken()` provides the lexical fields without
consuming input. The engine supplies `expected` from the enclosing container.
Telemetry receives a separate copy of the pending token range. In recovery
mode an unfinished token can conflict with its expected role. For example,
`{"id":7,tru` reports a literal where a key was expected and preserves `id`.

### `SubscriptionOptions`

```ts
interface SubscriptionOptions {
  metadata?: boolean
  allowPartial?: boolean
  onMatch: (data: any, metadata?: RecordMetadata) => void
  onComplete?: () => void
  onError?: (err: Error) => void
  debug?: boolean
  signal?: AbortSignal
  budget?: { maxMatches?: number; maxBytes?: number; maxDurationMs?: number }
}
```

## Adapters

### `ndjsonStream(stream, schema, options?): AsyncGenerator`

NDJSON adapter with fault tolerance.

```ts
import { ndjsonStream } from '@laphilosophia/strime'

for await (const row of ndjsonStream(stream, '{ id }', { skipErrors: true })) {
  // Process row
}
```

### `NDJSONOptions`

```ts
interface NDJSONOptions {
  debug?: boolean
  skipErrors?: boolean
  onError?: (info: NDJSONErrorInfo) => void
  maxLineLength?: number // Default: 10MB
  signal?: AbortSignal
  budget?: { maxMatches?: number; maxBytes?: number; maxDurationMs?: number }
}

interface NDJSONErrorInfo {
  error: StrimeError
  lineNumber: number
  lineContent: string
}
```

### `ndjsonParallel(stream, schema, options?): AsyncGenerator`

Set `parallel: true` to enable workers. Serial and parallel reads return one result per nonempty line, including array roots. Raw mode returns the full line without LF. The default ordering is `preserve`.

```ts
import { ndjsonParallel } from '@laphilosophia/strime'

for await (const row of ndjsonParallel(stream, '{ id }', { parallel: true, workers: 4 })) {
  // Process row
}
```

## Core Engine

Low-level APIs for custom adapters.

### `Engine`

```ts
import { Engine } from '@laphilosophia/strime'
import { StrimeParser } from '@laphilosophia/strime'

const schema = new StrimeParser('{ id, name }').parse()
const engine = new Engine(schema, options)

// Standard execution
const result = engine.execute(buffer)

// Run each example on a fresh or reset engine.
engine.reset()
const chunked = engine.executeChunked(buffer) // 64KB default

// Streaming (manual chunk processing)
engine.reset()
engine.processChunk(chunk1)
engine.processChunk(chunk2)
const streamed = engine.getResult()

// Recycle for next document
engine.reset()
```

**Methods:**

- `execute(buffer)`: Single-buffer execution
- `executeChunked(buffer, chunkSize?)`: Chunked execution for large buffers (default: 64KB)
- `processChunk(chunk)`: Process a single chunk (streaming mode)
- `getResult()`: Signal EOF, validate and retrieve the result
- `getStats()`: Retrieve performance telemetry
- `reset()`: Clear document state for reuse. Budgets and statistics remain cumulative

After EOF, repeated `getResult()` calls return the same projection without
publishing or charging it again. Call `reset()` before supplying more input.
If processing a chunk or finalizing a document throws, subsequent reads and
chunks rethrow that failure until reset. Earlier deliveries remain in effect.

### `Tokenizer`

```ts
import { Tokenizer } from '@laphilosophia/strime'

const tokenizer = new Tokenizer()

// Callback mode (reused token)
tokenizer.processChunk(chunk, (token) => {
  console.log(token.type, token.value)
})

tokenizer.finish(console.log) // Flush a trailing number and validate token completion

// Iterator mode
tokenizer.reset()
for (const token of tokenizer.tokenize(chunk)) {
  console.log(token.type, token.value)
}
```

### `StrimeParser`

```ts
import { StrimeParser } from '@laphilosophia/strime'

const parser = new StrimeParser('{ id, name }')
const selectionMap = parser.parse()
```

## Sinks

### `createCompressionSink(options): OutputSink`

Output sink with optional compression.

```ts
import { createCompressionSink } from '@laphilosophia/strime'

const sink = createCompressionSink({
  output: stream,
  algorithm: 'gzip',
})
```

Use the sink with `emitMode: 'raw'`. Gzip supports independent members. Brotli uses a single encoder for all records. Call `onDrain` when driving the sink manually to finish the stream and release workers. The runtime handles this automatically.

## Error Classes

All errors extend `StrimeError`:

```ts
import {
  StrimeError,
  TokenizationError,
  ParseError,
  StructuralMismatchError,
  AbortError,
  BudgetExhaustedError,
} from '@laphilosophia/strime'
```

See [Error Handling](error-handling.md) for details.

## Types

### `Token`

```ts
interface Token {
  type: TokenType
  value?: unknown
  start: number // Byte offset
  end: number
}
```

### `TokenType`

```ts
enum TokenType {
  LEFT_BRACE,
  RIGHT_BRACE,
  LEFT_BRACKET,
  RIGHT_BRACKET,
  COLON,
  COMMA,
  STRING,
  NUMBER,
  TRUE,
  FALSE,
  NULL,
  EOF,
}
```
