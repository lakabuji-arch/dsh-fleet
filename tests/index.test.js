import test from 'node:test'
import assert from 'node:assert/strict'

import { _internal } from '../index.js'

const {
  anglesProblem,
  workstreamProblem,
  stepProblem,
  mergeVerdict,
  findConflicts,
  fileKey,
  sameLocation,
  aggregateWorkstreamVerdict,
  normalizeVerdict,
  recoverJson,
  clip,
  normalizeConfig,
  reviewerPrompt,
  workstreamPrompt,
} = _internal

const angles = () => [
  {
    name: 'protocol',
    focus: 'whether the trace still obeys the handshake after the change',
    questions: ['does every request get a response?', 'is the timing window respected?'],
  },
  {
    name: 'stress',
    focus: 'what happens at the edge of the operating envelope',
    questions: ['does it still pass at maximum load?', 'what is the first failure mode?'],
  },
]

const step = () => ({
  id: 's1',
  title: 'Fix the FIFO overflow',
  brief: 'Change the depth check and rerun the handshake test.',
  acceptance: ['overflow case passes', 'no regression in the base test'],
  files: ['rtl/fifo.sv'],
  angles: angles(),
})

test('two distinct angles on one goal are accepted', () => {
  assert.equal(anglesProblem(angles()), undefined)
})

test('a single angle or a duplicated one is rejected', () => {
  assert.match(anglesProblem([angles()[0]]), /exactly two/)
  const duplicated = angles()
  duplicated[1] = { ...duplicated[1], focus: duplicated[0].focus }
  assert.match(anglesProblem(duplicated), /focus must differ/)
})

test('a workstream needs an id, title and brief', () => {
  assert.equal(workstreamProblem({ id: 'w1', title: 'FIFO', brief: 'own the fifo' }, 0), undefined)
  assert.match(workstreamProblem({ id: '', title: 'x', brief: 'y' }, 0), /id/)
  assert.match(workstreamProblem({ id: 'w', title: 'x', brief: '' }, 0), /brief/)
})

test('a step carries the angle problem through', () => {
  assert.equal(stepProblem(step(), 0), undefined)
  assert.match(stepProblem({ ...step(), angles: [angles()[0]] }, 0), /steps\[0\]\./ )
  assert.match(stepProblem({ ...step(), brief: '' }, 0), /brief/)
})

test('unanimous needs both, any-blocking only needs no blocker', () => {
  const pass = { ok: true, verdict: 'pass', severity: 'none' }
  const fail = { ok: true, verdict: 'fail', severity: 'major' }
  const blocker = { ok: true, verdict: 'fail', severity: 'blocker' }
  const uncertain = { ok: true, verdict: 'uncertain', severity: 'none' }
  const broken = { ok: false, verdict: undefined, severity: 'none' }

  assert.equal(mergeVerdict([pass, pass], 'unanimous'), 'pass')
  assert.equal(mergeVerdict([pass, fail], 'unanimous'), 'fail')
  assert.equal(mergeVerdict([pass, uncertain], 'unanimous'), 'disputed')
  assert.equal(mergeVerdict([pass, broken], 'unanimous'), 'disputed')
  assert.equal(mergeVerdict([broken, broken], 'unanimous'), 'inconclusive')
  assert.equal(mergeVerdict([pass, fail], 'any-blocking'), 'pass')
  assert.equal(mergeVerdict([pass, blocker], 'any-blocking'), 'fail')
})

test('a verdict is bounded and unknown words are dropped', () => {
  const verdict = normalizeVerdict({
    verdict: 'fail',
    summary: 's',
    findings: Array.from({ length: 8 }, (_, index) => ({ severity: 'minor', what: `f${index}` })),
  }, 2)
  assert.equal(verdict.findings.length, 2)
  assert.equal(verdict.findingCount, 8)
  assert.equal(normalizeVerdict({ verdict: 'maybe' }, 5).verdict, undefined)
})

test('a pass that admits it judged from memory cannot pass', () => {
  const unverified = normalizeVerdict({ verdict: 'pass', grounded: 'unverified', summary: 's' }, 5)
  assert.equal(unverified.verdict, 'uncertain')
  assert.equal(unverified.grounded, 'unverified')

  assert.equal(normalizeVerdict({ verdict: 'pass', grounded: 'verified' }, 5).verdict, 'pass')
  assert.equal(normalizeVerdict({ verdict: 'pass', grounded: 'partial' }, 5).verdict, 'pass')

  // A fail stays a fail even when grounded: the downgrade only removes passes.
  assert.equal(normalizeVerdict({ verdict: 'fail', grounded: 'unverified' }, 5).verdict, 'fail')
})

test('the reviewer prompt demands citations and names the sources', () => {
  const prompt = reviewerPrompt({
    goal: 'match the datasheet timing',
    workstream: { title: 'Timing' },
    step: { ...step(), sources: ['manual.pdf §4.2', 'rtl/top.sv:88'] },
    angle: angles()[1],
    subject: { summary: 'raised the clock', notes: '' },
    cwd: 'D:\\rtl',
    maxFindings: 3,
  })
  assert.match(prompt, /manual\.pdf §4\.2/)
  assert.match(prompt, /rtl\/top\.sv:88/)
  assert.match(prompt, /Grounding/)
  assert.match(prompt, /no citation at all is at least/)
})

test('a location matches across reviewers ignoring separators and absolute prefixes', () => {
  assert.equal(fileKey('src/index.ts:42'), 'src/index.ts')
  assert.equal(fileKey('SRC\\INDEX.TS'), 'src/index.ts')
  assert.equal(fileKey('./src/x.md'), 'src/x.md')
  assert.equal(fileKey(''), '')

  assert.equal(sameLocation('d:/work/copy/artifacts/r.md', 'artifacts/r.md'), true)
  assert.equal(sameLocation('artifacts\\r.md', 'artifacts/r.md'), true)
  assert.equal(sameLocation('a/b.md', 'c/b.md'), false)
})

test('a workstream verdict never contradicts its own steps', () => {
  const done = { status: 'done', verdict: 'pass' }
  const failed = { status: 'failed', verdict: 'fail' }
  assert.equal(aggregateWorkstreamVerdict([done, done]), 'pass')
  assert.equal(aggregateWorkstreamVerdict([failed, done]), 'fail', 'an earlier fail outranks a later pass')
  assert.equal(aggregateWorkstreamVerdict([{ status: 'executed', verdict: '' }]), '')
})

test('a pass that missed a blocker elsewhere is a conflict', () => {
  const conflicts = findConflicts([
    { ok: true, verdict: 'pass', angle: 'protocol', findings: [] },
    {
      ok: true,
      verdict: 'fail',
      angle: 'stress',
      findings: [{ severity: 'blocker', what: 'overflow at max load', where: 'rtl/fifo.sv:120' }],
    },
  ])
  assert.deepEqual(conflicts, [{ where: 'rtl/fifo.sv', raisedBy: 'stress', missedBy: 'protocol' }])
})

test('prose carrying a fenced verdict is recovered', () => {
  assert.deepEqual(
    recoverJson([{ type: 'text', text: '```json\n{"verdict":"pass","summary":"ok"}\n```' }]),
    { verdict: 'pass', summary: 'ok' },
  )
  assert.equal(recoverJson([{ type: 'text', text: 'nothing' }]), undefined)
})

test('config normalization clamps the concurrency budget', () => {
  const defaults = normalizeConfig(undefined)
  assert.equal(defaults.subagentProvider, 'spawn')
  assert.equal(defaults.maxConcurrentWorkstreams, 4)
  assert.equal(defaults.maxConcurrentReviewers, 6)
  assert.deepEqual(defaults.reviewRoutes, [])

  const clamped = normalizeConfig({ maxConcurrentWorkstreams: 99, maxConcurrentReviewers: 0, maxFindings: 100 })
  assert.equal(clamped.maxConcurrentWorkstreams, 8)
  assert.equal(clamped.maxConcurrentReviewers, 1)
  assert.equal(clamped.maxFindings, 20)
})

test('clip and the reviewer prompt surface the right context', () => {
  assert.equal(clip('abcdef', 4), 'abc…')
  const prompt = reviewerPrompt({
    goal: 'make the fifo survive burst traffic',
    workstream: { title: 'FIFO' },
    step: step(),
    angle: angles()[1],
    subject: { summary: 'increased depth to 32', notes: 'kept the 1-cycle latency budget' },
    cwd: 'D:\\rtl',
    maxFindings: 3,
  })
  assert.match(prompt, /make the fifo survive burst traffic/)
  assert.match(prompt, /does it still pass at maximum load\?/)
  assert.match(prompt, /kept the 1-cycle latency budget/)
  assert.match(prompt, /at most 3 findings/)
  assert.doesNotMatch(prompt, /does every request get a response\?/)
})

test('the workstream prompt states that dispatch returns the report', () => {
  const prompt = workstreamPrompt({
    goal: 'g',
    workstream: { title: 'FIFO', brief: 'own the fifo' },
  })
  assert.match(prompt, /work_plan/)
  assert.match(prompt, /waits for the executor/)
  assert.match(prompt, /no later message/)
  assert.match(prompt, /Do not edit files/)
})
