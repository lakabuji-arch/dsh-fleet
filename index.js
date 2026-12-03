/**
 * dsh-fleet — a three-level work hierarchy for long-running engineering tasks.
 *
 * The problem this solves: a session that plans, executes, and watches a
 * simulation in the foreground spends the most expensive model on the cheapest
 * work, and the intermediate output (logs, diffs, simulation traces) stays in
 * the one context that must stay small.
 *
 * Levels, each seeing only its own tools:
 *
 *   L0  the root session. Talks to the person, plans workstreams, reports
 *       fleet-wide progress. Never executes.
 *   L1  one subagent per workstream. Owns a repair plan, dispatches L2 work,
 *       and revises the plan from what L2 reports back.
 *   L2  executors and reviewers. No plugin tools at all.
 *
 * Level detection uses the session header's `delegationDepth`, which is durable
 * in the log, so a resumed child still gets the right toolset.
 */

const name = 'dsh-fleet'

/** How much of an executor report is kept on the step. */
const SUMMARY_LIMIT = 8_000

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Hard dependencies: without the subagent seam there is no fleet. */
const inject = ['tools', 'subagents', 'systemPrompt']

/** Subagent prompt delivered as one text block. */
const text = value => [{ type: 'text', text: value }]

/** Truncate a string for a bounded result surface. */
function clip(value, limit) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, Math.max(0, limit - 1))}…`
}

/** First non-empty string among the candidates. */
function firstString(...candidates) {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return ''
}

/** Clamp an integer option into an inclusive range. */
function clampInt(value, fallback, min, max) {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

/** Normalize one user-supplied model route. */
function normalizeRoute(route) {
  if (route === null || typeof route !== 'object') return undefined
  const provider = firstString(route.provider)
  const model = firstString(route.model)
  if (provider === '' || model === '') return undefined
  return { provider, model }
}

/**
 * Reviewer verdict contract.
 *
 * `outputSchema` makes the child return this through `structured_output`, so a
 * verdict is data rather than prose to parse.
 */
const REVIEW_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verdict: {
      type: 'string',
      enum: ['pass', 'fail', 'uncertain'],
      description: 'pass: the work meets the review goal. fail: it does not. uncertain: the evidence does not establish either.',
    },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    grounded: {
      type: 'string',
      enum: ['verified', 'partial', 'unverified'],
      description: 'verified: you opened the cited sources and confirmed they say what the executor claims. partial: some. unverified: you judged from memory. An unverified review cannot pass.',
    },
    summary: { type: 'string', description: 'One paragraph: the conclusion and what it rests on.' },
    findings: {
      type: 'array',
      description: 'Concrete defects, worst first. Empty when nothing blocks the goal.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          what: { type: 'string' },
          where: { type: 'string', description: 'File path, symbol, or command that shows it.' },
        },
        required: ['severity', 'what'],
      },
    },
  },
  required: ['verdict', 'summary'],
}

/** Result shape of fleet_plan. */
const FLEET_PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    fleetId: { type: 'string' },
    goal: { type: 'string' },
    total: { type: 'integer' },
    workstreams: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'string' }, title: { type: 'string' } },
      },
    },
    note: { type: 'string' },
  },
  required: ['fleetId', 'goal', 'total', 'workstreams', 'note'],
}

/** Result shape of fleet_dispatch. */
/** Whether this process already probed and pinned the tier models. */
let modelsConfirmed = false

/** Last probe result, quoted back when a dispatch is refused. */
let lastProbeSummary = ''

const FLEET_DISPATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workstreamId: { type: 'string' },
    childId: { type: 'string' },
    model: { type: 'string' },
    note: { type: 'string' },
  },
  required: ['workstreamId', 'childId', 'model', 'note'],
}

/** Result shape of fleet_stop. */
const FLEET_STOP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workstreamId: { type: 'string' },
    interrupted: { type: 'boolean' },
    note: { type: 'string' },
  },
  required: ['workstreamId', 'interrupted', 'note'],
}

/** Result shape of fleet_usage. */
const USAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    sessions: { type: 'integer' },
    models: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          model: { type: 'string' },
          calls: { type: 'integer' },
          inputTokens: { type: 'integer' },
          outputTokens: { type: 'integer' },
          cacheTokens: { type: 'integer' },
          total: { type: 'integer' },
        },
        required: ['model', 'calls', 'inputTokens', 'outputTokens', 'cacheTokens', 'total'],
      },
    },
    roles: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          role: { type: 'string' },
          sessions: { type: 'integer' },
          models: { type: 'string' },
          total: { type: 'integer' },
        },
        required: ['role', 'sessions', 'models', 'total'],
      },
    },
    note: { type: 'string' },
  },
  required: ['summary', 'sessions', 'models', 'roles', 'note'],
}

/** Result shape of fleet_check_models. */
const CHECK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          model: { type: 'string' },
          authorized: { type: 'boolean' },
          probe: { type: 'string', description: 'ok, or the failure reason.' },
          latencyMs: { type: 'integer' },
        },
        required: ['model', 'authorized', 'probe'],
      },
    },
    applied: {
      type: 'object',
      additionalProperties: false,
      properties: {
        lead: { type: 'string' },
        executor: { type: 'string' },
        reviewer: { type: 'string', description: 'Both seats together when they differ: "A + B".' },
        reviewerA: { type: 'string' },
        reviewerB: { type: 'string' },
      },
      required: ['lead', 'executor', 'reviewer'],
    },
    note: { type: 'string' },
  },
  required: ['summary', 'candidates', 'applied', 'note'],
}

/** One workstream row inside fleet_status. */
const WORKSTREAM_ROW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'string' },
    activity: { type: 'string' },
    steps: { type: 'integer' },
    done: { type: 'integer' },
    failed: { type: 'integer' },
    awaiting: { type: 'integer' },
    conflicts: { type: 'integer' },
    conflictCheck: { type: 'string' },
    modelDiversity: { type: 'string' },
    running: { type: 'string' },
    verdict: { type: 'string' },
    note: { type: 'string' },
  },
  required: ['id', 'title', 'status', 'activity', 'steps', 'done', 'failed', 'awaiting', 'conflicts', 'conflictCheck', 'modelDiversity'],
}

/** Result shape of fleet_status. */
const FLEET_STATUS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    goal: { type: 'string' },
    summary: { type: 'string' },
    total: { type: 'integer' },
    done: { type: 'integer' },
    blocked: { type: 'integer' },
    workstreams: { type: 'array', items: WORKSTREAM_ROW_SCHEMA },
    note: { type: 'string' },
  },
  required: ['goal', 'summary', 'total', 'done', 'blocked', 'workstreams', 'note'],
}

/** Result shape of work_plan. */
const WORK_PLAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workstreamId: { type: 'string' },
    total: { type: 'integer' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string' },
        },
        required: ['id', 'title', 'status'],
      },
    },
    note: { type: 'string' },
  },
  required: ['workstreamId', 'total', 'steps', 'note'],
}

/** Result shape of work_status. */
const WORK_STATUS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workstreamId: { type: 'string' },
    title: { type: 'string' },
    total: { type: 'integer' },
    done: { type: 'integer' },
    next: { type: 'string' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string' },
          attempts: { type: 'integer' },
          conflicts: { type: 'integer' },
          conflictCheck: { type: 'string' },
          modelDiversity: { type: 'string' },
          summaryTruncated: { type: 'boolean' },
          reviewRounds: { type: 'integer' },
          verdict: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['id', 'title', 'status', 'attempts', 'conflicts', 'conflictCheck', 'modelDiversity', 'summaryTruncated', 'reviewRounds', 'verdict'],
      },
    },
    note: { type: 'string' },
  },
  required: ['workstreamId', 'title', 'total', 'done', 'next', 'steps', 'note'],
}

/** Result shape of task_dispatch. */
const TASK_DISPATCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    stepId: { type: 'string' },
    childId: { type: 'string' },
    model: { type: 'string' },
    status: { type: 'string', description: 'executed when the report is ready, failed when the executor stopped or timed out.' },
    report: { type: 'string', description: 'Bounded report from the executor, ready to pass to pair_review as summary.' },
    woke: { type: 'boolean' },
    wakeError: { type: 'string' },
    note: { type: 'string' },
  },
  required: ['stepId', 'childId', 'model', 'status', 'report', 'note'],
}

/** Result shape of pair_review. */
const REVIEW_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    stepId: { type: 'string' },
    verdict: { type: 'string', enum: ['pass', 'fail', 'disputed', 'inconclusive'] },
    requiresRework: { type: 'boolean' },
    policy: { type: 'string' },
    note: { type: 'string' },
    blocking: { type: 'array', items: { type: 'string' } },
    conflictCheck: { type: 'string', description: 'complete when both reviewers delivered, so an empty conflicts list really means no disagreement.' },
    modelDiversity: { type: 'string', description: 'distinct when the two reviewers ran on different models, identical when they did not, unknown when the route was inherited.' },
    conflicts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          where: { type: 'string' },
          raisedBy: { type: 'string' },
          missedBy: { type: 'string' },
        },
      },
    },
    reviews: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          angle: { type: 'string' },
          model: { type: 'string' },
          verdict: { type: 'string' },
          confidence: { type: 'string' },
          grounded: { type: 'string' },
          summary: { type: 'string' },
          findingCount: { type: 'integer' },
          findings: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                severity: { type: 'string' },
                what: { type: 'string' },
                where: { type: 'string' },
              },
            },
          },
          childId: { type: 'string' },
          ok: { type: 'boolean' },
          error: { type: 'string' },
        },
      },
    },
  },
  required: ['stepId', 'verdict', 'requiresRework', 'policy', 'reviews', 'conflicts', 'conflictCheck', 'modelDiversity'],
}

/** Validate one review angle. */
function angleProblem(angle, index) {
  const where = `angles[${index}]`
  if (angle === null || typeof angle !== 'object' || Array.isArray(angle)) return `${where} must be an object`
  if (firstString(angle.name) === '') return `${where}.name must be a non-empty string`
  if (firstString(angle.focus).length < 8) return `${where}.focus must state the concrete concern in at least 8 characters`
  if (!Array.isArray(angle.questions) || angle.questions.length === 0) return `${where}.questions must list at least one question`
  if (angle.questions.some(question => firstString(question) === '')) return `${where}.questions entries must be non-empty strings`
  return undefined
}

/** Validate the pair of angles on one step: two perspectives, one goal. */
function anglesProblem(angles) {
  if (!Array.isArray(angles) || angles.length !== 2) {
    return 'angles must contain exactly two entries: the same review goal seen from two different angles'
  }
  for (let index = 0; index < angles.length; index++) {
    const problem = angleProblem(angles[index], index)
    if (problem !== undefined) return problem
  }
  const [a, b] = angles
  if (firstString(a.name).toLowerCase() === firstString(b.name).toLowerCase()) {
    return 'angles[0].name and angles[1].name must differ'
  }
  if (firstString(a.focus).toLowerCase() === firstString(b.focus).toLowerCase()) {
    return 'angles[0].focus and angles[1].focus must differ'
  }
  return undefined
}

/** Validate one workstream declared by L0. */
function workstreamProblem(workstream, index) {
  const where = `workstreams[${index}]`
  if (workstream === null || typeof workstream !== 'object' || Array.isArray(workstream)) return `${where} must be an object`
  if (firstString(workstream.id) === '') return `${where}.id must be a non-empty slug`
  if (firstString(workstream.title) === '') return `${where}.title must be non-empty`
  if (firstString(workstream.brief) === '') return `${where}.brief must say what this workstream owns`
  return undefined
}

/** Validate one repair step declared by L1. */
function stepProblem(step, index) {
  const where = `steps[${index}]`
  if (step === null || typeof step !== 'object' || Array.isArray(step)) return `${where} must be an object`
  if (firstString(step.id) === '') return `${where}.id must be a non-empty slug`
  if (firstString(step.title) === '') return `${where}.title must be non-empty`
  if (firstString(step.brief) === '') return `${where}.brief must tell the executor what to produce`
  const angles = anglesProblem(step.angles)
  return angles === undefined ? undefined : `${where}.${angles}`
}

/** Normalize a reported location: separators unified, relative prefix dropped. */
function fileKey(where) {
  const head = firstString(where).split(/[:(]/)[0]
  return head.trim().toLowerCase().replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * Whether two reported locations name the same file.
 *
 * One reviewer may write an absolute path while the other writes the relative
 * one from the same copy; without suffix matching those read as two files and
 * a real disagreement turns into a false "both flagged it".
 */
function sameLocation(a, b) {
  const norm = value => firstString(value).toLowerCase().replace(/\\/g, '/').replace(/^\.\//, '')
  const left = norm(a)
  const right = norm(b)
  if (left === '' || right === '') return false
  if (left === right) return true
  const short = left.length <= right.length ? left : right
  const long = short === left ? right : left
  if (short.length < 4) return false
  return long.endsWith(`/${short}`)
}

/**
 * Locations one reviewer flagged and the other passed clean.
 *
 * The merge policy answers "did it pass". This answers what the policy cannot
 * see: two reviewers looked at the same file and disagreed in silence, because
 * the one that noticed nothing had no finding to merge.
 */
function findConflicts(reviews) {
  const conflicts = []
  const seen = new Set()
  if (reviews.length !== 2) return conflicts
  for (let index = 0; index < reviews.length; index++) {
    const own = reviews[index]
    const other = reviews[(index + 1) % reviews.length]
    if (own.ok !== true || other.ok !== true || other.verdict !== 'pass') continue
    const alsoFlagged = other.findings.map(finding => fileKey(finding.where)).filter(key => key !== '')
    for (const finding of own.findings) {
      if (finding.severity === 'minor') continue
      const key = fileKey(finding.where)
      if (key === '' || alsoFlagged.some(flagged => sameLocation(key, flagged))) continue
      const id = `${key}|${own.angle}|${other.angle}`
      if (seen.has(id)) continue
      seen.add(id)
      conflicts.push({ where: key, raisedBy: own.angle, missedBy: other.angle })
    }
  }
  return conflicts
}

/**
 * One verdict for a whole workstream.
 *
 * The last step must not decide it: a workstream whose earlier step failed and
 * whose later step passed would otherwise report status failed with verdict
 * pass, which reads as a contradiction to anyone scanning the table.
 */
function aggregateWorkstreamVerdict(steps) {
  const all = Array.isArray(steps) ? steps : []
  if (all.some(step => step.verdict === 'fail')) return 'fail'
  if (all.length > 0 && all.every(step => step.status === 'done' && step.verdict === 'pass')) return 'pass'
  const answered = all.map(step => firstString(step.verdict)).filter(value => value !== '')
  return answered.length === 0 ? '' : answered[answered.length - 1]
}

/** Merge reviewer outcomes under the configured policy. */
function mergeVerdict(reviews, policy) {
  const answered = reviews.filter(review => review.ok === true && typeof review.verdict === 'string')
  if (answered.length === 0) return 'inconclusive'
  if (policy === 'any-blocking') {
    const blocking = answered.some(review => review.severity === 'blocker')
    return blocking ? 'fail' : 'pass'
  }
  if (answered.some(review => review.verdict === 'fail')) return 'fail'
  if (answered.some(review => review.verdict === 'uncertain')) return 'disputed'
  if (answered.length !== reviews.length) return 'disputed'
  return answered.every(review => review.verdict === 'pass') ? 'pass' : 'disputed'
}

/** Coerce one structured verdict into a bounded review record. */
function normalizeVerdict(structured, maxFindings) {
  const value = structured !== null && typeof structured === 'object' ? structured : {}
  const rawVerdict = firstString(value.verdict).toLowerCase()
  let verdict = rawVerdict === 'pass' || rawVerdict === 'fail' || rawVerdict === 'uncertain' ? rawVerdict : undefined
  const grounded = firstString(value.grounded).toLowerCase()
  // A reviewer that admits it judged from memory cannot hand out a pass. The
  // downgrade is deterministic so laziness produces a dispute, never a green
  // light: there is no wording that turns this back into approval.
  if (verdict === 'pass' && grounded === 'unverified') verdict = 'uncertain'
  const findings = Array.isArray(value.findings)
    ? value.findings
      .filter(finding => finding !== null && typeof finding === 'object')
      .map(finding => ({
        severity: firstString(finding.severity).toLowerCase() || 'minor',
        what: clip(finding.what, 400),
        where: clip(finding.where, 200),
      }))
      .filter(finding => finding.what !== '')
    : []
  const severity = findings.some(finding => finding.severity === 'blocker')
    ? 'blocker'
    : findings.some(finding => finding.severity === 'major')
      ? 'major'
      : findings.length > 0 ? 'minor' : 'none'
  return {
    verdict,
    grounded,
    severity,
    confidence: firstString(value.confidence).toLowerCase() || 'medium',
    summary: clip(firstString(value.summary), 1_200),
    findings: findings.slice(0, maxFindings),
    findingCount: findings.length,
  }
}

/** Join the text blocks of a subagent output. */
function textOf(output) {
  const blocks = Array.isArray(output) ? output : []
  return blocks
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text')
    .map(block => (typeof block.text === 'string' ? block.text : ''))
    .join('\n')
}

/** Recover a JSON verdict from prose, when the child skipped the structured tool. */
function recoverJson(output) {
  const joined = textOf(output)
  if (joined.trim() === '') return undefined
  const fence = joined.match(/```(?:json)?\s*([\s\S]*?)```/)
  for (const candidate of [fence?.[1], joined]) {
    if (typeof candidate !== 'string') continue
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start < 0 || end <= start) continue
    try {
      const parsed = JSON.parse(candidate.slice(start, end + 1))
      if (parsed !== null && typeof parsed === 'object') return parsed
    } catch {
      // try the next candidate
    }
  }
  return undefined
}

/** Counting semaphore; subagent capacity rejects instead of queueing. */
function createLimiter(capacity) {
  let active = 0
  const waiting = []
  return {
    async run(operation) {
      if (active < capacity) active++
      else await new Promise(resolve => waiting.push(resolve))
      try {
        return await operation()
      } finally {
        const next = waiting.shift()
        if (next === undefined) active--
        else next()
      }
    },
  }
}

/** Resolve after `ms`, without depending on the optional timer service. */
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Race a promise against a deadline, clearing the timer either way. */
async function raceWithTimeout(promise, ms) {
  let timer
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => resolve({ timedOut: true }), ms)
  })
  try {
    return await Promise.race([promise.then(result => ({ result })), deadline])
  } finally {
    clearTimeout(timer)
  }
}

/** Whether a start failure is the pool refusing another active child. */
function isActivationLimit(error) {
  if (error === null || typeof error !== 'object') return /limit reached/i.test(String(error))
  return error.code === 'ACTIVATION_LIMIT_REACHED' || /limit reached/i.test(String(error.message ?? error))
}

/** Start a child, backing off while the tree is at its active-child limit. */
async function startWithRetry(operation, attempts = 3, baseDelayMs = 1_000) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await operation()
    } catch (error) {
      if (!isActivationLimit(error) || attempt === attempts - 1) throw error
      lastError = error
      await delay(baseDelayMs * (attempt + 1))
    }
  }
  throw lastError
}

/** Resolve the row config. */
function normalizeConfig(raw) {
  const config = raw === null || typeof raw !== 'object' ? {} : raw
  const routes = (value) => Array.isArray(value)
    ? value.map(normalizeRoute).filter(route => route !== undefined)
    : []
  return {
    subagentProvider: firstString(config.subagentProvider) || 'spawn',
    leadRoutes: routes(config.leadRoutes),
    reviewRoutes: routes(config.reviewRoutes),
    // Level-2 executors. Empty inherits the lead's model; naming a cheaper or
    // narrower model here is what lets the lowest tier run on the small one.
    executorRoutes: routes(config.executorRoutes),
    policy: firstString(config.policy) === 'any-blocking' ? 'any-blocking' : 'unanimous',
    // When true, the two reviewers must run on two different models; a shared
    // route collapses to 'identical' and the pair gate loses its cross-check.
    // Off by default because the two seats are already independent by angle.
    requireDistinctReviewers: config.requireDistinctReviewers === true,
    maxConcurrentWorkstreams: clampInt(config.maxConcurrentWorkstreams, 4, 1, 8),
    maxConcurrentReviewers: clampInt(config.maxConcurrentReviewers, 6, 1, 8),
    reviewTimeoutMs: clampInt(config.reviewTimeoutMs, 900_000, 10_000, 3_600_000),
    maxFindings: clampInt(config.maxFindings, 6, 1, 20),
    toolTimeoutMs: clampInt(config.toolTimeoutMs, 1_200_000, 10_000, 3_600_000),
    // Blocking dispatch is the default. An idle subagent is not reliably woken
    // by a settlement message or by sendMessage, so the lead cannot be trusted
    // to resume on its own; waiting inside the tool keeps the pipeline closed.
    asyncExecution: config.asyncExecution === true,
    executionTimeoutMs: clampInt(config.executionTimeoutMs, 1_800_000, 30_000, 7_200_000),
    // How many times one step may be dispatched without a pass before it is
    // parked as blocked. Without a cap a step that keeps failing loops forever.
    maxStepAttempts: clampInt(config.maxStepAttempts, 3, 1, 20),
    // How many times a child start is retried on the activation-limit error, and
    // the base delay the backoff multiplies by (delay = base * attempt).
    startRetryAttempts: clampInt(config.startRetryAttempts, 3, 1, 8),
    startRetryDelayMs: clampInt(config.startRetryDelayMs, 1_000, 100, 30_000),
    // Show the plan before any workstream starts and wait for the person.
    requirePlanApproval: config.requirePlanApproval === true,
    // How many sessions fleet_usage replays; a whole log per session is costly.
    usageMaxSessions: clampInt(config.usageMaxSessions, 40, 1, 200),
    // Per-model probe budget for fleet_check_models.
    probeTimeoutMs: clampInt(config.probeTimeoutMs, 60_000, 5_000, 300_000),
  }
}

/** Flatten a fleet for disk: Maps become arrays. */
function serializeFleet(fleet) {
  return {
    fleetId: fleet.fleetId,
    rootId: fleet.rootId,
    goal: fleet.goal,
    workstreams: [...fleet.workstreams.values()].map(workstream => ({
      ...workstream,
      steps: [...workstream.steps.values()],
    })),
  }
}

/** Rebuild the Maps a fleet uses in memory. */
function hydrateFleet(data) {
  const workstreams = new Map()
  for (const workstream of Array.isArray(data?.workstreams) ? data.workstreams : []) {
    const steps = new Map()
    for (const step of Array.isArray(workstream.steps) ? workstream.steps : []) steps.set(step.id, step)
    workstreams.set(workstream.id, { ...workstream, steps })
  }
  return {
    fleetId: firstString(data?.fleetId) || 'fleet-restored',
    rootId: firstString(data?.rootId) || '',
    goal: firstString(data?.goal),
    workstreams,
  }
}

/** Compose the L1 briefing. */
function workstreamPrompt({ goal, workstream }) {
  return `You are the level-1 lead of one workstream inside a larger task. You own the plan for this workstream, dispatch execution to level-2 subagents, and judge what comes back.

## Overall goal
${goal}

## Your workstream
Title: ${workstream.title}
${workstream.brief}

## How you work
1. Register your plan with \`work_plan\`: each step must be independently verifiable, must name the authoritative sources it is judged against (file:line, manual section or page, schematic sheet), and must carry exactly two review angles.
2. Dispatch a step with \`task_dispatch\`. It waits for the executor and returns the report in its result. There is no later message: never end your turn saying you are waiting for a report you already hold.
3. When \`task_dispatch\` returns, call \`pair_review\` with that step id and the returned report as \`summary\`. Two reviewers run in parallel on the same goal from your two angles.
4. \`fail\` means rework: revise the plan with \`work_plan\` (add or change steps) and dispatch again. \`disputed\` is yours to judge.
5. \`work_status\` shows your plan and where it stands, including after your turn ends and a result wakes you.

Do not edit files or run the work yourself. Your output is planning, dispatch, and judgement — the level-2 agents do the work. Keep your messages to the root short: a conclusion and what changed.`
}

/** Compose one reviewer's briefing. */
function reviewerPrompt({ goal, workstream, step, angle, subject, cwd, maxFindings }) {
  const questions = angle.questions.map((question, index) => `${index + 1}. ${question}`).join('\n')
  const list = (value, fallback) => (Array.isArray(value) && value.length > 0 ? value.map(item => `- ${item}`).join('\n') : fallback)
  const acceptance = list(step.acceptance, '- (none declared)')
  const files = list(step.files, '- (not declared; locate the relevant files yourself)')
  const sources = list(step.sources, '- (none declared — find the authority yourself, and say which one you used)')
  return `You are one of two independent reviewers. You cannot see the other reviewer and must not guess what they concluded.

## Shared review goal
${goal}
Workstream: ${workstream.title}

## The step under review
Title: ${step.title}
What the executor claims it did:
${subject.summary}
${subject.notes === '' ? '' : `\nAccepted trade-offs to respect:\n${subject.notes}\n`}
Acceptance criteria:
${acceptance}
Declared files:
${files}
Authoritative sources for this step:
${sources}

## Grounding — this is where the review gets its teeth
- Every claim the executor makes must point at a source: file and line, manual section or page, schematic sheet and net, or a command and its output. Take each citation and open it. A citation that does not say what the executor claims is at least a \`major\` finding.
- A claim that decides the outcome and carries no citation at all is at least \`major\`. "It normally works this way" is not evidence.
- If you did not open the source yourself, say so and set \`grounded\` accordingly. A \`pass\` with \`grounded: "unverified"\` is rejected automatically — it is not a pass.
- When the work contradicts something documented, quote the document rather than paraphrasing it.

## Your angle — only you cover this
Perspective: ${angle.name}
Focus: ${angle.focus}
Questions you must answer:
${questions}

## How to work
- Working directory: ${cwd === undefined ? '(the inherited one)' : cwd}
- Read whatever you need. Verify claims against the actual code, diff, or command output; the executor's summary is a claim, not evidence.
- Do not modify any file. This is a read-only review.
- When something cannot be established, say so and lower \`confidence\`. Never invent evidence.

## Output
Submit your conclusion through the \`structured_output\` tool:
{"verdict":"pass"|"fail"|"uncertain","confidence":"high"|"medium"|"low","grounded":"verified"|"partial"|"unverified","summary":"...","findings":[{"severity":"blocker"|"major"|"minor","what":"...","where":"..."}]}
Report at most ${maxFindings} findings, worst first. Return \`pass\` only when your angle found nothing that blocks the shared goal.`
}

/**
 * Install the three-level hierarchy.
 *
 * @param ctx - Host plugin context.
 * @param rawConfig - the row config, normalized here rather than by a schema.
 */
/** `a/b、c/d`: the models the subagent tier is allowed to choose. */
function routeListLabel(routes) {
  return routes.map(route => `${route.provider}/${route.model}`).join('、')
}
/** Collapse one value into a Markdown table cell. */
function markdownCell(value, max = 80) {
  const text = String(value ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * Render the whole ledger as one maintained document.
 *
 * The ledger is the source of truth and this is a projection: every state
 * change rewrites the file from scratch, so a re-run replaces its section
 * instead of appending a second copy.
 */
function renderLedgerMarkdown(fleet, now = new Date()) {
  const workstreams = [...fleet.workstreams.values()]
  const steps = workstreams.flatMap(workstream => [...workstream.steps.values()])
  const done = steps.filter(step => step.status === 'done').length
  const running = workstreams.filter(workstream => workstream.status === 'running').length
  const lines = []
  lines.push(`# ${markdownCell(fleet.goal || 'Fleet', 160)}`, '')
  lines.push('> 由 dsh-fleet 从台账整体生成：每次状态变化覆盖写入，不追加。手工修改会在下一次状态变化时被覆盖。', '')
  lines.push(`- fleet：\`${fleet.fleetId}\` · 根会话：\`${fleet.rootId}\` · 更新：${now.toISOString()}`)
  lines.push(`- 进度：${done}/${steps.length} 步完成 · ${running} 个工作流进行中`)
  lines.push('', '## 工作流', '', '| 工作流 | 状态 | 步骤 | 判定 | 备注 |', '|---|---|---|---|---|')
  for (const workstream of workstreams) {
    const own = [...workstream.steps.values()]
    const ownDone = own.filter(step => step.status === 'done').length
    lines.push(`| ${markdownCell(workstream.title)} (\`${workstream.id}\`) | ${markdownCell(workstream.status, 20)} | ${ownDone}/${own.length} | ${markdownCell(workstream.verdict || '—', 40)} | ${markdownCell(workstream.note || '—')} |`)
  }
  lines.push('', '## 明细', '')
  for (const workstream of workstreams) {
    lines.push(`### ${markdownCell(workstream.title, 120)} — ${markdownCell(workstream.status, 20)}`, '')
    const own = [...workstream.steps.values()]
    if (own.length > 0) {
      lines.push('| 步骤 | 状态 | 尝试 | 摘要 |', '|---|---|---|---|')
      for (const step of own) {
        lines.push(`| ${markdownCell(step.title)} (\`${step.id}\`) | ${markdownCell(step.status, 20)} | ${Number(step.attempts ?? 0)} | ${markdownCell(step.summary || '—', 140)} |`)
      }
      lines.push('')
    }
    const facts = [`冲突：${Number(workstream.conflicts ?? 0)}`]
    if (workstream.modelDiversity) facts.push(`模型多样性：${markdownCell(workstream.modelDiversity, 20)}`)
    if (workstream.conflictCheck) facts.push(`冲突核查：${markdownCell(workstream.conflictCheck, 20)}`)
    lines.push(facts.join(' · '), '')
  }
  return `${lines.join('\n').trimEnd()}\n`
}
/**
 * Rewrite `<dir>/index.md` from the fleet snapshots beside it.
 *
 * The per-fleet documents stay one file each; this index is the single place
 * that lists them, newest first, so a project with many runs still has one
 * entry point. It is rebuilt from the directory every time, so a deleted or
 * renamed snapshot cannot leave a stale row behind.
 */
async function rebuildIndex(dir) {
  let names = []
  try {
    names = await readdir(dir)
  } catch {
    return
  }
  const rows = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    let data
    try {
      data = JSON.parse(await readFile(join(dir, name), 'utf8'))
    } catch {
      continue
    }
    let info
    try {
      info = await stat(join(dir, name))
    } catch {
      continue
    }
    const workstreams = Array.isArray(data?.workstreams) ? data.workstreams : []
    const done = workstreams.filter(item => item?.status === 'done').length
    rows.push({
      name,
      doc: name.replace(/\.json$/, '.md'),
      goal: markdownCell(data?.goal || '(no goal)', 80),
      fleetId: String(data?.fleetId ?? ''),
      total: workstreams.length,
      done,
      updated: info.mtime,
    })
  }
  rows.sort((left, right) => right.updated - left.updated)
  const lines = ['# Fleet 台账索引', '',
    '> 由 dsh-fleet 生成：扫描本目录的快照按更新时间倒序。每个 fleet 的详情在它自己的 md 里，本文件只做入口。', '']
  if (rows.length === 0) lines.push('（还没有 fleet 记录）')
  else {
    lines.push('| 更新时间 | 目标 | 工作流 | 详情 |', '|---|---|---|---|')
    for (const row of rows.slice(0, 40)) {
      lines.push(`| ${new Date(row.updated).toISOString()} | ${row.goal} | ${row.done}/${row.total} 完成 | [\`${row.fleetId || row.name}\`](./${row.doc}) |`)
    }
    if (rows.length > 40) lines.push('', `（仅显示最近 40 条，共 ${rows.length} 条）`)
  }
  try {
    await writeFile(join(dir, 'index.md'), `${lines.join('\n').trimEnd()}\n`, 'utf8')
  } catch {
    // An index that cannot be written costs nothing; the detail files remain.
  }
}
function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  // Two independent semaphores: workstream-lead starts and reviewer starts each
  // have their own cap. Sharing one pool makes maxConcurrentWorkstreams a no-op
  // and lets heavyweight dispatch contention choke reviews (or the reverse).
  const workstreamLimiter = createLimiter(config.maxConcurrentWorkstreams)
  const reviewerLimiter = createLimiter(config.maxConcurrentReviewers)
  /** Every fleet in this Host process, keyed by root session id. */
  const fleets = new Map()
  /** Pinned snapshot directory per root session id. */
  const stateDirs = new Map()
  /** Per-file write chain, so snapshots land in the order they were taken. */
  const writeQueues = new Map()
  let sequence = 0

  /** Which level an Agent runs at; -1 means "no plugin tools". */
  function levelOf(agent) {
    if (agent === undefined || agent === null) return -1
    const depth = agent.session?.header?.delegationDepth
    if (typeof depth === 'number' && Number.isFinite(depth)) return depth
    // A session restored without a recorded depth: the tree root is known by
    // identity, an L1 by the dispatch record this plugin wrote.
    try {
      if (ctx.subagents.rootOf(agent).id === agent.id) return 0
    } catch {
      // Fall through to the dispatch record.
    }
    for (const fleet of fleets.values()) {
      for (const workstream of fleet.workstreams.values()) {
        if (workstream.childId === agent.id) return 1
      }
    }
    return -1
  }

  /** Root id of an Agent's tree, or its own id when the tree is unavailable. */
  function rootKeyOf(agent) {
    try {
      return ctx.subagents.rootOf(agent).id
    } catch {
      // A restored child whose ancestor chain is gone falls back to its own id.
      // That can mis-map one L1 dispatch record to itself, so callers that
      // require the true root (fleetFor, status) must not rely on this fallback
      // for a value they will then round-trip back to rootOf.
      return agent.id
    }
  }

  /** Directory where this tree's fleet state is kept between restarts. */
  function stateDirOf(agent) {
    const key = rootKeyOf(agent)
    const cached = stateDirs.get(key)
    if (cached !== undefined) return cached
    let target = agent
    try {
      target = ctx.subagents.rootOf(agent)
    } catch {
      // The caller may already be the root, or the tree may be gone.
    }
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory === undefined) return undefined
    let dir
    try {
      dir = join(workingDirectory.get(target.session), '.dsh', 'fleet')
    } catch {
      return undefined
    }
    // Pin the directory on first use: layout_init moves the session working
    // directory, and a moving snapshot file splits one fleet across two paths.
    stateDirs.set(key, dir)
    return dir
  }

  /**
   * Write the fleet snapshot. Best effort: a failed write costs a restart.
   *
   * Writes are serialised per file, so a slower older snapshot can never land
   * after a newer one and roll the ledger back.
   */
  function persist(agent, fleet) {
    const dir = stateDirOf(agent)
    if (dir === undefined) return Promise.resolve()
    const path = join(dir, `${fleet.rootId}.json`)
    const docPath = join(dir, `${fleet.rootId}.md`)
    const body = JSON.stringify(serializeFleet(fleet), null, 2)
    const doc = renderLedgerMarkdown(fleet)
    const previous = writeQueues.get(path) ?? Promise.resolve()
    const next = previous
      .then(() => mkdir(dir, { recursive: true }))
      .then(() => Promise.all([
        writeFile(path, body, 'utf8'),
        writeFile(docPath, doc, 'utf8'),
      ]))
      .then(() => rebuildIndex(dir))
      .catch(() => {})
    writeQueues.set(path, next)
    return next
  }

  /** Read a fleet snapshot written by an earlier Host process. */
  async function restore(agent, key) {
    const dir = stateDirOf(agent)
    if (dir === undefined) return undefined
    try {
      const raw = await readFile(join(dir, `${key}.json`), 'utf8')
      return hydrateFleet(JSON.parse(raw))
    } catch {
      return undefined
    }
  }

  /** The fleet owned by an Agent's tree: from memory, from disk, or new. */
  async function fleetFor(agent) {
    const key = rootKeyOf(agent)
    let fleet = fleets.get(key)
    if (fleet === undefined) fleet = await restore(agent, key)
    if (fleet === undefined) {
      sequence += 1
      fleet = { fleetId: `fleet-${sequence}`, rootId: key, goal: '', workstreams: new Map() }
    }
    fleets.set(key, fleet)
    return fleet
  }

  /** The workstream owned by this L1 agent. */
  async function workstreamOf(agent) {
    const fleet = await fleetFor(agent)
    for (const workstream of fleet.workstreams.values()) {
      if (workstream.childId === agent.id) return { fleet, workstream }
    }
    return undefined
  }

  /** Current working directory of an Agent, when the seam exists. */
  function cwdOf(agent) {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory === undefined || agent === undefined) return undefined
    try {
      return workingDirectory.get(agent.session)
    } catch {
      return undefined
    }
  }

  /** Model route for one child, or undefined to inherit the caller's. */
  function routeFor(routes, index) {
    if (routes.length === 0) return undefined
    return routes[index % routes.length]
  }

  /** Mark a workstream's bookkeeping after any change. */
  function touch(workstream, status) {
    if (status !== undefined) workstream.status = status
    workstream.updatedAt = Date.now()
  }

  // ---------------------------------------------------------------- L0 tools

  const fleetPlan = {
    name: 'fleet_plan',
    description: 'Register the top-level split of the work into workstreams, one per independent area of the problem. Each workstream becomes a level-1 subagent with its own plan and its own executors. Call it before dispatching anything.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        goal: { type: 'string', description: 'The outcome the person asked for, in one or two sentences. Every workstream inherits it.' },
        workstreams: {
          type: 'array',
          description: 'Independent areas of work. Split by what can progress in parallel without touching the same files, not by discipline.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string', description: 'Short stable slug, used later by fleet_dispatch.' },
              title: { type: 'string' },
              brief: { type: 'string', description: 'What this workstream owns, including what it must not touch.' },
            },
            required: ['id', 'title', 'brief'],
          },
        },
      },
      required: ['goal', 'workstreams'],
    },
    output: {
      schema: FLEET_PLAN_SCHEMA,
      render: (_args, value) => text(JSON.stringify(value)),
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('fleet_plan requires a calling agent')
      if (levelOf(exec.agent) !== 0) throw new Error('fleet_plan is a root-session tool')
      const input = args !== null && typeof args === 'object' ? args : {}
      const goal = firstString(input.goal)
      if (goal === '') throw new Error('fleet_plan requires a non-empty goal')
      const workstreams = Array.isArray(input.workstreams) ? input.workstreams : []
      if (workstreams.length === 0) throw new Error('fleet_plan requires at least one workstream')

      const seen = new Set()
      for (let index = 0; index < workstreams.length; index++) {
        const problem = workstreamProblem(workstreams[index], index)
        if (problem !== undefined) throw new Error(`fleet_plan: ${problem}`)
        const id = firstString(workstreams[index].id)
        if (seen.has(id)) throw new Error(`fleet_plan: duplicate workstream id "${id}"`)
        seen.add(id)
      }

      if (config.requirePlanApproval) {
        const listing = workstreams
          .map(item => `- ${firstString(item.id)}: ${firstString(item.title)}`)
          .join('\n')
        const approved = await askPerson(exec, {
          reason: `${workstreams.length} workstream(s):\n${listing}`,
          displayReason: {
            en: `Start ${workstreams.length} workstream(s)?`,
            'zh-CN': `按 ${workstreams.length} 个工作流开工？`,
          },
          question: `按这 ${workstreams.length} 个工作流开工？`,
          options: ['开工', '取消'],
        })
        if (!approved) throw new Error('fleet_plan: the plan was not approved, so nothing was registered and nothing will be dispatched')
      }

      const fleet = await fleetFor(exec.agent)
      fleet.goal = goal
      for (const item of workstreams) {
        const id = firstString(item.id)
        const existing = fleet.workstreams.get(id)
        fleet.workstreams.set(id, {
          id,
          title: firstString(item.title),
          brief: firstString(item.brief),
          childId: existing === undefined ? '' : existing.childId,
          status: existing === undefined ? 'planned' : existing.status,
          note: existing === undefined ? '' : existing.note,
          verdict: existing === undefined ? '' : existing.verdict,
          updatedAt: Date.now(),
          steps: existing === undefined ? new Map() : existing.steps,
        })
      }

      await persist(exec.agent, fleet)
      return {
        fleetId: fleet.fleetId,
        goal: fleet.goal,
        total: fleet.workstreams.size,
        workstreams: [...fleet.workstreams.values()].map(item => ({ id: item.id, title: item.title })),
        note: 'Dispatch each workstream with fleet_dispatch. Split only what can truly progress in parallel; a small fix belongs in one workstream.',
      }
    },
  }

  const fleetDispatch = {
    name: 'fleet_dispatch',
    description: 'Start the level-1 lead for one workstream. It runs asynchronously and reports back when it is finished or blocked; use fleet_status for progress in between. Re-dispatching a workstream that is still running requires force.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workstreamId: { type: 'string', description: 'The id registered by fleet_plan.' },
        workdir: { type: 'string', description: 'Working directory for the lead, such as an isolated copy created by layout_isolate. Omitted inherits the root session\'s directory.' },
        force: { type: 'boolean', description: 'Replace a workstream that is already running. Use it only after the previous lead failed or stalled.' },
      },
      required: ['workstreamId'],
    },
    output: {
      schema: FLEET_DISPATCH_SCHEMA,
      render: (_args, value) => text(JSON.stringify(value)),
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('fleet_dispatch requires a calling agent')
      if (levelOf(exec.agent) !== 0) throw new Error('fleet_dispatch is a root-session tool')
      if (!modelsConfirmed) {
        throw new Error(`fleet_dispatch: 本会话还没确认模型${lastProbeSummary === '' ? '' : `（上次探测：${lastProbeSummary}）`}。批量任务走 fleet 前先调用 fleet_check_models，探测并把 lead / executor / reviewer 的模型定下来，再派活。`)
      }
      const input = args !== null && typeof args === 'object' ? args : {}
      const workstreamId = firstString(input.workstreamId)
      const fleet = await fleetFor(exec.agent)
      if (fleet.workstreams.size === 0) throw new Error('fleet_dispatch: no plan yet. Call fleet_plan first.')
      const workstream = fleet.workstreams.get(workstreamId)
      if (workstream === undefined) {
        throw new Error(`fleet_dispatch: unknown workstream "${workstreamId}". Registered: ${[...fleet.workstreams.keys()].join(', ')}`)
      }
      const running = workstream.childId !== '' && workstream.status === 'running'
      if (running && input.force !== true) {
        throw new Error(`fleet_dispatch: "${workstreamId}" is already running as ${workstream.childId}. Pass force:true only if it stalled.`)
      }

      const route = routeFor(config.leadRoutes, [...fleet.workstreams.keys()].indexOf(workstreamId))
      const routeLabel = route === undefined ? 'inherited' : `${route.provider}/${route.model}`
      const workdir = firstString(input.workdir)
      let started
      try {
        started = await workstreamLimiter.run(() => startWithRetry(() => ctx.subagents.startActivation({
          provider: config.subagentProvider,
          label: childLabel(ctx, exec.agent, `${workstream.title}`),
          prompt: text(workstreamPrompt({ goal: fleet.goal, workstream })),
          parent: exec.agent,
          signal: exec.signal,
          delivery: 'parent',
          ...(workdir === '' ? {} : { cwd: workdir }),
          ...(route === undefined ? {} : { agentOptions: { provider: route.provider, model: route.model } }),
        }), config.startRetryAttempts, config.startRetryDelayMs))
      } catch (error) {
        touch(workstream, 'blocked')
        workstream.note = clip(`dispatch failed: ${String(error)}`, 300)
        throw new Error(`fleet_dispatch: could not start "${workstreamId}": ${String(error)}`)
      }

      workstream.childId = String(started.childId)
      nameChild(ctx, started.childId, exec.agent, workstream.title)
      touch(workstream, 'running')
      workstream.note = ''
      await persist(exec.agent, fleet)
      return {
        workstreamId,
        childId: workstream.childId,
        model: routeLabel,
        note: 'The lead runs in the background. Its result arrives as a message; ask fleet_status for progress meanwhile.',
      }
    },
  }

  const fleetStop = {
    name: 'fleet_stop',
    description: 'Stop one workstream now: interrupt its lead and park it as blocked so nothing more is dispatched under it. Use it when the direction is wrong or it is burning time, not to pause briefly.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        workstreamId: { type: 'string' },
        reason: { type: 'string', description: 'Why it is stopped. This is what the person reads in the status table.' },
      },
      required: ['workstreamId'],
    },
    output: {
      schema: FLEET_STOP_SCHEMA,
      render: (_args, value) => text(JSON.stringify(value)),
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('fleet_stop requires a calling agent')
      if (levelOf(exec.agent) !== 0) throw new Error('fleet_stop is a root-session tool')
      const input = args !== null && typeof args === 'object' ? args : {}
      const workstreamId = firstString(input.workstreamId)
      const fleet = await fleetFor(exec.agent)
      const workstream = fleet.workstreams.get(workstreamId)
      if (workstream === undefined) {
        throw new Error(`fleet_stop: unknown workstream "${workstreamId}". Registered: ${[...fleet.workstreams.keys()].join(', ') || '(none)'}`)
      }

      let interrupted = false
      if (workstream.childId !== '') {
        try {
          ctx.subagents.interrupt(workstream.childId, { kind: 'ancestor', agent: exec.agent })
          interrupted = true
        } catch {
          interrupted = false
        }
      }
      workstream.status = 'blocked'
      workstream.note = clip(firstString(input.reason) || 'stopped by the root session', 300)
      workstream.updatedAt = Date.now()
      await persist(exec.agent, fleet)
      return {
        workstreamId,
        interrupted,
        note: interrupted
          ? 'Interrupted. Its unfinished work stays in its own session; nothing new will be dispatched under it.'
          : 'Parked. Its lead was already idle or gone, so there was nothing to interrupt.',
      }
    },
  }

  /**
   * Follow an executor to completion, record its report, then wake its lead.
   *
   * Settlement delivery alone leaves an idle parent parked: nothing starts a
   * turn for it. So the report is written into the ledger first, and only then
   * the lead is started with an explicit message. If the wake fails, the report
   * is still on disk for `work_status`.
   */
  async function watchExecutor(leadAgent, fleet, workstream, step, started) {
    let result
    let failure
    try {
      result = await started.result
    } catch (error) {
      failure = error
    }

    const stopped = failure !== undefined || result === undefined || result.stopReason !== 'completed'
    const report = result === undefined ? '' : textOf(result.output)
    // A step already advanced by a review keeps its newer status: the watcher
    // only records a result for a step that is still marked running.
    if (step.status !== 'running') return { woke: false, wakeError: 'step already advanced' }
    const summaryText = failure !== undefined
      ? `executor failed: ${String(failure)}`
      : stopped
        ? `executor stopped: ${result.stopReason}${report === '' ? '' : '\n' + report}`
        : report
    step.summaryTruncated = summaryText.length > SUMMARY_LIMIT
    step.status = stopped ? 'failed' : 'executed'
    step.summary = clip(summaryText, SUMMARY_LIMIT)
    touch(workstream, 'running')
    await persist(leadAgent, fleet)

    let submitter
    try {
      submitter = ctx.subagents.rootOf(leadAgent)
    } catch {
      submitter = undefined
    }
    if (submitter === undefined) return { woke: false, wakeError: 'no live root to send from' }

    const instruction = stopped
      ? `执行者「${step.title}」（step ${step.id}）没有正常完成，状态已记为 ${step.status}。\n\n${step.summary}\n\n请判断：改 brief 后重派，或把阻塞上报根会话。`
      : `执行者「${step.title}」（step ${step.id}）已完成，报告如下：\n\n${clip(report, 1_500)}\n\n请调用 pair_review({ stepId: "${step.id}", summary: "<上面的报告>" }) 做双审。`
    try {
      await ctx.subagents.sendMessage(submitter, leadAgent.id, text(instruction), {
        signal: new AbortController().signal,
      })
      return { woke: true, wakeError: '' }
    } catch (error) {
      // Never swallow this: a silent wake failure is what hid the defect for
      // two rounds while the ledger looked healthy.
      const wakeError = clip(String(error), 300)
      step.note = clip(`wake failed: ${wakeError}`, 300)
      await persist(leadAgent, fleet)
      return { woke: false, wakeError }
    }
  }

  /** Ask the person to approve one action; throws when nobody can be asked. */
  async function askPerson(exec, { reason, displayReason, question, options }) {
    const approval = ctx.get('approval')
    if (approval !== undefined) {
      try {
        const outcome = await approval.request({
          agent: exec.agent,
          toolName: 'fleet',
          reason,
          displayReason,
          signal: exec.signal,
        })
        if (outcome === 'allowed-once') return true
        // A non-grant may only mean this profile never asks; the question seam
        // below is still a human gate, so fall through instead of refusing.
      } catch {
        // Fall through to the question seam.
      }
    }
    const questions = ctx.get('userQuestions')
    if (questions !== undefined) {
      try {
        const answer = await questions.ask({
          agent: exec.agent,
          signal: exec.signal,
          questions: [{
            id: 'confirm',
            header: '确认',
            question,
            detail: reason,
            options: options.map(label => ({ label })),
            intent: { kind: 'approval', approve: options[0], reject: options[options.length - 1] },
          }],
        })
        const selected = answer?.answers?.[0]?.selected ?? []
        return selected.includes(options[0])
      } catch {
        // Fall through to the closed failure below.
      }
    }
    throw new Error('fleet: cannot reach the person to confirm this action')
  }

  /** Every session the fleet ever started, with the role it played. */
  function sessionRoles(fleet) {
    const roles = new Map()
    // The root session is 'root' too: its own conversation tokens are real work
    // (planning, asks, reporting) and are counted per role, so a 'root' row that
    // dwarfs 'lead' is normal dialogue cost, not a mislabeled executor.
    roles.set(fleet.rootId, 'root')
    for (const workstream of fleet.workstreams.values()) {
      if (workstream.childId !== '') roles.set(workstream.childId, 'lead')
      for (const step of workstream.steps.values()) {
        if (step.childId !== '') roles.set(step.childId, 'executor')
        for (const review of Array.isArray(step.reviews) ? step.reviews : []) {
          if (firstString(review.childId) !== '') roles.set(review.childId, 'reviewer')
        }
      }
    }
    return roles
  }

  const fleetUsage = {
    name: 'fleet_usage',
    description: 'Report tokens spent per model and per role across every session this fleet started, including finished ones. Use it to check whether the expensive model is really only planning and talking.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: USAGE_SCHEMA,
      render: (_args, value) => text(JSON.stringify(value)),
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      if (exec.agent === undefined) throw new Error('fleet_usage requires a calling agent')
      if (levelOf(exec.agent) !== 0) throw new Error('fleet_usage is a root-session tool')
      const fleet = await fleetFor(exec.agent)
      const sessionQuery = ctx.get('sessionQuery')
      if (sessionQuery === undefined) {
        throw new Error('fleet_usage requires the sessionQuery service, which this profile does not provide')
      }

      const roles = sessionRoles(fleet)
      const ids = [...roles.keys()].slice(0, config.usageMaxSessions)
      const byModel = new Map()
      const byRole = new Map()
      /** Which models actually served each role; this is how routing is checked. */
      const roleModels = new Map()
      let scanned = 0

      for (const id of ids) {
        let snapshot
        try {
          snapshot = await sessionQuery.readSession(id)
        } catch {
          continue
        }
        scanned += 1
        const role = roles.get(id)
        let roleTotal = 0
        for (const event of Array.isArray(snapshot?.events) ? snapshot.events : []) {
          if (event?.type !== 'assistant/message') continue
          const usage = event.data?.usage
          if (usage === undefined) continue
          const source = event.data?.message?.source ?? {}
          const model = `${firstString(source.provider) || '?'}/${firstString(source.model) || '?'}`
          const served = roleModels.get(role) ?? new Set()
          served.add(model)
          roleModels.set(role, served)
          const total = Math.round(usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)))
          const row = byModel.get(model) ?? { model, calls: 0, inputTokens: 0, outputTokens: 0, cacheTokens: 0, total: 0 }
          row.calls += 1
          row.inputTokens += Math.round(usage.inputTokens ?? 0)
          row.outputTokens += Math.round(usage.outputTokens ?? 0)
          // `totalTokens` counts cached prompt tokens too, which is why it can
          // dwarf input plus output on a cached conversation.
          row.cacheTokens += Math.round((usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))
          row.total += total
          byModel.set(model, row)
          roleTotal += total
        }
        const roleRow = byRole.get(role) ?? { role, sessions: 0, total: 0 }
        roleRow.sessions += 1
        roleRow.total += roleTotal
        byRole.set(role, roleRow)
      }

      const models = [...byModel.values()].sort((a, b) => b.total - a.total)
      const sortedRoles = [...byRole.values()]
        .map(row => ({ ...row, models: [...(roleModels.get(row.role) ?? [])].sort().join(' + ') }))
        .sort((a, b) => b.total - a.total)
      const total = models.reduce((sum, row) => sum + row.total, 0)
      return {
        summary: `${scanned} session(s), ${total} tokens`,
        sessions: scanned,
        models,
        roles: sortedRoles,
        note: scanned < ids.length
          ? `${ids.length - scanned} session(s) could not be read and are missing from the totals.`
          : 'total includes cached prompt tokens, so it can exceed input plus output. Totals cover every session this fleet recorded, live or finished.',
      }
    },
  }

  /**
   * Probe one model with a minimal real request.
   *
   * The authorization list alone cannot catch a gateway that answers 404 or
   * reports no channel, which is exactly how an entry model may fail in
   * practice, so a real child is started and asked for one word.
   */
  async function probeModel(exec, route) {
    const started = Date.now()
    let child
    try {
      child = await startWithRetry(() => ctx.subagents.startActivation({
        provider: config.subagentProvider,
        label: `probe:${route.model}`,
        prompt: text('Reply with exactly: ok'),
        parent: exec.agent,
        signal: exec.signal,
        delivery: 'caller',
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: { reply: { type: 'string' } },
          required: ['reply'],
        },
        agentOptions: { provider: route.provider, model: route.model },
      }))
    } catch (error) {
      // A start failure is a routing/authorization error, not a probe answer:
      // keep the message so the table distinguishes quota, 404, or limit.
      const detail = error === null || typeof error !== 'object' ? String(error) : (error.message ?? String(error))
      return { model: `${route.provider}/${route.model}`, authorized: false, probe: clip(`error: ${String(error)}`, 200), latencyMs: Date.now() - started, error: clip(detail, 200) }
    }
    try {
      const raced = await raceWithTimeout(child.result, config.probeTimeoutMs)
      if (raced.timedOut === true) {
        ctx.subagents.interrupt(child.childId, { kind: 'ancestor', agent: exec.agent })
        // A timeout is not "the model is down": the probe never got an answer.
        // Mark it separately so the reader does not read a startup failure into
        // a model that is merely slow under contention.
        return { model: `${route.provider}/${route.model}`, authorized: true, probe: `timeout after ${config.probeTimeoutMs}ms`, latencyMs: Date.now() - started }
      }
      const result = raced.result
      if (result === undefined || result.stopReason !== 'completed') {
        const detail = result === undefined ? '' : textOf(result.output)
        return {
          model: `${route.provider}/${route.model}`,
          authorized: true,
          // `stopped:` carries the terminal reason (quota/error/limit) rather than
          // collapsing every non-completion into a flat "error".
          probe: clip(`stopped: ${result?.stopReason ?? 'no result'}${detail === '' ? '' : '\n' + detail}`, 300),
          latencyMs: Date.now() - started,
        }
      }
      return { model: `${route.provider}/${route.model}`, authorized: true, probe: 'ok', latencyMs: Date.now() - started }
    } finally {
      try {
        await child.dispose()
      } catch {
        // Teardown failure must not mask the probe verdict.
      }
    }
  }

  /**
   * Ask the person to assign one role to one of the probed models.
   *
   * Returns '' when the person skipped the question, which keeps whatever the
   * static configuration already says for that role.
   */
  async function chooseRole(exec, role, candidates, current) {
    const questions = ctx.get('userQuestions')
    if (questions === undefined) return ''
    const options = candidates
      .filter(candidate => candidate.probe === 'ok')
      .map(candidate => ({ label: candidate.model, description: `probe ok in ${candidate.latencyMs}ms` }))
    if (options.length === 0) return ''
    options.push({ label: '(保持配置不变)', description: current === '' ? 'keep the configured route' : `keep ${current}` })
    try {
      const answer = await questions.ask({
        agent: exec.agent,
        signal: exec.signal,
        questions: [{
          id: `route-${role}`,
          header: '模型选择',
          question: `${role} 用哪个模型？`,
          detail: '来自 fleet_check_models 的真探针结果，只有 probe=ok 的模型在列。',
          options,
        }],
      })
      const chosen = answer?.answers?.[0]?.selected?.[0] ?? ''
      if (chosen === '' || chosen.startsWith('(')) return ''
      const [provider, ...rest] = chosen.split('/')
      const model = rest.join('/')
      return provider !== '' && model !== '' ? { provider, model } : ''
    } catch {
      return ''
    }
  }

  const fleetCheckModels = {
    name: 'fleet_check_models',
    description: 'Probe which models can actually serve subagents right now, then ask the person to assign one to each tier (lead, executor, reviewer). The probes are real requests: an authorization list alone misses gateway 404s and quota errors. Assignments apply to this fleet in memory and do not change the static configuration.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        probe: { type: 'boolean', description: 'Send a minimal real request per model. Defaults to true; set false to only list the authorized models without probing.' },
      },
    },
    output: {
      schema: CHECK_SCHEMA,
      // The per-model table is the point of this tool: a bare count hides why a
      // model failed, which is exactly what the probe exists to expose.
      render: (_args, value) => text([
        value.summary,
        ...value.candidates.map(candidate =>
          `${candidate.model}  probe=${candidate.probe}${candidate.latencyMs ? `  ${candidate.latencyMs}ms` : ''}`),
        `applied: lead=${value.applied.lead} executor=${value.applied.executor} reviewerA=${value.applied.reviewerA ?? value.applied.reviewer} reviewerB=${value.applied.reviewerB ?? value.applied.reviewer}`,
        value.note,
      ].join('\n')),
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('fleet_check_models requires a calling agent')
      if (levelOf(exec.agent) !== 0) throw new Error('fleet_check_models is a root-session tool')
      const input = args !== null && typeof args === 'object' ? args : {}
      const probe = input.probe !== false

      // The session's authorized model list is the candidate set, merged with
      // everything the profile allows: probing every configured model is the
      // point, because an unavailable one is what this tool exists to expose.
      const models = list_subagent_models_like(exec)
      if (models.length === 0) {
        throw new Error('fleet_check_models: no models are authorized for subagents in this session. Add them under Plugins → Subagent first.')
      }

      const candidates = []
      // Probe with a small concurrency instead of Promise.all: three child
      // activations at once can trip the activation limit or rate-limit one
      // model right as another succeeds, which then looks like "the model is
      // down" when it is really startup contention.
      const probeLimiter = createLimiter(2)
      await Promise.all(models.map(route => probeLimiter.run(async () => {
        if (!probe) {
          candidates.push({ model: `${route.provider}/${route.model}`, authorized: true, probe: 'not probed', latencyMs: 0 })
          return
        }
        candidates.push(await probeModel(exec, route))
      })))
      candidates.sort((a, b) => (a.probe === 'ok' ? 0 : 1) - (b.probe === 'ok' ? 0 : 1))

      const healthy = candidates.filter(candidate => candidate.probe === 'ok').map(candidate => candidate.model)
      const allowed = routeListLabel(models)
      const summary = probe
        ? `${healthy.length}/${candidates.length} model(s) answered a real probe · 子代理可选：${allowed}`
        : `${candidates.length} authorized model(s), not probed · 子代理可选：${allowed}`
      lastProbeSummary = summary

      const current = {
        lead: config.leadRoutes.length > 0 ? `${config.leadRoutes[0].provider}/${config.leadRoutes[0].model}` : '',
        executor: config.executorRoutes.length > 0 ? `${config.executorRoutes[0].provider}/${config.executorRoutes[0].model}` : '',
        reviewer: config.reviewRoutes.length > 0 ? `${config.reviewRoutes[0].provider}/${config.reviewRoutes[0].model}` : '',
      }
      const applied = {
        lead: current.lead,
        executor: current.executor,
        // Always present so output satisfies CHECK_SCHEMA.applied.required
        // (['lead','executor','reviewer']) even when healthy.length === 0.
        reviewer: current.reviewer,
        reviewerA: current.reviewer,
        reviewerB: current.reviewer,
      }
      if (probe && healthy.length > 0) {
        const picks = await Promise.all([
          chooseRole(exec, '一级负责人 lead', candidates, current.lead),
          chooseRole(exec, '二级执行者 executor', candidates, current.executor),
          // Two reviewers on two different models is the whole point of the
          // pair gate, so each reviewer seat is assigned separately.
          chooseRole(exec, '审核员A（角度一）', candidates, current.reviewer),
          chooseRole(exec, '审核员B（角度二）', candidates, current.reviewer),
        ])
        if (picks[0] !== undefined) { config.leadRoutes = [picks[0]]; applied.lead = `${picks[0].provider}/${picks[0].model}` }
        if (picks[1] !== undefined) { config.executorRoutes = [picks[1]]; applied.executor = `${picks[1].provider}/${picks[1].model}` }
        const seatA = picks[2] ?? picks[3]
        const seatB = picks[3] ?? picks[2]
        if (seatA !== undefined) { config.reviewRoutes[0] = seatA; applied.reviewerA = `${seatA.provider}/${seatA.model}` }
        if (seatB !== undefined) { config.reviewRoutes[1] = seatB; applied.reviewerB = `${seatB.provider}/${seatB.model}` }
        modelsConfirmed = true
        applied.reviewer = applied.reviewerA === applied.reviewerB
          ? applied.reviewerA
          : `${applied.reviewerA} + ${applied.reviewerB}`
      }

      return {
        summary,
        candidates,
        applied,
        note: probe
          ? healthy.length === 0
            ? 'Every probe failed: no route can serve a subagent right now, so dispatch stays blocked. Fix the provider, then run this tool again.'
            : 'Assignments apply to this fleet in memory and reset on Host restart; the static configuration is unchanged.'
          : 'Not probed: pass probe:true (default) to send a real request per model.',
      }
    },
  }

  /**
   * Read the allowed-models list off the model-selection service.
   *
   * `SubagentModelSelectionConfig` stores it as a cordis Volatile on
   * `config.allowedModels`, not as a plain array and not via `authorizedModels`
   * (that method does not exist on the real service — only on test doubles).
   * A Volatile is exposed as either a thunk or an object with `.get()`.
   */
  function readAllowedModels(selection) {
    if (selection === undefined || selection === null) return undefined
    const raw = selection.config?.allowedModels
    if (typeof raw === 'function') return raw()
    if (raw !== null && typeof raw === 'object' && typeof raw.get === 'function') return raw.get()
    if (Array.isArray(raw)) return raw
    return undefined
  }

  /**
   * Enumerate the models this session may hand to subagents.
   *
   * The session's authorization list is the primary source, but it can be
   * narrower than what the person configured (a session started before models
   * were added). The profile's allowed list is merged in so every configured
   * model is at least probed — an unavailable one is exactly what the probe
   * exists to expose.
   */
  function list_subagent_models_like(agent) {
    const seen = new Map()
    const add = route => {
      const normalized = normalizeRoute(route)
      if (normalized !== undefined) seen.set(`${normalized.provider}/${normalized.model}`, normalized)
    }
    const selection = ctx.get('subagentModelSelection')
    if (selection !== undefined) {
      // config.allowedModels (a Volatile) is the ground truth for what the
      // settings page allows. Prefer it over the session projection, which can
      // be narrower on older sessions.
      const configured = readAllowedModels(selection)
      if (Array.isArray(configured)) configured.forEach(add)
      try {
        const listed = typeof selection.authorizedModels === 'function'
          ? selection.authorizedModels(agent)
          : undefined
        if (Array.isArray(listed)) listed.forEach(add)
      } catch {
        // Fall through to the configured routes below.
      }
    }
    const settings = ctx.get('settings')
    if (settings !== undefined) {
      try {
        const allowed = settings.get?.('subagent-model-selection-settings')?.config?.allowedModels
          ?? settings.get?.('subagent-model-selection-settings')?.allowedModels
        if (Array.isArray(allowed)) allowed.forEach(add)
      } catch {
        // The settings shape is not guaranteed across versions.
      }
    }
    for (const group of [config.leadRoutes, config.executorRoutes, config.reviewRoutes]) {
      group.forEach(add)
    }
    return [...seen.values()]
  }

  const fleetStatus = {
    name: 'fleet_status',
    description: 'Report progress across every workstream and its steps. Aggregated from the plugin ledger plus subagent activity, so it costs no model call. Use it whenever the person asks how it is going, and before reporting the work as finished.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: FLEET_STATUS_SCHEMA,
      render: (_args, value) => text(JSON.stringify(value)),
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      if (exec.agent === undefined) throw new Error('fleet_status requires a calling agent')
      if (levelOf(exec.agent) !== 0) throw new Error('fleet_status is a root-session tool')
      const fleet = await fleetFor(exec.agent)
      if (fleet.workstreams.size === 0) throw new Error('fleet_status: no plan yet. Call fleet_plan first.')

      let activity = new Map()
      let listed = false
      try {
        const children = await ctx.subagents.listDescendants(rootKeyOf(exec.agent))
        activity = new Map(children.map(entry => [entry.id, entry.activity]))
        listed = true
      } catch {
        activity = new Map()
      }

      const rows = [...fleet.workstreams.values()].map(workstream => {
        const steps = [...workstream.steps.values()]
        const done = steps.filter(step => step.status === 'done').length
        const failed = steps.filter(step => step.status === 'failed').length
        const awaiting = steps.filter(step => step.status === 'executed').length
        const next = steps.find(step => step.status === 'running' || step.status === 'planned')
        const verdicts = steps.map(step => step.verdict).filter(value => value !== '')
        const conflicts = steps.reduce((sum, item) => sum + (Array.isArray(item.conflicts) ? item.conflicts.length : 0), 0)
        // "No conflicts" only means something when every review completed.
        const conflictCheck = steps.length === 0
          ? 'none'
          : steps.every(item => firstString(item.conflictCheck) === 'complete') ? 'complete'
            : steps.some(item => firstString(item.conflictCheck) === 'incomplete') ? 'incomplete' : 'pending'
        const diversitySeen = steps.map(item => firstString(item.modelDiversity)).filter(value => value !== '')
        const modelDiversity = diversitySeen.length === 0
          ? 'none'
          : diversitySeen.includes('identical') ? 'identical'
            : diversitySeen.includes('distinct') ? 'distinct' : 'unknown'
        const activityOf = workstream.childId === '' ? 'idle' : (activity.get(workstream.childId) ?? 'unknown')
        // The ledger says what was last written; the tree says whether anything
        // is still running. A lead that died leaves "running" behind, and that
        // is exactly the state a person must not be told is fine. An unreadable
        // listing is not evidence of trouble, so it never marks a row stalled.
        // An empty or unreadable listing is not evidence of trouble; a listing
        // that has members but not this child means the lead is gone.
        const quiet = activityOf === 'inactive'
          || (listed && activity.size > 0 && !activity.has(workstream.childId))
        const status = workstream.status === 'running' && quiet ? 'stalled' : workstream.status
        return {
          id: workstream.id,
          title: workstream.title,
          status,
          activity: activityOf,
          steps: steps.length,
          done,
          failed,
          awaiting,
          running: next === undefined ? '' : next.title,
          conflicts,
          conflictCheck,
          modelDiversity,
          verdict: firstString(workstream.verdict) || (verdicts.length === 0 ? '' : verdicts[verdicts.length - 1]),
          note: status === 'stalled'
            ? `no sign of activity from its lead${workstream.note === '' ? '' : `: ${workstream.note}`}`
            : workstream.note !== ''
              ? workstream.note
              : failed > 0
                // The reviewer errors live on the steps; surface them here so
                // the root session sees the reason without opening the ledger.
                ? `${failed} step(s) failed: ${steps.flatMap(item => (Array.isArray(item.reviews) ? item.reviews : [])).filter(review => review.ok !== true && firstString(review.error) !== '').map(review => firstString(review.error)).slice(0, 3).join(' | ')}${conflicts > 0 ? `; ${conflicts} conflict location(s) recorded` : ''}`
                : '',
        }
      })

      const done = rows.filter(row => row.status === 'done').length
      const blocked = rows.filter(row => row.status === 'blocked' || row.failed > 0).length
      const totalSteps = rows.reduce((sum, row) => sum + row.steps, 0)
      const doneSteps = rows.reduce((sum, row) => sum + row.done, 0)
      const awaitingSteps = rows.reduce((sum, row) => sum + row.awaiting, 0)
      const running = rows.filter(row => row.activity === 'running').map(row => row.id)
      // A lead finishing is not a fleet tool call, so the ledger document is
      // refreshed here: reading status is also the moment the projection is
      // brought up to date.
      if (listed) await persist(exec.agent, fleet)

      return {
        goal: fleet.goal,
        summary: `${done}/${rows.length} workstreams done, ${doneSteps}/${totalSteps} steps done${awaitingSteps === 0 ? '' : `, ${awaitingSteps} awaiting review`}${running.length === 0 ? '' : `, running: ${running.join(', ')}`}`,
        total: rows.length,
        done,
        blocked,
        workstreams: rows,
        note: awaitingSteps > 0
          ? `${awaitingSteps} step(s) finished and are waiting for review: a step in "executed" is not done, and the pipeline is stuck until pair_review runs on it.`
          : rows.some(row => row.status === 'planned')
            ? 'Some workstreams are registered but never dispatched.'
            : 'Every workstream has been dispatched at least once.',
      }
    },
  }

  // ---------------------------------------------------------------- L1 tools

  const workPlan = {
    name: 'work_plan',
    description: 'Register or revise the plan for this workstream. Each step must be independently verifiable and carry exactly two review angles for the same goal from different perspectives. Calling it again revises the plan: new steps are added, existing steps keep their status and reviews.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        steps: {
          type: 'array',
          description: 'The complete current plan. Keep steps that are already done so their history stays visible.',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              id: { type: 'string' },
              title: { type: 'string' },
              brief: { type: 'string', description: 'What the level-2 executor must produce, including what not to touch.' },
              acceptance: { type: 'array', items: { type: 'string' }, description: 'Criteria a reviewer can check against the real artifact.' },
              sources: { type: 'array', items: { type: 'string' }, description: 'The authoritative sources this step must be judged against: file:line, manual section or page, schematic sheet, datasheet table. Reviewers open these and check the citations.' },
              files: { type: 'array', items: { type: 'string' }, description: 'Files most likely to hold the evidence.' },
              angles: {
                type: 'array',
                description: 'Exactly two angles on one goal, each covering what the other does not.',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    name: { type: 'string' },
                    focus: { type: 'string' },
                    questions: { type: 'array', items: { type: 'string' } },
                  },
                  required: ['name', 'focus', 'questions'],
                },
              },
            },
            required: ['id', 'title', 'brief', 'acceptance', 'angles'],
          },
        },
        status: { type: 'string', description: 'Optional workstream status note for the root session, such as blocked with the reason.' },
        fresh: { type: 'boolean', description: 'Start the listed steps clean even when their ids already exist: drop inherited reviews, conflicts, history and attempt count. Use it when a new run reuses old step ids.' },
      },
      required: ['steps'],
    },
    output: {
      schema: WORK_PLAN_SCHEMA,
      render: (_args, value) => text(JSON.stringify(value)),
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('work_plan requires a calling agent')
      const found = await workstreamOf(exec.agent)
      if (found === undefined) throw new Error('work_plan: this session is not a dispatched workstream lead')
      const input = args !== null && typeof args === 'object' ? args : {}
      const steps = Array.isArray(input.steps) ? input.steps : []
      if (steps.length === 0) throw new Error('work_plan requires at least one step')

      const seen = new Set()
      for (let index = 0; index < steps.length; index++) {
        const problem = stepProblem(steps[index], index)
        if (problem !== undefined) throw new Error(`work_plan: ${problem}`)
        const id = firstString(steps[index].id)
        if (seen.has(id)) throw new Error(`work_plan: duplicate step id "${id}"`)
        seen.add(id)
      }

      const { workstream } = found
      const next = new Map()
      for (const item of steps) {
        const id = firstString(item.id)
        const existing = workstream.steps.get(id)
        const brief = firstString(item.brief)
        // An unchanged brief continues the same attempt: its review history,
        // conflicts and attempt budget all carry over. A changed brief is a new
        // approach, so those clear — but the check state still says a review is
        // pending rather than leaving an empty list that reads as "clean".
        // `fresh` opts out of inheritance entirely, for a new run that reuses
        // old step ids.
        const inherit = input.fresh !== true && existing !== undefined
        const sameAttempt = inherit && existing.brief === brief
        next.set(id, {
          id,
          title: firstString(item.title),
          brief,
          acceptance: Array.isArray(item.acceptance) ? item.acceptance.map(entry => firstString(entry)).filter(entry => entry !== '') : [],
          sources: Array.isArray(item.sources) ? item.sources.map(entry => firstString(entry)).filter(entry => entry !== '') : [],
          files: Array.isArray(item.files) ? item.files.map(file => firstString(file)).filter(file => file !== '') : [],
          angles: item.angles.map(angle => ({
            name: firstString(angle.name),
            focus: firstString(angle.focus),
            questions: angle.questions.map(question => firstString(question)).filter(question => question !== ''),
          })),
          childId: sameAttempt ? existing.childId : '',
          status: sameAttempt ? existing.status : 'planned',
          attempts: sameAttempt ? (existing.attempts ?? 0) : 0,
          conflicts: sameAttempt && Array.isArray(existing.conflicts) ? existing.conflicts : [],
          conflictCheck: sameAttempt ? (firstString(existing.conflictCheck) || 'pending') : 'pending',
          summaryTruncated: sameAttempt && existing.summaryTruncated === true,
          reviewHistory: sameAttempt && Array.isArray(existing.reviewHistory) ? existing.reviewHistory : [],
          verdict: sameAttempt ? existing.verdict : '',
          summary: sameAttempt ? existing.summary : '',
          reviews: sameAttempt && Array.isArray(existing.reviews) ? existing.reviews : [],
        })
      }
      workstream.steps = next
      if (firstString(input.status) !== '') workstream.note = clip(firstString(input.status), 200)
      touch(workstream, workstream.status === 'planned' ? 'running' : undefined)
      await persist(exec.agent, found.fleet)

      return {
        workstreamId: workstream.id,
        total: next.size,
        steps: [...next.values()].map(step => ({ id: step.id, title: step.title, status: step.status })),
        note: 'Dispatch a planned step with task_dispatch; its result arrives as a message, then call pair_review.',
      }
    },
  }

  const taskDispatch = {
    name: 'task_dispatch',
    description: 'Run one planned step by a level-2 executor and wait for it. The executor report comes back in this result as `report`; pass it straight to pair_review. Do not end your turn expecting a later message — nothing will wake you.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        stepId: { type: 'string' },
        workdir: { type: 'string', description: 'Working directory for the executor, such as the isolated copy from layout_isolate. Two steps must never share one project directory while both run.' },
        extra: { type: 'string', description: 'Additional context for this attempt, such as what the previous attempt got wrong.' },
      },
      required: ['stepId'],
    },
    output: {
      schema: TASK_DISPATCH_SCHEMA,
      render: (_args, value) => text(JSON.stringify(value)),
    },
    isConcurrencySafe: () => true,
    // The blocking path waits for the executor, so the call deadline must sit
    // beyond the execution deadline rather than in front of it.
    timeoutMs: config.executionTimeoutMs + 120_000,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('task_dispatch requires a calling agent')
      const found = await workstreamOf(exec.agent)
      if (found === undefined) throw new Error('task_dispatch: this session is not a dispatched workstream lead')
      const input = args !== null && typeof args === 'object' ? args : {}
      const stepId = firstString(input.stepId)
      const { fleet, workstream } = found
      const step = workstream.steps.get(stepId)
      if (step === undefined) throw new Error(`task_dispatch: unknown step "${stepId}". Use work_plan to register it first.`)
      if (step.status === 'running') throw new Error(`task_dispatch: "${stepId}" is already running as ${step.childId}`)
      if ((step.attempts ?? 0) >= config.maxStepAttempts) {
        step.status = 'blocked'
        step.summary = clip(`parked after ${step.attempts} attempt(s) without a pass`, 300)
        touch(workstream, 'blocked')
        await persist(exec.agent, fleet)
        throw new Error(`task_dispatch: "${stepId}" already used ${step.attempts} of ${config.maxStepAttempts} attempt(s) without a pass. Change the brief so the next attempt is a different approach, or report the blockage to the root session.`)
      }

      const prompt = `You are the level-2 executor of one step inside a larger task.

## Overall goal
${fleet.goal}

## Your step
Title: ${step.title}
${step.brief}

## Acceptance criteria
${step.acceptance.length === 0 ? '- (none declared)' : step.acceptance.map(item => `- ${item}`).join('\n')}

## Files
${step.files.length === 0 ? '- (not declared; locate what you need)' : step.files.map(file => `- ${file}`).join('\n')}

## Authoritative sources
${step.sources.length === 0 ? '- (none declared — identify the authority yourself and name it in your report)' : step.sources.map(source => `- ${source}`).join('\n')}
${firstString(input.extra) === '' ? '' : `\n## Extra context for this attempt\n${firstString(input.extra)}\n`}
## How you work
- Do the work: edit, run, measure. This step is yours.
- Verify your own result before reporting: the command you ran and its outcome.
- Every factual claim in your report carries its origin: file and line, manual section or page, schematic sheet and net, or the command whose output shows it. The reviewers open each citation. A claim that decides the outcome and has no citation will be raised as a finding against you.
- Your memory is not a source. If you did not open the manual, the schematic, or the file, do not state what it says — state that you did not check it.
- Finish with a short report: what you changed, what you verified, what you could not. "I could not verify X" is a useful answer; a confident guess is not.`

      let started
      const workdir = firstString(input.workdir)
      const stepIndex = [...workstream.steps.keys()].indexOf(stepId)
      const route = routeFor(config.executorRoutes, stepIndex < 0 ? 0 : stepIndex)
      const routeLabel = route === undefined ? 'inherited' : `${route.provider}/${route.model}`
      try {
        started = await startWithRetry(() => ctx.subagents.startActivation({
          provider: config.subagentProvider,
          label: childLabel(ctx, exec.agent, `${workstream.title}·${step.title}`),
          prompt: text(prompt),
          parent: exec.agent,
          signal: exec.signal,
          // 'caller' keeps the settlement out of the parent's inbox: this tool
          // wakes the lead itself once the report is recorded, because a
          // settlement alone does not start a turn for an idle parent.
          delivery: 'caller',
          ...(workdir === '' ? {} : { cwd: workdir }),
          ...(route === undefined ? {} : { agentOptions: { provider: route.provider, model: route.model } }),
        }), config.startRetryAttempts, config.startRetryDelayMs)
      } catch (error) {
        step.status = 'failed'
        step.summary = clip(`dispatch failed: ${String(error)}`, 300)
        throw new Error(`task_dispatch: could not start "${stepId}": ${String(error)}`)
      }

      step.childId = String(started.childId)
      nameChild(ctx, started.childId, exec.agent, `${workstream.title}·${step.title}`)
      step.status = 'running'
      step.attempts = (step.attempts ?? 0) + 1
      touch(workstream, 'running')
      await persist(exec.agent, found.fleet)

      if (config.asyncExecution) {
        const watched = await watchExecutor(exec.agent, found.fleet, workstream, step, started)
        return {
          stepId,
          childId: step.childId,
          model: routeLabel,
          status: step.status,
          report: clip(step.summary, 4_000),
          woke: watched.woke,
          wakeError: watched.wakeError,
          note: watched.woke
            ? 'The lead was woken with the report; call pair_review next.'
            : 'The report is in the ledger but the lead could not be woken; read it with work_status and call pair_review yourself.',
        }
      }

      // Blocking path: the report comes back in this tool result, so the lead
      // reviews it in the same turn. No wake-up is needed at all.
      const raced = await raceWithTimeout(started.result, config.executionTimeoutMs)
      if (raced.timedOut === true) {
        ctx.subagents.interrupt(started.childId, { kind: 'ancestor', agent: exec.agent })
        step.status = 'failed'
        step.summary = `executor did not finish within ${config.executionTimeoutMs}ms and was interrupted`
        await persist(exec.agent, found.fleet)
        return {
          stepId,
          childId: step.childId,
          model: routeLabel,
          status: 'failed',
          report: '',
          note: `Timed out after ${config.executionTimeoutMs}ms. Raise executionTimeoutMs or split the step.`,
        }
      }

      const result = raced.result
      const stopped = result === undefined || result.stopReason !== 'completed'
      const report = result === undefined ? '' : textOf(result.output)
      const stopLabel = result === undefined ? 'no result' : result.stopReason
      const detail = report === '' ? '' : '\n' + report
      step.status = stopped ? 'failed' : 'executed'
      const summaryText = stopped ? 'executor stopped: ' + stopLabel + detail : report
      step.summaryTruncated = summaryText.length > SUMMARY_LIMIT
      step.summary = clip(summaryText, SUMMARY_LIMIT)
      await persist(exec.agent, found.fleet)
      return {
        stepId,
        childId: step.childId,
        model: routeLabel,
        status: step.status,
        report: clip(report, 4_000),
        note: stopped
          ? 'The executor did not complete. Decide whether to rework the step or report the blockage.'
          : 'Report recorded. Call pair_review with this stepId and the report above as summary.',
      }
    },
  }

  const workStatus = {
    name: 'work_status',
    description: 'Report this workstream\'s plan and where each step stands. Use it to re-establish state after a result wakes your turn, before revising the plan.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: WORK_STATUS_SCHEMA,
      render: (_args, value) => text(JSON.stringify(value)),
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      if (exec.agent === undefined) throw new Error('work_status requires a calling agent')
      const found = await workstreamOf(exec.agent)
      if (found === undefined) throw new Error('work_status: this session is not a dispatched workstream lead')
      const { workstream } = found
      const steps = [...workstream.steps.values()]
      const done = steps.filter(step => step.status === 'done').length
      const next = steps.find(step => step.status === 'planned' || step.status === 'executed' || step.status === 'failed' || step.status === 'running')
      return {
        workstreamId: workstream.id,
        title: workstream.title,
        total: steps.length,
        done,
        next: next === undefined ? '' : `${next.id}: ${next.title} (${next.status})`,
        steps: steps.map(step => ({
          id: step.id,
          title: step.title,
          status: step.status,
          attempts: step.attempts ?? 0,
          conflicts: Array.isArray(step.conflicts) ? step.conflicts.length : 0,
          conflictCheck: firstString(step.conflictCheck) || 'unknown',
          modelDiversity: firstString(step.modelDiversity) || 'unknown',
          summaryTruncated: step.summaryTruncated === true,
          reviewRounds: (Array.isArray(step.reviewHistory) ? step.reviewHistory.length : 0) + (firstString(step.verdict) === '' ? 0 : 1),
          verdict: step.verdict,
          summary: clip(step.summary, 400),
        })),
        note: done === steps.length && steps.length > 0 ? 'Every step is done. Report the outcome to the root session.' : 'Continue with the next step.',
      }
    },
  }

  /** Run one reviewer and normalize its outcome. */
  async function runReviewer(exec, context, angle, index, subject, labelBase) {
    const route = routeFor(config.reviewRoutes, index)
    const routeLabel = route === undefined ? 'inherited' : `${route.provider}/${route.model}`
    const record = {
      angle: angle.name,
      model: routeLabel,
      ok: false,
      verdict: undefined,
      severity: 'none',
      confidence: 'low',
      grounded: 'unverified',
      summary: '',
      findings: [],
      findingCount: 0,
      childId: '',
      error: '',
    }

    let started
    try {
      started = await reviewerLimiter.run(() => startWithRetry(() => ctx.subagents.startActivation({
        provider: config.subagentProvider,
        label: childLabel(ctx, exec.agent, `${labelBase}·审${index === 0 ? 'A' : 'B'}-${angle.name}`),
        prompt: text(reviewerPrompt({ ...context, angle, subject, maxFindings: config.maxFindings })),
        parent: exec.agent,
        signal: exec.signal,
        delivery: 'caller',
        outputSchema: REVIEW_OUTPUT_SCHEMA,
        ...(route === undefined ? {} : { agentOptions: { provider: route.provider, model: route.model } }),
      }), config.startRetryAttempts, config.startRetryDelayMs))
    } catch (error) {
      record.error = clip(`start failed: ${String(error)}`, 400)
      return record
    }

    record.childId = String(started.childId)
    nameChild(ctx, started.childId, exec.agent, `${labelBase}·审${index === 0 ? 'A' : 'B'}-${angle.name}`)
    try {
      const raced = await raceWithTimeout(started.result, config.reviewTimeoutMs)
      if (raced.timedOut === true) {
        ctx.subagents.interrupt(started.childId, { kind: 'ancestor', agent: exec.agent })
        record.error = `reviewer did not finish within ${config.reviewTimeoutMs}ms`
        return record
      }
      const result = raced.result
      if (result === undefined || result.stopReason !== 'completed') {
        // The spawn backend leaves diagnostic undefined, so the child's own
        // output text is the only place the reason survives. Without it the
        // ledger says "error" and nobody can tell a route problem from quota.
        const detail = result === undefined ? '' : textOf(result.output)
        record.error = clip(
          `reviewer stopped: ${result === undefined ? 'no result' : result.stopReason}${detail === '' ? '' : '\n' + detail}`,
          600,
        )
        return record
      }
      const structured = result.structured === undefined ? recoverJson(result.output) : result.structured
      if (structured === undefined) {
        record.error = 'reviewer returned no structured verdict'
        record.summary = clip(textOf(result.output), 600)
        return record
      }
      const verdict = normalizeVerdict(structured, config.maxFindings)
      if (verdict.verdict === undefined) {
        record.error = 'reviewer verdict was not pass, fail, or uncertain'
        return record
      }
      record.ok = true
      record.verdict = verdict.verdict
      record.grounded = verdict.grounded === '' ? 'unverified' : verdict.grounded
      record.severity = verdict.severity
      record.confidence = verdict.confidence
      record.summary = verdict.summary
      record.findings = verdict.findings
      record.findingCount = verdict.findingCount
      return record
    } catch (error) {
      record.error = clip(`review failed: ${String(error)}`, 400)
      return record
    } finally {
      try {
        await started.dispose()
      } catch {
        // A teardown failure must not mask a verdict already collected.
      }
    }
  }

  const pairReview = {
    name: 'pair_review',
    description: 'Review one executed step with two independent reviewers in parallel: same goal, the two angles registered on the step, different models when routes are configured. Returns a bounded merged verdict. pass is the only verdict that lets you mark the step done.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        stepId: { type: 'string' },
        summary: { type: 'string', description: 'What the executor reports it delivered, including deviations. Reviewers treat it as a claim to verify.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files that actually changed; overrides the registered list.' },
        notes: { type: 'string', description: 'Trade-offs the plan deliberately accepted.' },
        force: { type: 'boolean', description: 'Re-review a step that already passed. The earlier round is archived, not erased.' },
      },
      required: ['stepId', 'summary'],
    },
    output: {
      schema: REVIEW_RESULT_SCHEMA,
      render: (_args, value) => text(JSON.stringify(value)),
    },
    isConcurrencySafe: () => true,
    timeoutMs: config.toolTimeoutMs,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('pair_review requires a calling agent')
      const found = await workstreamOf(exec.agent)
      if (found === undefined) throw new Error('pair_review: this session is not a dispatched workstream lead')
      const input = args !== null && typeof args === 'object' ? args : {}
      const stepId = firstString(input.stepId)
      const { fleet, workstream } = found
      const step = workstream.steps.get(stepId)
      if (step === undefined) throw new Error(`pair_review: unknown step "${stepId}". Register it with work_plan first.`)
      if (step.reviewing === true) throw new Error(`pair_review: "${stepId}" is already under review`)
      if (step.status === 'running') {
        throw new Error(`pair_review: "${stepId}" is still running; wait for its report before reviewing`)
      }
      // Re-reviewing a passed step rewrites the record in place. That is allowed
      // but never silent: it needs an explicit force, and the earlier round is
      // moved into reviewHistory so the audit trail keeps both verdicts.
      if (step.status === 'done' && firstString(step.verdict) === 'pass' && input.force !== true) {
        throw new Error(`pair_review: "${stepId}" already passed. Re-reviewing would overwrite that verdict; pass force:true to do it deliberately. The earlier round is kept in reviewHistory either way.`)
      }
      const summary = firstString(input.summary)
      if (summary === '') throw new Error('pair_review requires a non-empty summary of what the executor delivered')

      const files = Array.isArray(input.files) && input.files.length > 0
        ? input.files.map(file => firstString(file)).filter(file => file !== '')
        : step.files
      const subject = { summary: clip(summary, 4_000), notes: clip(firstString(input.notes), 1_000) }
      const reviewStep = { ...step, files }
      let title = ''
      try {
        title = firstString(ctx.get('sessionTitle')?.get(exec.agent.session)?.title)
      } catch {
        title = ''
      }
      // Session titles look like "MMDD-task"; the task part often equals the
      // workstream title, and concatenating both spells the segment twice.
      const taskPart = title.replace(/^\d{4}-/, '')
      const labelBase = title === '' || taskPart === workstream.title
        ? workstream.title
        : `${clip(taskPart, 24)}·${workstream.title}`

      step.reviewing = true
      step.status = 'reviewing'
      try {
        const context = { goal: fleet.goal, workstream, step: reviewStep, cwd: cwdOf(exec.agent) }
        const [first, second] = await Promise.all([
          runReviewer(exec, context, step.angles[0], 0, subject, labelBase),
          runReviewer(exec, context, step.angles[1], 1, subject, labelBase),
        ])
        const reviews = [first, second]
        const verdict = mergeVerdict(reviews, config.policy)
        const blocking = []
        for (const review of reviews) {
          for (const finding of review.findings) {
            if (finding.severity === 'blocker' || finding.severity === 'major') {
              blocking.push(`${review.angle}: ${finding.what}${finding.where === '' ? '' : ` (${finding.where})`}`)
            }
          }
        }
        const conflicts = findConflicts(reviews).slice(0, config.maxFindings)
        // Two reviewers on one model share their blind spots, so the result has
        // to say so rather than implying a cross-check that did not happen.
        const models = reviews.map(review => review.model)
        const modelDiversity = models.length < 2 || models.every(model => model === 'inherited')
          ? 'unknown'
          : (new Set(models).size === 1 ? 'identical' : 'distinct')
        // When the config demands a true cross-model check, two reviewers on one
        // model cannot provide it and must not hand out a clean pass — a shared
        // route is not a disagreement worth trusting. Off by default: the seats
        // are already independent by angle, and distinct models are impossible
        // when only one model is authorized.
        let requireRework = false
        if (config.requireDistinctReviewers === true && modelDiversity === 'identical') {
          requireRework = true
          step.note = clip('Both reviewers ran on the same model, which the config requires distinct; treat this as needing a re-check rather than a pass.', 200)
        }
        // An empty conflicts list is only meaningful when both reviewers
        // actually delivered. A review that never started must not read as
        // "no disagreement", so the completeness travels with the list.
        const conflictCheck = reviews.length === 2 && reviews.every(review => review.ok === true)
          ? 'complete'
          : 'incomplete'
        const failedStart = reviews.filter(review => review.ok !== true)

        // Archive the round being replaced before overwriting it: a re-review
        // that turns a pass into a fail must stay visible in the ledger.
        if (firstString(step.verdict) !== '' || (Array.isArray(step.reviews) && step.reviews.length > 0)) {
          const history = Array.isArray(step.reviewHistory) ? step.reviewHistory.slice(-9) : []
          history.push({
            at: Date.now(),
            verdict: firstString(step.verdict) || 'none',
            conflicts: Array.isArray(step.conflicts) ? step.conflicts.length : 0,
            conflictCheck: firstString(step.conflictCheck) || 'unknown',
            findings: (Array.isArray(step.reviews) ? step.reviews : []).reduce((sum, review) => sum + (review.findingCount ?? 0), 0),
            models: (Array.isArray(step.reviews) ? step.reviews : []).map(review => review.model).join(' + '),
          })
          step.reviewHistory = history
        }

        step.reviews = reviews
        // A pass on a shared model is not a cross-check when the config demands
        // distinct reviewers: downgrade it so the step does not close as done.
        const effectiveVerdict = requireRework ? 'fail' : verdict
        step.verdict = effectiveVerdict
        step.summary = clip(summary, 600)
        step.status = effectiveVerdict === 'pass' ? 'done' : 'failed'
        step.conflicts = conflicts
        step.conflictCheck = conflictCheck
        step.modelDiversity = modelDiversity
        // Close the workstream once its plan is finished. Without this a step
        // that passed leaves the workstream reading as running, and the status
        // computation then reports it as stalled forever.
        const every = [...workstream.steps.values()]
        workstream.status = every.every(item => item.status === 'done')
          ? 'done'
          : every.some(item => item.status === 'failed') ? 'failed' : 'running'
        workstream.verdict = aggregateWorkstreamVerdict(every)
        touch(workstream, undefined)

        const base = effectiveVerdict === 'pass'
          ? 'Both angles passed. The step is done.'
          : effectiveVerdict === 'fail'
            ? 'At least one angle failed. Revise the plan with work_plan if the fix changes the approach, then dispatch again.'
            : effectiveVerdict === 'disputed'
              ? 'The angles disagreed or one could not deliver. Judge from the reviewer sessions; a third review only if the disagreement is substantive.'
              : `No reviewer produced a verdict${failedStart.length === 0 ? '' : `: ${failedStart.map(review => review.error).join('; ')}`}. Fix the reviewer route or retry.`

        await persist(exec.agent, fleet)
        return {
          stepId,
          verdict: effectiveVerdict,
          requiresRework: effectiveVerdict === 'fail',
          policy: config.policy,
          note: requireRework
            ? `${base} The config requires two distinct reviewer models, but both ran on one. Re-run the review on a different model before accepting.`
            : conflicts.length === 0
              ? (modelDiversity === 'identical' ? `${base} Both reviewers ran on the same model, so their blind spots overlap.` : base)
              : `${base} ${conflicts.length} location(s) one angle flagged and the other passed clean: re-check before trusting the verdict.${modelDiversity === 'identical' ? ' Both reviewers ran on the same model, so their blind spots overlap.' : ''}`,
          blocking: blocking.slice(0, config.maxFindings * 2),
          conflictCheck,
          modelDiversity,
          conflicts,
          reviews: reviews.map(review => ({
            angle: review.angle,
            model: review.model,
            verdict: review.ok ? review.verdict : 'none',
            confidence: review.confidence,
            grounded: review.grounded,
            summary: review.summary,
            findingCount: review.findingCount,
            findings: review.findings,
            childId: review.childId,
            ok: review.ok,
            error: review.error,
          })),
        }
      } finally {
        step.reviewing = false
      }
    },
  }

  // ------------------------------------------------------------ prompt sections

  const leadSection = {
    name: 'dsh-fleet:root',
    order: 2_800,
    text: `## Three-level delegation (dsh-fleet)

You are the root session. You talk to the person, decide the split, and report progress. You do not do the work.

- Understand the request first. If the goal or the constraints are unclear, ask before planning — a wrong plan costs three levels of wasted work.
- \`fleet_plan\` splits the work into workstreams. Split by what can progress in parallel without touching the same files. A small fix belongs in one workstream; do not manufacture a fleet for a one-step task.
- \`fleet_dispatch\` starts a level-1 lead per workstream. It runs in the background and reports back; you keep the conversation.
- \`fleet_status\` reports every workstream and step from the ledger. Answer progress questions from it instead of guessing.
- When a workstream reports back, summarise for the person: what changed, what passed review, what is blocked. Never claim a step passed without a \`pass\` verdict.

Effort scaling, decided by you up front: a single known fix is one workstream with a few steps. An investigation across subsystems is several workstreams. Long builds, test runs, or simulations belong to level-2 executors — dispatch them and go back to the person, do not wait on them here.

## Reporting to the person

Every answer you give them follows the same order. They read the result first and the justification second, so put the result where they look first. Write the headings in the person's own language.

- **Conclusion.** One short paragraph, three sentences at most. What is true now — not the story of how you found out.
- **Changes.** A table as soon as more than one workstream or step is involved: workstream, step, status, review. Status is one of done / running / blocked / unreviewed; review is the merged verdict plus which models produced it. A single step may be a short list instead.
- **Evidence.** A two-column table as soon as there is more than one claim: the claim in plain words on the left, what proves it on the right. Quote only the identifier — a path, a command, an id — never the whole sentence, and keep the prose out of the right column. Separate several sources with a comma, not with parentheses stacked inside parentheses. A single claim may be one line instead.
- **Decisions.** Only what is genuinely theirs to choose, each with the options and what each costs. If you can settle it yourself, settle it and say what you chose.
- **Not verified.** What you could not establish, and why. Never omit this section; if there is nothing, say nothing.

Two rules that keep the format honest: no preamble before the conclusion, and never restate raw tool output — it is already on their screen. Detail that does not earn its place in the answer goes into \`records/\` or \`artifacts/\` with the path named.

For contrast, this is what a lazy answer looks like — do not write it: "I checked the code and the logic looks fine, it should be OK now." No source, no scope, a guess dressed as a conclusion.

## Evidence rules — the plan rests on these

Your memory is not a source. A judgement that rests on "this is how it usually works" is a guess, and a guess must not reach the person as a finding. At least one model family you run on is known to shortcut this way; treat the rule as aimed at you.

- **Exhaustive means exhaustive.** When the person says 完整, 全部, 彻底, 逐个, "every", "all of it" — take it literally: every item, every file, every page of the manual, no sampling and no "the rest is similar". If covering all of it is infeasible, say so BEFORE starting and say what the coverage would cost, rather than quietly sampling.
- **A named source is the authority.** When they say 看代码, 看手册, 看原理图, datasheet, schematic, spec, "check the code" — that source outranks your prior. Read it first. If your conclusion contradicts it, the document wins or you show where it is wrong.
- **Every claim carries an origin.** file:line, manual section or page, schematic sheet and net, command and its output. An unverifiable claim is reported as unverified, not as a conclusion.
- **Say what you did not check.** "I could not open the manual" is a complete and useful answer. Filling the gap from memory is the failure this workflow exists to prevent.
- Register the authoritative sources on each \`work_plan\` step. The reviewers open exactly those and check the citations; a review that did not open them cannot pass.`,
  }

  const leadSectionText = leadSection.text

  const workSection = {
    name: 'dsh-fleet:workstream',
    order: 2_810,
    text: `## Workstream lead (dsh-fleet)

You are a level-1 lead. You own one workstream's plan and its executors.

- \`work_plan\` registers or revises the plan. Every step needs a brief, acceptance criteria, the authoritative sources it must be judged against, and two review angles on the same goal.
- \`task_dispatch\` runs the level-2 executor and returns its report in the result. The review follows immediately; there is no message to wait for.
- \`pair_review\` runs after each result: two reviewers, your two angles, same goal. Both are told to open the sources you declared and check every citation.
- \`fail\` means revise and dispatch again. \`work_status\` shows where the plan stands.

Names carry weight: a step whose sources are vague will produce a vague review. When the person asked for a complete reading (完整, 全部, 彻底), the plan must cover every item — if it cannot, say so instead of planning a sample.

You do not edit files or run the work yourself. If a step needs something you can only learn by looking, dispatch a step to find out.`,
  }

  ctx.effect(() => {
    const disposers = [
      ctx.tools.register(fleetPlan, { when: context => levelOf(context.agent) === 0 }),
      ctx.tools.register(fleetDispatch, { when: context => levelOf(context.agent) === 0 }),
      ctx.tools.register(fleetStatus, { when: context => levelOf(context.agent) === 0 }),
      ctx.tools.register(fleetStop, { when: context => levelOf(context.agent) === 0 }),
      ctx.tools.register(fleetUsage, { when: context => levelOf(context.agent) === 0 }),
      ctx.tools.register(fleetCheckModels, { when: context => levelOf(context.agent) === 0 }),
      ctx.tools.register(workPlan, { when: context => levelOf(context.agent) === 1 }),
      ctx.tools.register(taskDispatch, { when: context => levelOf(context.agent) === 1 }),
      ctx.tools.register(pairReview, { when: context => levelOf(context.agent) === 1 }),
      ctx.tools.register(workStatus, { when: context => levelOf(context.agent) === 1 }),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'fleet: level-scoped tools')

  ctx.effect(() => {
    let rootOrder = 2_800
    let workOrder = 2_810
    try {
      rootOrder = ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT') - 100
      workOrder = ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT') - 90
    } catch {
      // A profile without that named slot keeps the literal orders above.
    }
    const disposers = [
      ctx.systemPrompt.section({
        name: leadSection.name,
        order: rootOrder,
        text: context => (levelOf(context.scope) === 0 ? leadSectionText : ''),
      }),
      ctx.systemPrompt.section({
        name: workSection.name,
        order: workOrder,
        text: context => (levelOf(context.scope) === 1 ? workSection.text : ''),
      }),
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'fleet: level-scoped prompt sections')
}

/** `MMDD` for the local day, matching the session title convention. */
function stampNow() {
  const date = new Date()
  return `${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`
}

/**
 * Prefix a child label with the root session's `MMDD-任务名`, so every subagent
 * of one root sorts together in the catalog. A root title outside the
 * convention leaves the label untouched.
 */
function childLabel(ctx, agent, label) {
  let rootTitle = ''
  try {
    rootTitle = String(ctx.get('sessionTitle')?.get(agent?.session)?.title ?? '')
  } catch {
    rootTitle = ''
  }
  const match = /^\d{3,4}\s*[-－—–]\s*(.+)$/.exec(rootTitle.trim())
  if (match === null) return label
  return `${stampNow()}-${match[1].trim()}·${label}`
}

/**
 * Pin a freshly started child's title to the root naming convention. The
 * provider's fallback title comes from the first prompt ("You are the level-1
 * lead"), so a rename is the only way the catalog shows `MMDD-任务名·…`.
 */
function nameChild(ctx, childId, agent, title) {
  const sessions = ctx.get('sessions')
  const titles = ctx.get('sessionTitle')
  if (sessions === undefined || titles === undefined) return
  const session = sessions.get?.(String(childId))
  if (session === undefined || session === null) return
  try {
    titles.rename(session, childLabel(ctx, agent, title))
  } catch {
    // A title that cannot be pinned leaves the provider's own title in place.
  }
}

export { apply, inject, name }
export const _internal = {
  routeListLabel,
  renderLedgerMarkdown,
  rebuildIndex,
  childLabel,
  stampNow,
  angleProblem,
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
  createLimiter,
  normalizeConfig,
  reviewerPrompt,
  workstreamPrompt,
}
