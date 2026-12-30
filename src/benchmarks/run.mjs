import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { availableParallelism, cpus, release, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PerformanceObserver } from 'node:perf_hooks'
import { setImmediate as tick } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { getHeapStatistics } from 'node:v8'
import { checkCore, prepare, suites } from './workloads.mjs'
import { checkRecordContract } from './reference.mjs'

const { values: opts } = parseArgs({
  options: {
    suite: { type: 'string', default: 'core,stream' },
    case: { type: 'string' },
    runs: { type: 'string', default: '7' },
    warmups: { type: 'string', default: '2' },
    entry: { type: 'string', default: 'dist/index.js' },
    baseline: { type: 'string' },
    out: { type: 'string', default: 'data/benchmark.json' },
    child: { type: 'string' },
  },
})
const runs = Number(opts.runs)
const warmups = Number(opts.warmups)
if (!Number.isSafeInteger(runs) || runs < 1 || !Number.isSafeInteger(warmups) || warmups < 1)
  throw new Error('Provide positive integer runs and warmups')
const entry = resolve(opts.entry)
const MiB = 2 ** 20
const median = (values) => {
  const sorted = values.toSorted((a, b) => a - b)
  return (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2
}

async function measure(name) {
  const api = await import(pathToFileURL(entry).href)
  const { bytes, records, sha256, run, verify, inspect, repetitions = 1 } = prepare(api, name)
  for (let i = 0; i < warmups; i++) verify(await run())
  const events = []
  const observer = new PerformanceObserver((list) => {
    events.push(...list.getEntries())
  })
  observer.observe({ entryTypes: ['gc'] })
  const samples = []
  for (let i = 0; i < runs; i++) {
    global.gc()
    await tick()
    events.length = 0
    const before = getHeapStatistics().total_allocated_bytes
    const start = performance.now()
    const result = await run()
    const end = performance.now()
    const after = getHeapStatistics().total_allocated_bytes
    await tick()
    await tick()
    const gc = events.filter((e) => e.startTime >= start && e.startTime < end)
    samples.push({
      ms: (end - start) / repetitions,
      allocatedMiB: Number.isFinite(after - before) ? (after - before) / MiB / repetitions : null,
      gcMs: gc.reduce((sum, e) => sum + e.duration, 0) / repetitions,
    })
    verify(result)
  }
  observer.disconnect()
  const ms = median(samples.map((s) => s.ms))
  return {
    name,
    bytes,
    records,
    sha256,
    repetitions,
    ms,
    madMs: median(samples.map((s) => Math.abs(s.ms - ms))),
    MBps: bytes / 1000 / ms,
    recordsPerSecond: (records * 1000) / ms,
    processPeakMiB: process.resourceUsage().maxRSS / 1024,
    allocatedMiB:
      samples[0].allocatedMiB === null ? null : median(samples.map((s) => s.allocatedMiB)),
    gcMs: median(samples.map((s) => s.gcMs)),
    samples,
    ...(inspect && { conversions: inspect() }),
  }
}

function fingerprint(dir) {
  const hash = createHash('sha256')
  for (const file of readdirSync(dir, { recursive: true })
    .filter((f) => f.endsWith('.js'))
    .sort()) {
    hash.update(file.replaceAll('\\', '/')).update(readFileSync(join(dir, file)))
  }
  return hash.digest('hex')
}

function summarize(results) {
  const byName = Object.fromEntries(results.map((r) => [r.name, r]))
  const checks = []
  function check(name, actual, limit) {
    checks.push({ name, actual, limit, pass: actual < limit })
  }
  if (byName['ndjson-million']) check('million rows (s)', byName['ndjson-million'].ms / 1000, 4.5)
  if (byName['json-gb']) check('1 GB (s)', byName['json-gb'].ms / 1000, 11)
  if (byName['sink-raw'] && byName['sink-object'])
    check('raw overhead (%)', (byName['sink-raw'].ms / byName['sink-object'].ms - 1) * 100, 5)
  if (byName['string-select'] && byName['string-skip'])
    check('select / skip', byName['string-select'].ms / byName['string-skip'].ms, 2)
  return checks
}

async function main() {
  const all = Object.assign({}, ...Object.values(suites))
  const names = opts.case
    ? opts.case.split(',')
    : opts.suite.split(',').flatMap((group) => {
        if (!Object.hasOwn(suites, group)) throw new Error(`Unknown suite: ${group}`)
        return Object.keys(suites[group])
      })
  for (const name of names)
    if (!Object.hasOwn(all, name)) throw new Error(`Unknown benchmark: ${name}`)
  if (!existsSync(entry)) throw new Error('Build first with npm run build')
  if (opts.baseline && resolve(opts.baseline) === resolve(opts.out)) {
    throw new Error('Choose a different --out path to keep the baseline intact')
  }
  const baseline = opts.baseline && JSON.parse(readFileSync(opts.baseline, 'utf8'))
  const api = await import(pathToFileURL(entry).href)
  checkCore(
    api,
    names.some((name) => name.endsWith('-eager'))
  )
  // Older comparison builds can still run the cases that predate metadata.
  if (names.includes('metadata-on') || names.includes('recovery-on')) checkRecordContract(api)
  const meta = {
    date: new Date().toISOString(),
    node: process.version,
    v8: process.versions.v8,
    os: `${process.platform} ${release()}`,
    arch: process.arch,
    cpu: cpus()[0].model.trim(),
    threads: availableParallelism(),
    ramMiB: Math.round(totalmem() / MiB),
    buildSHA256: fingerprint(dirname(entry)),
    warmups,
    runs,
  }
  if (baseline) {
    const changes = ['node', 'v8', 'os', 'arch', 'cpu', 'threads', 'runs', 'warmups'].filter(
      (key) => baseline.meta[key] !== meta[key]
    )
    if (changes.length) console.warn('Baseline environment differs:', changes.join(', '))
    meta.baselineSHA256 = baseline.meta.buildSHA256
  }
  console.log(meta)
  console.log(
    'Case                   median ms   MAD ms     MB/s      rows/s   peak MiB   alloc MiB    GC ms'
  )
  const results = []
  for (const name of new Set(names)) {
    const child = spawnSync(
      process.execPath,
      [
        '--expose-gc',
        fileURLToPath(import.meta.url),
        '--child',
        name,
        '--entry',
        entry,
        '--runs',
        String(runs),
        '--warmups',
        String(warmups),
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }
    )
    if (child.error) throw child.error
    if (child.status !== 0) throw new Error(`${name} failed. No report written.`)
    const r = JSON.parse(child.stdout)
    if (baseline) {
      const previous = baseline.results.find((row) => row.name === name)
      if (
        !previous ||
        previous.sha256 !== r.sha256 ||
        previous.records !== r.records ||
        previous.repetitions !== r.repetitions ||
        !(previous.ms > 0)
      ) {
        throw new Error(`Missing or incompatible baseline for ${name}`)
      }
      r.baselineMs = previous.ms
      r.timeChangePct = (r.ms / previous.ms - 1) * 100
    }
    results.push(r)
    console.log(
      name.padEnd(21),
      r.ms.toFixed(3).padStart(10),
      r.madMs.toFixed(3).padStart(8),
      r.MBps.toFixed(1).padStart(8),
      Math.round(r.recordsPerSecond).toString().padStart(11),
      r.processPeakMiB.toFixed(1).padStart(10),
      (r.allocatedMiB?.toFixed(2) ?? 'n/a').padStart(11),
      r.gcMs.toFixed(3).padStart(8)
    )
  }
  const checks = summarize(results)
  if (baseline)
    console.table(
      results.map(({ name, baselineMs, ms, timeChangePct }) => ({
        name,
        baselineMs: baselineMs.toFixed(3),
        ms: ms.toFixed(3),
        timeChangePct: timeChangePct.toFixed(1),
      }))
    )
  if (checks.length) console.table(checks)
  mkdirSync(dirname(opts.out), { recursive: true })
  writeFileSync(opts.out, `${JSON.stringify({ meta, results, checks }, null, 2)}\n`)
  console.log(`Report written to ${opts.out}`)
}
if (opts.child) process.stdout.write(JSON.stringify(await measure(opts.child)))
else await main()
