# Strime Performance Contract

## Current bounds

For a fixed selection, both modes scan O(N) bytes. Parser state grows with nesting depth and the largest buffered key or selected token. The tokenizer reuses its scratch buffer and can [shrink it after sustained lower usage](internals.md#allocation-discipline). This does not limit peak token size or guarantee an immediate drop in RSS. Retained results, raw record copies and NDJSON line buffers add to that cost. With `collectResults: false`, root array items can be released after delivery.

## Directive Execution Budget

Directives are constrained to prevent resource exhaustion from pathological inputs:

| Directive       | Constraint                  | Rationale                            |
| --------------- | --------------------------- | ------------------------------------ |
| `@substring`    | 10,000 character cap        | Prevents unbounded string allocation |
| `@formatNumber` | 20 decimal place cap        | Prevents precision explosion         |
| All directives  | O(1) relative to node value | Preserves linear overall traversal   |

## Running the benchmarks

Use the [R0 reference](benchmarks/r0.md) for comparisons after the introduction
of recovery metadata. Its reports include the core and stream suites and the
two local 1 GiB projections.

[December 2026 results and interpretation](benchmarks/2026-12-30.md) include the pre-optimization reference and the optimized build. The benchmark runs separately from unit tests. The npm entry points rebuild the package first.

```sh
npm run bench
npm run bench:parallel
npm run bench:full
npm run bench -- --case metadata-off,metadata-on,recovery-off,recovery-on --warmups 10 --runs 15 --out data/metadata.json
npm run bench -- --suite selection --warmups 5 --runs 11 --out data/selection.json
npm run bench -- --suite selection-dataset --warmups 1 --runs 3 --out data/selection-dataset.json
npm run bench -- --suite local,dataset --warmups 1 --runs 3 --out data/local.json
```

The metadata cases stream 30,000 objects through the engine in 64 KiB chunks with
collection disabled. The recovery pair uses the same projection with a missing colon
in every tenth record and recovery enabled in both runs. Only metadata delivery is
toggled. The enabled case delivers 3,000 additional callbacks. Per-run allocated
bytes include temporary objects. They do not measure retained heap.

| Suite | Workload |
| --- | --- |
| `core` | Numeric and text projections, escaped UTF-8, buffer vs chunk sizes, output modes and deep nesting |
| `text` | Repeated, colliding and unique ASCII, UTF-8 and JSON escapes around the short-string cache threshold |
| `selection` | Three projection widths on numeric and nested text inputs, each with selective and forced conversion |
| `selection-dataset` | The optional 1 GiB transaction projection with both conversion policies |
| `stream` | 20,000 ordered NDJSON rows through the stream adapter, serial fallback and two or four workers |
| `stress` | Two 50 MiB strings, one million NDJSON rows and one 1,000,000,000-byte JSON array |
| `local` | Optional `data/large-file.json` event array projected to ID, actor login and repository name |
| `dataset` | Optional `data/data_1gb.json` jsongen file with one transaction or log object per line inside the corresponding arrays |

The default suites are `core,stream`. The full run adds `stress`, which needs memory for the 1 GB input buffer and process overhead. The two optional files are outside version control. Missing requested fixtures stop the run.

### Scratch retention

After building, run `node src/benchmarks/retention.mjs` or pass an alternative
entry file as the first argument. The probe verifies 12 records with a selected
1 MiB + 1 byte string and an ignored array, using 64 KiB chunks. It processes
`gap` small documents after each record. It counts only allocations by
`Tokenizer.grow`. The byte totals exclude initial and shrink allocations,
decoded strings, retained results and GC. They do not measure peak RSS.

| Ignored elements | Gap | Growths before R1.7 | Growths after | Final capacity after |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 0 | 5 | 5 | 2 MiB |
| 512 | 0 | 60 | 5 | 2 MiB |
| 2,048 | 64 | 60 | 5 | 2 MiB |
| 0 | 205 | 60 | 60 | 64 KiB |
| 0 | 1,000 | 60 | 60 | 64 KiB |

The middle two cases trade higher retained capacity for fewer allocations.
Growth allocated 48,758,784 bytes before and 4,063,232 bytes after.

For the [timed runs](benchmarks/r17.json), the order was R1.6, R1.7, R1.7,
R1.6 with three warmups and nine samples per case. Large string selection
took 12.9% and 2.5% longer in the two pairs. The five other cases stayed
within 3% in both pairs. Profile large strings separately before attributing
the change to a specific code path.

### Comparing builds

For a focused comparison, use different output paths for the two builds. A negative time change means the second run took less time. The runner checks the case name, input SHA-256, record count and repetitions. It warns when runtime, hardware or sample counts differ.

```sh
npm run bench -- --case status-lazy,full-lazy,skip-64k --out data/before.json
# After changing the implementation
npm run bench -- --case status-lazy,full-lazy,skip-64k --baseline data/before.json --out data/after.json
```

Use `node src/benchmarks/run.mjs --entry path/to/dist/index.js` to measure an existing build without rebuilding. The default output is `data/benchmark.json`. The CLI exits with an error on incorrect results. Thresholds are reported separately and do not set the process exit code.

### Method

- Run each case in a fresh Node process, sequentially. Check valid and malformed inputs before timing. Verify all warmups and measured outputs. The default is two warmups and seven samples. Report the median and median absolute deviation (MAD). The depth test averages 200 documents per sample.
- Generate or read input bytes, parse the selection and construct expected results outside the timed interval. The string cases time the public `query` call including schema parsing. The native reference includes UTF-8 decoding, `JSON.parse` and a hand-written projection. For NDJSON, timing includes stream consumption, worker startup and shutdown, and record checks. The 1 GB array also validates each delivered record during timing.
- Use decimal MB/s and projected records/s. JSON documents with a single root record count as one. For the optional dataset, count elements of the selected array. Both queries scan the entire file.
- Request GC before each sample, outside the timer. Peak RSS covers the whole case process including fixtures, verification and workers. Allocation is the change in V8 `total_allocated_bytes` when available. GC time sums observed GC events starting inside the timing window. Both refer to the main isolate and exclude worker heaps. V8 heap allocation excludes external buffer storage and differs from retained memory.
- The eager control overrides the internal materialization predicate on a fresh engine. It retains the same validation and selection rules and converts ignored scalars. This is a benchmark control only. The native and eager references use the same JSON number semantics as Strime.

### Reading the selection reports

[R1.3 measurements](benchmarks/r13.md) compare low, medium and full selection
and include a transaction query on the local 1 GiB input.

Pair cases ending in `-lazy` and `-eager` with the same prefix and input hash.
Both scan the entire document in 64 KiB chunks. The timed difference includes
buffering, decoding, cache effects, and the cost of the selection predicate.
Full selection exposes the cost of checking selection when all values are needed.

After the timed runs and the peak RSS reading, one additional verified pass
counts calls to the tokenizer's string and numeric conversion methods.
`conversions.keys` includes ASCII cache hits. `conversions.strings` counts
string values, and `conversions.numbers` counts numeric values. These counters
measure method calls, not heap allocations. The synthetic cases also assert
the expected counts. The counters depend on the internal engine stack and
tokenizer methods and should be reviewed if either changes.

## Historical benchmark results

These measurements predate strict validation and the fix for silent token truncation. They do not establish current throughput or memory bounds.

| Test                   | Target       | Measured       | Status |
| ---------------------- | ------------ | -------------- | ------ |
| 1M NDJSON rows         | < 4.5s       | ~4.2s          | ✓      |
| 1GB throughput         | > 800 Mbps   | 809-939 Mbps   | ✓      |
| **Chunked skip-heavy** | **> 2 Gbps** | **4,408 Mbps** | **✓**  |
| Deep nesting (1k)      | < 2ms        | < 1ms          | ✓      |
| Skip vs Select ratio   | < 2x         | 0.91x          | ✓      |
| Memory stability       | Flat         | Confirmed      | ✓      |

### Zero-Copy Raw Emission

| Mode        | Throughput | Overhead |
| ----------- | ---------- | -------- |
| Object Mode | 879 Mbps   | baseline |
| Raw Mode    | 939 Mbps   | -6.3%    |

### Pathological String Handling

| Scenario            | Throughput | Ratio    |
| ------------------- | ---------- | -------- |
| Skip 50MB strings   | 1514 Mbps  | baseline |
| Select 50MB strings | 1665 Mbps  | 0.91x    |

The old timing test did not check the selected string for truncation.

### Chunked Execution (v3.2.2+)

Past versions used a separate skip scanner for large buffers.

| Method                      | Throughput | vs Baseline |
| --------------------------- | ---------- | ----------- |
| `execute()` (single buffer) | 668 Mbps   | —           |
| `executeChunked(64KB)`      | 4,365 Mbps | +553%       |
| `executeChunked(32KB)`      | 4,408 Mbps | +560%       |

**Historical mechanism**: Byte-level skip activates at chunk boundaries. When a structure is skipped, subsequent chunks bypass the tokenizer entirely, scanning only for bracket/quote characters in a tight loop.

Current builds use the same validating tokenizer across chunk boundaries.

```ts
const engine = new Engine(schema)
const result = engine.executeChunked(buffer, 64 * 1024) // 64KB chunks
```

## Regression Thresholds

The project defines these release thresholds. Evaluate them on a stable host with the same fixtures. The release workflow checks correctness and does not run timing gates automatically.

| Benchmark                | Threshold | Consequence of Failure |
| ------------------------ | --------- | ---------------------- |
| 1M NDJSON                | < 4.5s    | Release blocked        |
| 1GB stress               | < 11s     | Release blocked        |
| Raw mode overhead        | < 5%      | Release blocked        |
| Large string select/skip | < 2x      | Release blocked        |

## Interpretation Notes

The throughput figures represent sustained rates on the specific hardware used for benchmarking (development workstation, Node.js LTS). Performance on different hardware, under memory pressure, or with different JSON structural characteristics may vary.

---

References:

- Benchmark methodology follows patterns from V8 engine performance testing
- Throughput measurements use `performance.now()` for sub-millisecond precision
