# Strime Capabilities

Strime is a projection engine with deliberately narrow scope. It selects and extracts fields from JSON documents without transforming, aggregating, or restructuring them. This document defines the operational boundaries—what Strime does, what it guarantees, and where its responsibility ends.

## Streaming Mode

Streaming mode is the default execution path and the one optimized for high-volume, forward-only data sources such as network streams, file handles, and NDJSON pipelines.

In streaming mode, the engine reads input bytes exactly once in sequence. It maintains a stack for depth tracking and a selection context for matching requested fields against the current path. The tokenizer validates skipped structures and scalar syntax without constructing skipped subtrees. Matches are completed root records or elements of a root array.

The guarantees in streaming mode are:

- **O(N) time complexity** where N is the byte count of the source.
- **O(D) structural state** plus token storage, retained output and optional raw record buffers.
- **Deterministic emit order** matching the byte order of the source document.
- **No backtracking**—the engine cannot revisit previously seen bytes.

## Indexed Mode

The indexed option currently uses the same complete scan as streaming mode for correctness on repeated queries.

## Directive Constraints

Directives are terminal operators applied to matched values immediately before emission. They are constrained by design:

```ts
// src/core/directives.ts
DirectiveRegistry.register('substring', (val, args) => {
  if (typeof val !== 'string') return val
  const start = Math.max(0, args.start || 0)
  const len = Math.min(args.len ?? val.length, 10000)  // Capped at 10k chars
  return val.substring(start, start + len)
})

DirectiveRegistry.register('formatNumber', (val, args) => {
  if (typeof val !== 'number') return val
  const dec = Math.min(Math.max(0, args.dec ?? 2), 20)  // Capped at 20 decimals
  return Number(val.toFixed(dec))
})
```

These caps ensure that no directive can allocate unbounded memory or consume unbounded CPU time.

## Emission Modes

- **Object mode** delivers a completed projection to `onMatch`.
- **Raw mode** delivers a copy of the complete record to `onRawMatch`. This includes all unselected fields. Do not use it for redaction.

## Budget Enforcement

Strime supports resource budgets for DoS protection in multi-tenant or untrusted-input scenarios:

Match counts include only completed records. Byte, duration and match limits persist across engine resets.

Budgets can limit match count, byte throughput, or execution duration—whichever is reached first triggers a controlled abort.

---

The boundaries described here are not incidental limitations—they are load-bearing constraints that enable the performance guarantees documented in [Performance Contract](performance.md). Features that would require crossing these boundaries belong to a different class of tools.
