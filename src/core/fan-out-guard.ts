/**
 * Fan-out Guardrails
 *
 * Prevents pathological JSON structures from causing:
 * - Memory exhaustion (deep nesting)
 * - CPU exhaustion (wide arrays)
 * - Allocation bursts (combinatorial explosion)
 */

export interface FanOutLimits {
  maxDepth?: number // Default: 100
  maxArraySize?: number // Default: 100,000
  maxObjectKeys?: number // Default: 10,000
  earlyExit?: boolean // Default: true
}

/**
 * Typed error for fan-out limit violations
 * Enables structured error handling in production
 */
export class FanOutLimitError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly limit: number,
    public readonly actual: number
  ) {
    super(message)
    this.name = 'FanOutLimitError'
  }
}

export class FanOutGuard {
  private limits: Required<FanOutLimits>
  private counts: number[] = []

  constructor(limits?: FanOutLimits) {
    this.limits = {
      maxDepth: limits?.maxDepth ?? 100,
      maxArraySize: limits?.maxArraySize ?? 100_000,
      maxObjectKeys: limits?.maxObjectKeys ?? 10_000,
      earlyExit: limits?.earlyExit ?? true,
    }
  }

  reset() {
    this.counts = []
  }

  enterStructure(_isArray: boolean) {
    const depth = this.counts.length + 1
    if (depth > this.limits.maxDepth)
      throw new FanOutLimitError(
        'Fan-out limit exceeded: depth ' + depth + ' > ' + this.limits.maxDepth,
        'ERR_Strime_FANOUT_DEPTH',
        this.limits.maxDepth,
        depth
      )
    this.counts.push(0)
  }

  exitStructure() {
    this.counts.pop()
  }

  recordArrayElement() {
    this.record('array size', 'ERR_Strime_FANOUT_ARRAY_SIZE', this.limits.maxArraySize)
  }

  recordObjectKey() {
    this.record('object keys', 'ERR_Strime_FANOUT_OBJECT_KEYS', this.limits.maxObjectKeys)
  }

  private record(label: string, code: string, limit: number) {
    const count = ++this.counts[this.counts.length - 1]
    if (count > limit && this.limits.earlyExit)
      throw new FanOutLimitError(
        'Fan-out limit exceeded: ' + label + ' ' + count + ' > ' + limit,
        code,
        limit,
        count
      )
  }
}
