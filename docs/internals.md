# Strime Internals

Strime achieves its performance characteristics not through algorithmic novelty but through disciplined engineering choices that align with how modern JavaScript runtimes optimize execution. The techniques described here are individually well-known; the contribution is in their consistent application to a JSON projection engine.

## Allocation Discipline

The callback tokenizer reuses a token object. Copy it before retaining it. Iterator mode yields independent tokens. Both use the same incremental scanner. The initial 64 KiB scratch buffer grows geometrically for keys and selected values. Unselected scalars still undergo syntax and UTF-8 validation.

After growth, the scanner tracks completed tokens. If 1,024 consecutive observations use at most half the capacity, it shrinks to the smallest power of two covering the observed peak, with a 64 KiB floor. Structural tokens count as zero bytes. The engine pauses this window inside unselected containers while still validating their contents. A larger use restarts the window. The callback fast path starts tracking on the next chunk if it entered the current chunk at 64 KiB. A single large chunk can therefore leave the buffer at peak capacity.

`reset()` clears the reusable token's value. It preserves the window across completed documents so recurring large records can reuse the allocation. Resetting during an unfinished token discards the enlarged buffer.

## Skipping unselected containers

Selection controls which values are materialized. The tokenizer carries string,
escape, UTF-8 and numeric state across chunks. The engine keeps container state
even for an ignored subtree. Once a container has no selection, its descendant
keys require no decoding or lookup. The engine still receives each token to check
delimiters, count keys and elements, enforce depth and record recovery issues.

The original deferred scanner switched to counting brackets on the next chunk.
Transferring string and escape state fixed valid split inputs in the comparison,
but counting brackets still missed malformed values and fan-out violations.
The [selection tests](../src/__tests__/skip-validation.test.ts) exercise these
cases with the subtree selected and omitted. A future shortcut must preserve
the same errors, byte positions, limits, recovery details and raw output.

## String decoding

The short-string cache holds up to 512 unescaped ASCII strings shorter than 32 bytes. The length and boundary bytes select a candidate. The tokenizer verifies every byte before reusing it. The UTF-8 decoder preserves a leading U+FEFF inside a string. Only escaped strings go through JSON string unescaping.

On a miss, the tokenizer builds ASCII strings up to 16 bytes one character at a time, falling back to UTF-8 decoding at the first non-ASCII byte. For 17–31 bytes it decodes the entire string directly. Valid UTF-8 containing any non-ASCII character produces fewer UTF-16 code units than input bytes, so the cache only stores decoded strings when the lengths match. This avoids constructing long temporary prefixes. See the [text benchmarks](benchmarks/r16.md).

For ignored strings and long selected strings, the scanner advances over runs of ordinary ASCII. It stops at quotes, backslashes, control bytes, non-ASCII bytes, chunk boundaries and budget checkpoints. Selected runs can be copied into the token buffer in bulk.

## Integer fast path

The scanner validates the complete JSON number grammar. Positive integers up to 15 digits use decimal accumulation. Other selected numbers use `Number` on the complete token, preserving negative zero and matching JavaScript rounding.

## Binary Line Splitting

The NDJSON adapter processes streams of newline-delimited JSON objects. A naive implementation would decode the byte stream to a string, split on newlines, re-encode each line to bytes, and pass to the parser. Strime operates entirely on `Uint8Array` chunks:

A line contained in one chunk can use a view. Split lines use a growing byte buffer. If an oversized line is skipped, the adapter discards its remaining bytes through LF or EOF.

The engine processes line bytes directly, decoding keys and selected values as needed. It reuses the tokenizer across lines via `reset()`.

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
