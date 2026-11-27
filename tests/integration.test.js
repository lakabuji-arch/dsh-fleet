import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { apply } from '../index.js'

const text = value => [{ type: 'text', text: value }]

/** A Host context stub with just enough of the subagent seam. */
function fakeContext(workspace, options = {}) {
  const tools = new Map()
  const starts = []
  const interrupts = []
  const messages = []
  let descendants = []
  let probeCount = 0
  const currents = new Map()
  let rootAgent
  let reviewerCount = 0

  const ctx = {
    get(key) {
      if (key === 'workingDirectory') return ctx.workingDirectory
      if (key === 'approval') return options.approval
      if (key === 'userQuestions') return options.questions
      if (key === 'sessionQuery') return options.sessionQuery
      if (key === 'subagentModelSelection') {
        // The real service exposes the list as a cordis Volatile on config.allowedModels.
        // older tests pass authorizedModels directly; keep that branch too.
        if (options.allowedModels !== undefined) {
          return { config: { allowedModels: { get: () => options.allowedModels } } }
        }
        return options.authorizedModels === undefined ? undefined : { authorizedModels: () => options.authorizedModels }
      }
      return undefined
    },
    effect(factory) {
      factory()
      return () => {}
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
    },
    systemPrompt: {
      getSectionOrder: () => 2_700,
      section: () => () => {},
    },
    workingDirectory: {
      get: session => currents.get(session?.id) ?? workspace,
      async set(agent, path) {
        currents.set(agent.session.id, path)
        return path
      },
    },
    subagents: {
      rootOf(agent) {
        return rootAgent === undefined || agent.id === rootAgent.id ? agent : rootAgent
      },
      async startActivation(spec) {
        if (spec.label?.startsWith('probe:')) {
          probeCount += 1
          const name = spec.agentOptions?.model ?? 'unknown'
          const broken = options.brokenModels?.includes(name) === true
          const probe = broken
            ? { output: text('gateway 404: model not found'), stopReason: 'error' }
            : {
                output: [],
                structured: { reply: 'ok' },
                stopReason: 'completed',
              }
          return { childId: `probe-${probeCount}`, name: `probe-${probeCount}`, result: Promise.resolve(probe), dispose: async () => {} }
        }
        if (spec.outputSchema !== undefined && options.reviewStopsWithError === true) {
          return {
            childId: 'reviewer-error',
            name: 'reviewer-error',
            result: Promise.resolve({ output: text('gateway 503: no channel for the model'), stopReason: 'error' }),
            dispose: async () => {},
          }
        }
        if (spec.outputSchema !== undefined && options.failReviewers === true) {
          throw new Error('reviewer route unavailable')
        }
        starts.push(spec)
        const childId = `child-${starts.length}`
        // Reviewers ask for structured output; answering with a failing verdict
        // lets pair_review settle so the retry path can be exercised.
        const isReviewer = spec.outputSchema !== undefined
        const reviewerIndex = isReviewer ? reviewerCount++ : 0
        // Alternate: one reviewer fails a file, the other passes clean. That
        // produces the silent-disagreement case `conflicts` exists to surface.
        const verdict = !isReviewer
          ? { output: text('done'), stopReason: 'completed' }
          : options.reviewPasses === true
            ? {
                output: [],
                structured: { verdict: 'pass', confidence: 'high', grounded: 'verified', summary: 'clean', findings: [] },
                stopReason: 'completed',
              }
            : reviewerIndex % 2 === 0
            ? {
                output: [],
                structured: {
                  verdict: 'fail',
                  confidence: 'high',
                  grounded: 'verified',
                  summary: 'the retry counter still resets',
                  findings: [{ severity: 'major', what: 'counter reset in catch', where: 'src/client.ts:88' }],
                },
                stopReason: 'completed',
              }
            : {
                output: [],
                structured: { verdict: 'pass', confidence: 'high', grounded: 'verified', summary: 'looks fine', findings: [] },
                stopReason: 'completed',
              }
        return {
          childId,
          name: childId,
          result: Promise.resolve(verdict),
          dispose: async () => {},
        }
      },
      async listDescendants() {
        return descendants
      },
      interrupt(id) {
        interrupts.push(id)
      },
      async sendMessage(sender, targetId, content) {
        messages.push({ sender: sender.id, targetId, content })
        return 'msg-1'
      },
    },
  }

  return {
    ctx,
    tools,
    starts,
    interrupts,
    messages,
    probeCount: () => probeCount,
    setRoot(agent) { rootAgent = agent },
    setDescendants(rows) { descendants = rows },
  }
}

const rootAgent = { id: 'root-1', session: { id: 'root-1', header: {} } }
const leadAgent = (id) => ({ id, session: { id, header: { delegationDepth: 1 } } })
const exec = agent => ({ agent, signal: new AbortController().signal })

const ANGLES = [
  { name: 'contract', focus: 'whether the signature still matches callers', questions: ['do callers break?'] },
  { name: 'failure', focus: 'what happens when the request fails', questions: ['is there a timeout?'] },
]

const STEP = {
  id: 's1',
  title: 'fix the retry loop',
  brief: 'move the counter above the try block',
  acceptance: ['retry stops at 3'],
  sources: ['src/client.ts:88'],
  angles: ANGLES,
}

test('a plan is written to disk and survives a restart', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const first = fakeContext(workspace)
  first.setRoot(rootAgent)
  apply(first.ctx, {})
  const planned = await first.tools.get('fleet_plan').execute({
    goal: 'stop the infinite retry',
    workstreams: [{ id: 'retry', title: 'Retry', brief: 'own the client retry path' }],
  }, exec(rootAgent))
  assert.equal(planned.total, 1)

  const stateFile = join(workspace, '.dsh', 'fleet', 'root-1.json')
  const saved = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(saved.goal, 'stop the infinite retry')
  assert.equal(saved.workstreams.length, 1)

  // A second plugin instance stands in for a restarted Host: same profile, new
  // in-memory state, nothing but the file on disk.
  const second = fakeContext(workspace)
  second.setRoot(rootAgent)
  apply(second.ctx, {})
  const status = await second.tools.get('fleet_status').execute({}, exec(rootAgent))
  assert.equal(status.goal, 'stop the infinite retry')
  assert.equal(status.total, 1)
  assert.equal(status.workstreams[0].id, 'retry')
  assert.equal(status.workstreams[0].status, 'planned')
})

test('dispatch, stop and the attempt cap all reach the seam', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace)
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  await fake.tools.get('fleet_plan').execute({
    goal: 'g',
    workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }],
  }, exec(rootAgent))

  const dispatched = await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  assert.equal(dispatched.childId, 'child-1')
  assert.equal(fake.starts.length, 1)
  // The lead is named after the workstream, so the catalog stays readable.
  assert.equal(fake.starts[0].label, 'W1')

  // A running workstream refuses a second dispatch unless forced.
  await assert.rejects(() => fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent)), /already running/)

  const stopped = await fake.tools.get('fleet_stop').execute({ workstreamId: 'w1', reason: 'wrong direction' }, exec(rootAgent))
  assert.equal(stopped.interrupted, true)
  assert.deepEqual(fake.interrupts, ['child-1'])

  const status = await fake.tools.get('fleet_status').execute({}, exec(rootAgent))
  assert.equal(status.workstreams[0].status, 'blocked')
  assert.match(status.workstreams[0].note, /wrong direction/)
})

test('a running workstream whose lead went quiet reports stalled', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace)
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))

  const running = await fake.tools.get('fleet_status').execute({}, exec(rootAgent))
  assert.equal(running.workstreams[0].status, 'running')
  assert.equal(running.workstreams[0].activity, 'unknown')

  fake.setDescendants([{ id: 'child-1', activity: 'inactive' }])
  const stalled = await fake.tools.get('fleet_status').execute({}, exec(rootAgent))
  assert.equal(stalled.workstreams[0].status, 'stalled')
  assert.match(stalled.workstreams[0].note, /no sign of activity/)
})

test('a step stops being dispatched after its attempt budget is spent', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace)
  fake.setRoot(rootAgent)
  apply(fake.ctx, { maxStepAttempts: 2 })
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  // Register the plan as the lead would, and point the workstream at it.
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))

  const first = await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))
  assert.equal(first.childId, 'child-2')
  assert.equal(fake.starts.length, 2)

  // The lead resets the step so it can be dispatched again, as a retry would.
  const status = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(status.steps[0].attempts, 1)

  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))
  const after = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(after.steps[0].attempts, 1, 'an unchanged brief keeps the budget')

  // A changed brief is a different approach and gets a fresh budget.
  await fake.tools.get('work_plan').execute({ steps: [{ ...STEP, brief: 'rewrite the retry helper instead' }] }, exec(lead))
  const fresh = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(fresh.steps[0].attempts, 0)
})

test('the attempt cap parks the step instead of dispatching forever', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace)
  fake.setRoot(rootAgent)
  apply(fake.ctx, { maxStepAttempts: 2 })
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))

  // Two full rounds: dispatch, review fails, try again.
  for (let attempt = 1; attempt <= 2; attempt++) {
    await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))
    const review = await fake.tools.get('pair_review').execute({ stepId: 's1', summary: `attempt ${attempt}` }, exec(lead))
    assert.equal(review.verdict, 'fail')
    assert.equal(review.requiresRework, true)
    const after = await fake.tools.get('work_status').execute({}, exec(lead))
    assert.equal(after.steps[0].attempts, attempt)
    assert.equal(after.steps[0].status, 'failed')
  }

  // The budget is spent, so the third dispatch is refused rather than burning
  // another two reviewers on the same failing approach.
  await assert.rejects(() => fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead)), /attempt/)
  const parked = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(parked.steps[0].status, 'blocked')

  // A different brief is a different approach and reopens the budget.
  await fake.tools.get('work_plan').execute({ steps: [{ ...STEP, brief: 'rewrite the retry helper' }] }, exec(lead))
  const reopened = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(reopened.steps[0].attempts, 0)
  await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))
})

test('the plan can be shown before anything is dispatched', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const asked = []
  const refused = fakeContext(workspace, {
    approval: { async request(request) { asked.push(request); return 'rejected' } },
    // A never-asking profile reports a refusal, so the question seam is the
    // last human gate; here the person declines.
    questions: { async ask() { return { answers: [{ id: 'fleet', selected: ['取消'] }] } } },
  })
  refused.setRoot(rootAgent)
  apply(refused.ctx, { requirePlanApproval: true })
  await assert.rejects(
    () => refused.tools.get('fleet_plan').execute({
      goal: 'g',
      workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }],
    }, exec(rootAgent)),
    /not approved/,
  )
  assert.equal(asked.length, 1)
  assert.match(asked[0].reason, /w1: W1/, 'the workstreams are in the question')
  // Nothing was registered, so nothing can be dispatched later.
  await assert.rejects(() => refused.tools.get('fleet_status').execute({}, exec(rootAgent)), /no plan yet/)

  const allowed = fakeContext(workspace, { approval: { async request() { return 'allowed-once' } } })
  allowed.setRoot(rootAgent)
  apply(allowed.ctx, { requirePlanApproval: true })
  const planned = await allowed.tools.get('fleet_plan').execute({
    goal: 'g',
    workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }],
  }, exec(rootAgent))
  assert.equal(planned.total, 1)
})

test('usage is summed per model and per role, including finished sessions', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const message = (provider, model, input, output) => ({
    type: 'assistant/message',
    data: {
      message: { source: { kind: 'model', provider, model } },
      usage: { inputTokens: input, outputTokens: output, totalTokens: input + output },
    },
  })
  const logs = {
    'root-1': [message('company', 'deepseek-flash', 100, 20)],
    'child-1': [message('company', 'glm-5.3', 400, 50), message('company', 'glm-5.3', 100, 10)],
    'child-2': [message('company', 'deepseek-flash', 50, 5)],
    'child-3': [message('company', 'glm-5.3', 300, 30)],
  }
  const sessionQuery = {
    async readSession(id) {
      if (logs[id] === undefined) throw new Error('gone')
      return { events: logs[id] }
    },
  }

  const fake = fakeContext(workspace, { sessionQuery })
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))
  const dispatched = await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))
  const review = await fake.tools.get('pair_review').execute({ stepId: 's1', summary: 'done' }, exec(lead))
  assert.equal(dispatched.childId, 'child-2')
  // The reviewers are child-3 and child-4; only child-3 has a log here.
  assert.equal(review.reviews.length, 2)

  const usage = await fake.tools.get('fleet_usage').execute({}, exec(rootAgent))
  const glm = usage.models.find(row => row.model === 'company/glm-5.3')
  const flash = usage.models.find(row => row.model === 'company/deepseek-flash')
  assert.equal(glm.calls, 3)
  assert.equal(glm.total, 450 + 110 + 330)
  assert.equal(flash.total, 120 + 55)
  assert.equal(usage.sessions, 4, 'the missing reviewer log is skipped, not fatal')
  assert.match(usage.note, /could not be read/)

  const root = usage.roles.find(row => row.role === 'root')
  const reviewer = usage.roles.find(row => row.role === 'reviewer')
  assert.equal(root.total, 120)
  assert.equal(reviewer.total, 330)
})

test('an executor report is recorded and, in async mode, its lead is woken', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace)
  fake.setRoot(rootAgent)
  apply(fake.ctx, { asyncExecution: true })
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))

  const dispatched = await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))
  assert.equal(dispatched.woke, true, 'the wake is reported, not swallowed')
  assert.equal(dispatched.status, 'executed')

  const status = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(status.steps[0].status, 'executed', 'the report moves the step out of running')
  assert.match(status.steps[0].summary, /done/, 'the report is in the ledger, not only in the child session')

  assert.equal(fake.messages.length, 1)
  assert.equal(fake.messages[0].targetId, 'child-1')
  assert.equal(fake.messages[0].sender, 'root-1')
  assert.match(fake.messages[0].content[0].text, /pair_review/)
  assert.match(fake.messages[0].content[0].text, /s1/)
})

test('by default dispatch waits and hands the report back in the same turn', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace)
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))

  const dispatched = await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))
  assert.equal(dispatched.status, 'executed')
  assert.match(dispatched.report, /done/, 'the report is returned to the caller')
  assert.equal(fake.messages.length, 0, 'no wake message is needed on the blocking path')

  const status = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(status.steps[0].status, 'executed')
  assert.match(status.steps[0].summary, /done/)

  // The review closes the loop in the same turn.
  const review = await fake.tools.get('pair_review').execute({ stepId: 's1', summary: dispatched.report }, exec(lead))
  assert.equal(review.verdict, 'fail')
  assert.equal(review.reviews.length, 2)
  assert.ok(review.reviews[0].findings.length > 0, 'findings reach the caller through the result')
  assert.equal(review.conflicts.length, 1, 'one angle flagged a file the other passed clean')
  assert.equal(review.conflictCheck, 'complete', 'both reviewers delivered, so the list is meaningful')

  // The workstream must close with the step: a passing step may not leave the
  // workstream reading as running, which the status view then reports stalled.
  const after = await fake.tools.get('fleet_status').execute({}, exec(rootAgent))
  assert.equal(after.workstreams[0].status, 'failed', 'a failed step fails the workstream')
  assert.equal(after.workstreams[0].verdict, 'fail')
  assert.equal(after.workstreams[0].awaiting, 0)
  assert.equal(after.workstreams[0].conflicts, 1, 'conflicts are persisted and visible from the root')
  assert.equal(after.workstreams[0].conflictCheck, 'complete')
})

test('a review that could not run is marked incomplete instead of conflict-free', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace, { failReviewers: true })
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))
  await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))

  const review = await fake.tools.get('pair_review').execute({ stepId: 's1', summary: 'done' }, exec(lead))
  assert.equal(review.verdict, 'inconclusive')
  assert.deepEqual(review.conflicts, [])
  assert.equal(review.conflictCheck, 'incomplete', 'an empty list here is not evidence of agreement')

  const status = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(status.steps[0].conflictCheck, 'incomplete')
  const fleet = await fake.tools.get('fleet_status').execute({}, exec(rootAgent))
  assert.equal(fleet.workstreams[0].conflictCheck, 'incomplete')
})

test('rework keeps the review history of an unchanged step', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace)
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))
  const dispatched = await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))
  const review = await fake.tools.get('pair_review').execute({ stepId: 's1', summary: dispatched.report }, exec(lead))
  assert.equal(review.conflicts.length, 1)

  // A rework is the standard next move after a fail; it used to wipe the
  // conflict record for the step that produced it.
  await fake.tools.get('work_plan').execute({
    steps: [STEP, { ...STEP, id: 's2', title: 'second attempt', brief: 'a different approach' }],
  }, exec(lead))
  const kept = await fake.tools.get('work_status').execute({}, exec(lead))
  const s1 = kept.steps.find(step => step.id === 's1')
  assert.equal(s1.conflicts, 1, 'an unchanged step keeps its conflicts through a rework')
  assert.equal(s1.conflictCheck, 'complete')

  // Changing the brief is a new attempt, so the old record clears — but the
  // check state stays honest rather than reading as "no disagreement".
  await fake.tools.get('work_plan').execute({
    steps: [{ ...STEP, brief: 'rewritten approach entirely' }],
  }, exec(lead))
  const cleared = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(cleared.steps[0].conflicts, 0)
  assert.equal(cleared.steps[0].conflictCheck, 'pending')
})

test('a passed step cannot be silently re-reviewed', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace, { reviewPasses: true })
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))
  const dispatched = await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))

  const first = await fake.tools.get('pair_review').execute({ stepId: 's1', summary: dispatched.report }, exec(lead))
  assert.equal(first.verdict, 'pass')
  const afterFirst = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(afterFirst.steps[0].reviewRounds, 1)

  // A second review would overwrite that pass; it needs to be deliberate.
  await assert.rejects(
    () => fake.tools.get('pair_review').execute({ stepId: 's1', summary: dispatched.report }, exec(lead)),
    /already passed/,
  )

  const forced = await fake.tools.get('pair_review').execute({ stepId: 's1', summary: dispatched.report, force: true }, exec(lead))
  assert.equal(forced.verdict, 'pass')
  const afterSecond = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(afterSecond.steps[0].reviewRounds, 2, 'the earlier round is archived, not erased')
})

test('fresh starts a reused step id clean', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace)
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))
  const dispatched = await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))
  await fake.tools.get('pair_review').execute({ stepId: 's1', summary: dispatched.report }, exec(lead))

  const before = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(before.steps[0].conflicts, 1)

  // Reusing an id in a new run is not a rework: fresh drops the inherited state.
  await fake.tools.get('work_plan').execute({ steps: [STEP], fresh: true }, exec(lead))
  const after = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(after.steps[0].status, 'planned')
  assert.equal(after.steps[0].verdict, '')
  assert.equal(after.steps[0].conflicts, 0)
  assert.equal(after.steps[0].conflictCheck, 'pending')
  assert.equal(after.steps[0].reviewRounds, 0)
})

test('two reviewers on one model are reported as identical, not cross-checked', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace)
  fake.setRoot(rootAgent)
  apply(fake.ctx, {
    reviewRoutes: [
      { provider: 'company', model: 'only-model' },
      { provider: 'company', model: 'only-model' },
    ],
  })
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))
  const dispatched = await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))

  const review = await fake.tools.get('pair_review').execute({ stepId: 's1', summary: dispatched.report }, exec(lead))
  assert.equal(review.modelDiversity, 'identical')
  assert.match(review.note, /same model/)
  const status = await fake.tools.get('work_status').execute({}, exec(lead))
  assert.equal(status.steps[0].modelDiversity, 'identical')
})

test('executorRoutes puts the named model on the lowest tier', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace)
  fake.setRoot(rootAgent)
  apply(fake.ctx, { executorRoutes: [{ provider: 'company', model: 'exp-small' }] })
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))

  const dispatched = await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))
  assert.equal(dispatched.model, 'company/exp-small')
  // starts also holds the workstream dispatch; the executor is the last call
  // without an output schema.
  const executorStart = fake.starts.filter(spec => spec.outputSchema === undefined).pop()
  assert.deepEqual(executorStart.agentOptions, { provider: 'company', model: 'exp-small' })
})

test('a reviewer that stops with an error surfaces the child output as the reason', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace, { reviewStopsWithError: true })
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))
  await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))

  const review = await fake.tools.get('pair_review').execute({ stepId: 's1', summary: 'done' }, exec(lead))
  assert.equal(review.verdict, 'inconclusive')
  const stopped = review.reviews.filter(item => item.ok !== true)
  assert.equal(stopped.length, 2)
  for (const item of stopped) {
    assert.match(item.error, /gateway 503/, 'the child output names the actual failure')
  }
  // The reasons travel to the root through the workstream note as well.
  const status = await fake.tools.get('fleet_status').execute({}, exec(rootAgent))
  assert.match(status.workstreams[0].note, /gateway 503/)
})

test('model check probes each authorized model and applies the chosen routes', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const picks = []
  const fake = fakeContext(workspace, {
    authorizedModels: [
      { provider: 'company', model: 'glm-5.3-flash' },
      { provider: 'company', model: 'glm-5.3' },
    ],
    brokenModels: ['glm-5.3'],
    questions: {
      async ask(request) {
        const question = request.questions[0]
        // Pick the first healthy model for every role; the broken one must not
        // even be offered.
        const chosen = question.options[0].label
        picks.push({ role: question.id, options: question.options.map(option => option.label) })
        return { answers: [{ id: question.id, selected: [chosen] }] }
      },
    },
  })
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  const check = await fake.tools.get('fleet_check_models').execute({}, exec(rootAgent))

  assert.equal(fake.probeCount(), 2, 'one real probe per authorized model')
  const broken = check.candidates.find(candidate => candidate.model === 'company/glm-5.3')
  assert.match(broken.probe, /404/, 'the gateway failure is surfaced, not swallowed')
  const healthy = check.candidates.find(candidate => candidate.model === 'company/glm-5.3-flash')
  assert.equal(healthy.probe, 'ok')

  // Only healthy models were offered, one question per tier (lead, executor,
  // reviewer A, reviewer B).
  assert.equal(picks.length, 4)
  for (const pick of picks) {
    assert.ok(pick.options.every(label => !label.includes('glm-5.3"')), 'broken models are not offered')
  }
  assert.equal(check.applied.lead, 'company/glm-5.3-flash')
  assert.equal(check.applied.executor, 'company/glm-5.3-flash')
  assert.equal(check.applied.reviewer, 'company/glm-5.3-flash')

  // The assignment is live: a dispatch now starts on the chosen route.
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))
  const dispatched = await fake.tools.get('task_dispatch').execute({ stepId: 's1' }, exec(lead))
  assert.equal(dispatched.model, 'company/glm-5.3-flash')
})

test('model check reads allowed models off the real Volatile config.allowedModels', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const picks = []
  const fake = fakeContext(workspace, {
    // The real SubagentModelSelectionConfig exposes the list as a cordis
    // Volatile on config.allowedModels, NOT as authorizedModels().
    allowedModels: [
      { provider: 'company', model: 'glm-5.3-flash' },
      { provider: 'company', model: 'DeepSeek-V4-Flash-Vision-Exp' },
      { provider: 'company', model: 'deepseek-flash' },
    ],
    brokenModels: ['deepseek-flash'],
    questions: {
      async ask(request) {
        const question = request.questions[0]
        picks.push({ role: question.id, options: question.options.map(option => option.label) })
        return { answers: [{ id: question.id, selected: [question.options[0].label] }] }
      },
    },
  })
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  const check = await fake.tools.get('fleet_check_models').execute({}, exec(rootAgent))

  // Every configured model is probed, not just the ones in a route list.
  assert.equal(fake.probeCount(), 3, 'one probe per allowed model')
  assert.equal(check.candidates.length, 3)
  const vision = check.candidates.find(candidate => candidate.model === 'company/DeepSeek-V4-Flash-Vision-Exp')
  assert.equal(vision.probe, 'ok', 'the configured model is probed and healthy')
  assert.ok(Number.isInteger(vision.latencyMs), 'per-model latency is part of the detail table')
  const flash = check.candidates.find(candidate => candidate.model === 'company/glm-5.3-flash')
  assert.equal(flash.probe, 'ok')
  const dead = check.candidates.find(candidate => candidate.model === 'company/deepseek-flash')
  assert.match(dead.probe, /404/, 'an unavailable configured model is surfaced, not silently dropped')

  // All three were offered as candidates before filtering to healthy ones.
  assert.equal(picks.length, 4, 'lead, executor and two reviewer seats')
  for (const pick of picks) {
    assert.ok(pick.options.some(label => label.includes('glm-5.3-flash')), 'glm-5.3-flash is offered')
    assert.ok(pick.options.some(label => label.includes('Vision-Exp')), 'Vision-Exp is offered')
    assert.ok(!pick.options.some(label => label.includes('deepseek-flash')), 'dead model is not offered')
  }
  // The render shows the per-model table, not just the summary count.
  const rendered = fake.tools.get('fleet_check_models').output.render({}, check)
  const renderedText = Array.isArray(rendered) ? rendered.map(block => block.text ?? '').join('\n') : String(rendered)
  assert.match(renderedText, /Vision-Exp/, 'the detail table is rendered, not swallowed')
})

test('reviewer seats can take different models so cross-model review works', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const answers = {
    'route-一级负责人 lead': 'company/glm-5.3-flash',
    'route-二级执行者 executor': 'company/DeepSeek-V4-Flash-Vision-Exp',
    'route-审核员A（角度一）': 'company/glm-5.3-flash',
    'route-审核员B（角度二）': 'company/DeepSeek-V4-Flash-Vision-Exp',
  }
  const fake = fakeContext(workspace, {
    allowedModels: [
      { provider: 'company', model: 'glm-5.3-flash' },
      { provider: 'company', model: 'DeepSeek-V4-Flash-Vision-Exp' },
    ],
    questions: {
      async ask(request) {
        const question = request.questions[0]
        return { answers: [{ id: question.id, selected: [answers[question.id]] }] }
      },
    },
  })
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  const check = await fake.tools.get('fleet_check_models').execute({}, exec(rootAgent))

  assert.equal(check.applied.reviewerA, 'company/glm-5.3-flash')
  assert.equal(check.applied.reviewerB, 'company/DeepSeek-V4-Flash-Vision-Exp')
  assert.match(check.applied.reviewer, /glm-5\.3-flash \+ company\/DeepSeek-V4-Flash-Vision-Exp/)

  // The split must reach the actual reviewers, not just the applied record.
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [{ ...STEP, summary: 'executor delivered the check' }] }, exec(lead))
  const review = await fake.tools.get('pair_review').execute({ stepId: 's1', summary: 'executor delivered the check' }, exec(lead))
  assert.equal(review.reviews.length, 2)
  const models = review.reviews.map(r => r.model)
  assert.ok(models.includes('company/glm-5.3-flash'), 'reviewer A runs the first model')
  assert.ok(models.includes('company/DeepSeek-V4-Flash-Vision-Exp'), 'reviewer B runs the second model')
})

test('the persisted snapshot records step status for the next process', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-fleet-'))
  t.after(async () => { await rm(workspace, { recursive: true, force: true }) })

  const fake = fakeContext(workspace)
  fake.setRoot(rootAgent)
  apply(fake.ctx, {})
  await fake.tools.get('fleet_plan').execute({ goal: 'g', workstreams: [{ id: 'w1', title: 'W1', brief: 'b' }] }, exec(rootAgent))
  await fake.tools.get('fleet_dispatch').execute({ workstreamId: 'w1' }, exec(rootAgent))
  const lead = leadAgent('child-1')
  await fake.tools.get('work_plan').execute({ steps: [STEP] }, exec(lead))

  const saved = JSON.parse(await readFile(join(workspace, '.dsh', 'fleet', 'root-1.json'), 'utf8'))
  const step = saved.workstreams[0].steps[0]
  assert.equal(step.id, 's1')
  assert.equal(step.sources[0], 'src/client.ts:88')
  assert.equal(step.angles.length, 2)
  assert.equal(step.attempts, 0)
  await stat(join(workspace, '.dsh', 'fleet', 'root-1.json'))
})
