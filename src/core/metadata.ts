import type { PendingInput, RecordIssue, RecordMetadata, RecordStatus } from './sink'

const issueLimit = 16

/** Keeps one active record. Only collecting queries retain the completed records. */
export class RecordTracker {
  readonly quality = { complete: 0, recovered: 0, partial: 0 }
  records?: RecordMetadata[]
  pendingToken?: PendingInput
  start = 0
  end = 0
  private index = 0
  private issues?: RecordIssue[]
  private omitted = 0

  constructor(private collect: boolean) {
    this.reset()
  }

  reset() {
    this.records = this.collect ? [] : undefined
    this.pendingToken = undefined
    this.index = 0
    this.issues = undefined
    this.omitted = 0
  }

  note(code: RecordIssue['code'], position: number) {
    const issues = (this.issues ??= [])
    if (issues.length < issueLimit) issues.push({ code, position })
    else this.omitted++
  }

  finish(status: RecordStatus): RecordMetadata {
    const record: RecordMetadata = {
      index: this.index++,
      source: { byteStart: this.start, byteEnd: this.end },
      status,
    }
    if (this.issues) record.issues = this.issues
    if (this.omitted) record.omittedIssues = this.omitted
    if (status === 'partial' && this.pendingToken) record.pendingToken = { ...this.pendingToken }
    this.issues = undefined
    this.omitted = 0
    this.quality[status]++
    this.records?.push(record)
    return record
  }
}
