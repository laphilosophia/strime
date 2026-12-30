# Strime Internals

Strime achieves its performance characteristics not through algorithmic novelty but through disciplined engineering choices that align with how modern JavaScript runtimes optimize execution. The techniques described here are individually well-known; the contribution is in their consistent application to a JSON projection engine.

## Allocation Discipline

The callback tokenizer reuses a token object. Copy it before retaining it. Iterator mode yields independent tokens. Both use the same incremental scanner. The initial 64 KiB scratch buffer grows geometrically for keys and selected values. Unselected scalars still undergo syntax and UTF-8 validation.

## String decoding

The short-string cache holds up to 512 unescaped ASCII strings shorter than 32 bytes. The length and boundary bytes select a candidate. The tokenizer verifies every byte before reusing it. The UTF-8 decoder preserves a leading U+FEFF inside a string. Only escaped strings go through JSON string unescaping.

For ignored strings and long selected strings, the scanner advances over runs of ordinary ASCII. It stops at quotes, backslashes, control bytes, non-ASCII bytes, chunk boundaries and budget checkpoints. Selected runs can be copied into the token buffer in bulk.

## Integer fast path

The scanner validates the complete JSON number grammar. Positive integers up to 15 digits use decimal accumulation. Other selected numbers use `Number` on the complete token, preserving negative zero and matching JavaScript rounding.

## Binary Line Splitting

The NDJSON adapter processes streams of newline-delimited JSON objects. A naive implementation would decode the byte stream to a string, split on newlines, re-encode each line to bytes, and pass to the parser. Strime operates entirely on `Uint8Array` chunks:

A line contained in one chunk can use a view. Split lines use a growing byte buffer. If an oversized line is skipped, the adapter discards its remaining bytes through LF or EOF.

No strings are created for the line content itself—decoding happens only for matched field values during projection. The engine is recycled between lines via `reset()` without reallocating buffers.

## Forward-Only State Machine

The engine maintains a stack-based finite state machine that tracks the current position in the JSON structure. This state machine moves strictly forward—each byte advances the position, and no operation requires revisiting earlier bytes.

Time is linear in input size for a fixed selection. See [Performance](performance.md) for the memory used by the stack, tokens, results and raw capture.

## What Is Not Optimized

Strime does not use SIMD intrinsics or wide-register tricks (SWAR). Experiments with `Uint32Array` reads for parallel byte scanning showed modest gains in micro-benchmarks but net regressions in real-world JSON due to the overhead of alignment checks and bitmask operations. V8's native loop vectorization on `Uint8Array` iteration—where the access pattern is simple and predictable—proved more effective than manual SIMD emulation.

Indexed reads currently use the same traversal as streaming reads.

---

References:

- V8 engine optimization patterns for TypedArray operations
- NDJSON specification and streaming processing patterns
