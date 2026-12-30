# Strime Documentation

Strime is a streaming JSON projection engine. It validates JSON incrementally and builds the selected output. Memory also depends on token size, retained results and any raw records being captured.

## Getting Started

- [Quick Start](quick-start.md) — Installation and basic usage
- [Query Language](query-language.md) — Selection syntax, aliasing, directives
- [CLI Guide](cli-guide.md) — Command-line interface

## Architecture

- [Mental Model](mental_model.md) — Core concepts and design philosophy
- [Internals](internals.md) — Implementation techniques
- [Capabilities](capabilities.md) — Execution guarantees and constraints
- [Non-Goals](non-goals.md) — Intentional exclusions

## Reference

- [API Reference](api-reference.md) — Complete API documentation
- [Error Handling](error-handling.md) — Error types and recovery patterns
- [Performance](performance.md) — Running the benchmark suite and interpreting results
- [Benchmark results](benchmarks/2026-12-30.md) — Tokenizer comparison and remaining bottlenecks
