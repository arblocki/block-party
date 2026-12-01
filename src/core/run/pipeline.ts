import { z } from 'zod';
import { agentEnv } from '../agents/env.js';
import { mkdir, readFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { plannerPermissions } from '../agents/claude-config.js';
import { PLAN_TEMPLATE, renderBrief, renderPlannerBrief } from '../agents/brief.js';
import type {
  ImplementerAdapter,
  ImplementerSession,
  ImplementerStartInput,
  TurnOutcome,
} from '../agents/types.js';
import type { loadProjectChecks as LoadProjectChecks } from '../checks/load.js';
import type { ChecksRunResult, RunChecksOptions } from '../checks/run.js';
import type { Git } from '../git/index.js';
import type { GitHubClient } from '../github/types.js';
import type { RunShellOptions, RunShellResult } from '../process/run-shell.js';
import type { ReviewResult, ReviewWithCodexOptions } from '../reviewer/codex-reviewer.js';
import { loadVerifyConfig, type VerifyProfile } from '../verify/config.js';
import type { DriverRegistry } from '../verify/drivers.js';
import {
  EnvironmentError,
  withEnvironment,
  type DatabaseProvider,
  type EnvironmentHandle,
  type StartEnvironmentOptions,
} from '../verify/environment.js';
import { QaError, runQaAgent, type QaOutcome, type RunQaOptions } from '../verify/qa-agent.js';
import { writeArtifact } from './artifacts.js';
import { writeImplementerFiles, writePlannerFiles } from './agent-files.js';
import { broadPermissionRules, type RunConfig } from './config.js';
import type { RunLog } from './events.js';
import { branchName, newRunId } from './id.js';
import { runDir as defaultRunDir, worktreePath as defaultWorktreePath } from './paths.js';
import { assertTransition, canResume, isResting, isTerminal } from './machine.js';
import { parsePlan, type Plan } from './plan.js';
import {
  abortable,
  codeSpan,
  failedChecks,
  failedCiChecks,
  interruptedBody,
  InterruptedError,
  isShutdown,
  oneLine,
  mergedPriorFindings,
  renderCheckFailures,
  renderCiFailures,
  type ShutdownError,
  throwIfAborted,
  titleFromDescription,
} from './pipeline-helpers.js';
import {
  PublishError,
  renderPrBody,
  type PrBodyInput,
  type CiWaitState,
  type PublishOptions,
  type PublishResult,
  type ReviewRoundInput,
  unresolvedBlocking,
  type WaitForCiOptions,
} from './publish.js';
import {
  FINAL_REVIEW_OPTIONS,
  FINAL_REVIEW_TITLE,
  PLAN_APPROVAL_OPTIONS,
  PLAN_APPROVAL_TITLE,
  RESUME_OPTIONS,
  restDecisionFor,
} from './rest-decision.js';
import {
  attachCommand,
  buildCtx,
  loadContext,
  recordSession,
  unapprovedPlan,
  type Ctx,
} from './context.js';
import { RunRecorder } from './recorder.js';
import {
  VERIFY_ROUND_BASE,
  countResults,
  diffSummary,
  notTestedReason,
  testedForPr,
  testedLine,
  verifiedProfiles,
  findingProfile,
  isVerifyRound,
  verifyFindings,
  verifyPlanFor,
} from './verify-stage.js';
import { StallStopError, startStallGuard, type NudgeTarget } from './stall-guard.js';
import type { StallClock } from './stall.js';
import { closeStaleStages, reopenStopped, resumeRun, type ResumeSteps } from './resume.js';
import {
  askTriage,
  awaitAnswers,
  buildFixSet,
  escalateUpheld,
  feedbackDuties,
  findingOfKey,
  fixItem,
  haltOnRepeatOfFixed,
  inheritRulings,
  openDecisions,
  reviewFixDuties,
  reportNotAsked,
  writeRulings,
  type FixItem,
  type LoopEnv,
} from './triage-loop.js';
import { triageOf } from './triage.js';
import { ReportObjectSchema, readReport, type Report } from './report.js';
import { loadRunState, saveRunState, type RunState } from './run-state.js';
import type { CiCheck } from '../github/types.js';
import type { Finding } from '../reviewer/findings.js';
import type { DecisionOption, RunStore, StageKind, StageState } from '../store/runs.js';

/** What a run starts from: a plan file, or a description the planner turns into a plan. */
export type RunSource =
  { planFile: string; description?: undefined } | { description: string; planFile?: undefined };

export type RunInput = RunInputBase & RunSource;

interface RunInputBase {
  repo: string;
  baseRef: string;
  title?: string;
  config: RunConfig;
  /** Aborting cancels the run; aborting with a ShutdownError reason interrupts it. */
  signal?: AbortSignal;
  /** Called once the run exists (its run.json is saved and its row recorded). */
  onStarted?: (runId: string) => void;
  /**
   * The id of a run row that already exists (a queued start): the run adopts that row and id
   * instead of creating its own.
   */
  runId?: string;
}

export interface RunOutcome {
  runId: string;
  runDir: string;
  stage:
    | 'complete'
    | 'awaiting_review'
    | 'awaiting_plan_approval'
    | 'blocked'
    | 'failed'
    | 'cancelled'
    | 'interrupted';
  note: string | null;
  prNumber: number | null;
}

/**
 * How a run shares the server's limited run slots. A run that waits for a person gives its slot
 * back and takes one again when the answer arrives, so the pipeline never imports the manager.
 */
export interface SlotHooks {
  /** Gives up the slot this run holds (a no-op when it holds none). */
  release(): void;
  /** Waits for a free slot and holds it; rejects with the signal's reason when aborted first. */
  acquire(signal?: AbortSignal): Promise<void>;
}

export interface PipelineDeps {
  /** Slot accounting for runs that wait for answers (none: no limits apply). */
  slots?: SlotHooks;
  /**
   * Runs `fn` while holding the project's lock: used for git commands that touch the project's
   * main clone (`fetch`, `worktree add`), which must not run at the same time.
   */
  lockProject?: <T>(fn: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
  git: Pick<
    Git,
    | 'repoRoot'
    | 'originRepo'
    | 'fetchBase'
    | 'createWorktree'
    | 'headSha'
    | 'isClean'
    | 'statusLines'
    | 'commitsBetween'
    | 'diffFiles'
    | 'pushBranch'
    | 'remoteBranchSha'
  >;
  runShell: (opts: RunShellOptions) => Promise<RunShellResult>;
  runChecks: (opts: RunChecksOptions) => Promise<ChecksRunResult>;
  loadProjectChecks: typeof LoadProjectChecks;
  adapter: ImplementerAdapter;
  reviewWithCodex: (opts: Omit<ReviewWithCodexOptions, 'codexHome'>) => Promise<ReviewResult>;
  publishRun: (opts: PublishOptions) => Promise<PublishResult>;
  waitForCi: (opts: WaitForCiOptions) => Promise<{ state: CiWaitState; checks: CiCheck[] }>;
  github: () => Promise<GitHubClient>;
  createLog: (runDir: string) => RunLog;
  /** argv that runs `block-party hook` (see claude-config#hookArgv). */
  hookArgv: string[];
  /** Directories a sandboxed run may write besides the worktree (e.g. the pnpm store). */
  sandboxWritableDirs?: () => string[];
  /** Run tables to mirror the run into; without one only the run directory files are written. */
  store?: RunStore;
  /** How the verify stage tests a change; the defaults are the real ones (tests inject fakes). */
  verify?: {
    drivers: DriverRegistry;
    database?: DatabaseProvider;
    /** The QA agent's adapter: headless Claude (default: the run's own adapter). */
    adapter?: ImplementerAdapter;
    startEnvironment?: (o: StartEnvironmentOptions) => Promise<EnvironmentHandle>;
    runQaAgent?: (o: RunQaOptions) => Promise<QaOutcome>;
  };
  now?: () => Date;
  /** Clock and timers for stall detection and its answer polling (tests inject a fake). */
  stallClock?: StallClock & { answerPollMs?: number };
  paths?: {
    runDir: (runId: string) => string;
    worktreePath: (owner: string, repo: string, runId: string) => string;
  };
}

/** Stops the pipeline with a terminal stage. */
class Halt extends Error {
  constructor(
    readonly stage: 'blocked' | 'failed',
    note: string,
    /** The halt is because a fix-round cap was reached. */
    readonly capReached = false,
  ) {
    super(note);
    this.name = 'Halt';
  }
}

const PROMPT_IMPLEMENT = (p: string) => `Read the task brief at ${p} and follow it.`;
const PROMPT_FIX = (p: string) => `Read the fix brief at ${p} and follow it.`;

/** Moves the run to `stage`; throws IllegalTransitionError (before writing) for an illegal move. */
/** The parts of a run that moving between stages needs. */
type StageCtx = Pick<Ctx, 'st' | 'runDir' | 'rec' | 'deps'>;

async function setStage(
  ctx: StageCtx,
  stage: RunState['stage'],
  note: string | null = null,
  resume = false,
  /** The move cancels a stopped run (nothing drives it, so no ordinary move leaves it). */
  cancel = false,
) {
  assertTransition(ctx.st.stage, stage, { resume, cancel });
  const next: RunState = {
    ...ctx.st,
    stage,
    stageNote: note,
    updatedAt: (ctx.deps.now ?? (() => new Date()))().toISOString(),
  };
  // Adopt the new stage only once it is saved: if the save fails, the run is still in its
  // previous (active) stage, so the failure handler can still move it to `failed`.
  await saveRunState(ctx.runDir, next);
  ctx.st = next;
  ctx.rec.state(next);
  ctx.rec.event('stage', { stage, note: note ?? undefined });
  // Nothing drives a resting run: it has no owner until a continuation claims it.
  if (isResting(stage)) ctx.rec.release();
  // A run that ended can't act on an unanswered question.
  if (isTerminal(stage)) ctx.rec.closeOpenQuestions();
}

/** What the triage steps need from this file. */
const env: LoopEnv = {
  setStage: (ctx, stage, note) => setStage(ctx, stage, note),
  halt: (note) => new Halt('blocked', note),
};

async function patchState(ctx: Ctx, patch: Partial<RunState>) {
  ctx.st = { ...ctx.st, ...patch };
  await saveRunState(ctx.runDir, ctx.st);
  ctx.rec.state(ctx.st);
}

/**
 * The command to attach to the agent a stopped run was waiting on: the implementer's, or the
 * planner's before an implementer exists. It goes in the item's `attach` field, which the app
 * shows with a Copy button, never in the note text.
 */
function stoppedAttach(ctx: Ctx): string | null {
  const session = ctx.session ?? ctx.plannerSession;
  return session ? ctx.deps.adapter.describe(session) : null;
}

/** How a stage execution ends when `e` interrupts it. */
function interruptedState(ctx: Ctx, e: unknown): Exclude<StageState, 'running' | 'succeeded'> {
  if (ctx.input.signal?.aborted || e instanceof InterruptedError) return 'cancelled';
  if (e instanceof Halt) return e.stage;
  return 'failed';
}

/**
 * Runs `fn` as one recorded stage execution. `result` maps its value to the end state
 * (default succeeded) and output; a throw ends it blocked, failed or cancelled.
 */
async function inStage<T>(
  ctx: Ctx,
  kind: StageKind,
  round: number,
  input: unknown,
  fn: () => Promise<T>,
  result: (value: T) => { state?: Exclude<StageState, 'running'>; output?: unknown },
): Promise<T> {
  ctx.rec.startStage(kind, round, input);
  let value: T;
  try {
    value = await fn();
  } catch (e) {
    ctx.rec.endStage(interruptedState(ctx, e), { error: (e as Error).message });
    throw e;
  }
  const r = result(value);
  ctx.rec.endStage(r.state ?? 'succeeded', r.output);
  return value;
}

/**
 * Closes one agent session for good (a stalled agent the person chose to stop): without the
 * polite exit, saving a pane's last screen first. Its worktree and conversation are kept.
 */
async function stopAgentSession(
  ctx: AgentCtx,
  session: ImplementerSession,
  role: 'implementer' | 'planner',
): Promise<void> {
  try {
    await ctx.deps.adapter.stop(session, {
      force: true,
      runDir: ctx.runDir,
      eventsPath: join(ctx.runDir, 'events.jsonl'),
    });
  } catch (e) {
    ctx.rec.event(`${role}.stop_failed`, { error: (e as Error).message });
  }
}

/**
 * Awaits an implementer turn; its permission decisions are resolved once it ends. The turn gets
 * its own abort signal, linked to the run's, so a stalled turn that the person stopped can be
 * abandoned for real (its hook watcher and terminal polling end) while the run lives on.
 */
async function turnEnded<T>(
  ctx: Ctx,
  makeTurn: (signal: AbortSignal) => Promise<T>,
  nudge?: NudgeTarget,
): Promise<T> {
  const runSignal = ctx.input.signal;
  const turnAc = new AbortController();
  const linkAbort = () => turnAc.abort(runSignal?.reason);
  if (runSignal?.aborted) linkAbort();
  else runSignal?.addEventListener('abort', linkAbort, { once: true });
  const turn = abortable(makeTurn(turnAc.signal), turnAc.signal);
  // Every turn kind waits here, so stall detection covers them all. A person's `stop` on a
  // stalled agent ends the wait: its session is stopped and the run blocks.
  const guard = startStallGuard(ctx, nudge);
  try {
    return await (guard ? Promise.race([turn, guard.stopped]) : turn);
  } catch (e) {
    if (e instanceof StallStopError) {
      // The abandoned wait must not record anything more for a run that is blocked.
      ctx.abandoned = true;
      turnAc.abort(e);
      turn.catch(() => undefined);
      const session = nudge ? nudge.session() : ctx.session;
      if (session) await stopAgentSession(ctx, session, nudge ? 'planner' : 'implementer');
      throw new Halt('blocked', e.message);
    }
    throw e;
  } finally {
    runSignal?.removeEventListener('abort', linkAbort);
    guard?.end();
    ctx.rec.resolvePermissions();
  }
}

/** Inbox item for a run that ended blocked or failed. */
function openEndDecision(ctx: Ctx, e: unknown): void {
  const note = (e as Error).message;
  if (e instanceof Halt && e.stage === 'blocked') {
    if (e.capReached) {
      ctx.rec.openDecision(
        'cap_reached',
        'Fix-round cap reached',
        note,
        stoppedAttach(ctx),
        RESUME_OPTIONS,
      );
    } else {
      ctx.rec.openDecision('blocked', 'Run blocked', note, stoppedAttach(ctx), RESUME_OPTIONS);
    }
  } else {
    ctx.rec.openDecision('failed', 'Run failed', note, null);
  }
}

/**
 * The review-fix cap publishes rather than blocks (Phase 1 rule), so blocking findings it
 * left unresolved would otherwise live only in the PR body: put them in the inbox too.
 */
const UNRESOLVED_TITLE = 'Unresolved blocking findings';

function openUnresolvedDecision(ctx: Ctx): void {
  const unresolved = unresolvedBlocking(ctx.rounds);
  if (unresolved.length === 0) return;
  try {
    // One open item per run: a continuation that still has them must not add another.
    const open = ctx.deps.store?.listDecisions({ runId: ctx.st.id, status: 'open' }) ?? [];
    if (open.some((d) => d.kind === 'cap_reached' && d.title === UNRESOLVED_TITLE)) return;
  } catch {
    // The store failing here only risks a duplicate item.
  }
  const where = ctx.st.prNumber !== null ? `PR #${ctx.st.prNumber}` : 'The run';
  const list = unresolved.map((f) => `- ${f.severity} ${f.title}`).join('\n');
  ctx.rec.openDecision(
    'cap_reached',
    UNRESOLVED_TITLE,
    `${where} still has blocking findings after the review-fix cap:\n${list}`,
    null,
  );
}

export async function runPipeline(input: RunInput, deps: PipelineDeps): Promise<RunOutcome> {
  const ctx = await preflight(input, deps);
  try {
    await provision(ctx);
    if (input.description !== undefined) {
      // The run rests for the plan's approval; implementing starts from a continuation.
      await planStep(ctx, null);
    } else {
      await implement(ctx);
      await reviewAndVerify(ctx);
      await finishRun(ctx);
    }
  } catch (e) {
    await endRun(ctx, e);
  }
  return outcomeOf(ctx);
}

/** After a passing review: publish, or rest for review when publishing is off. */
async function finishRun(ctx: Ctx): Promise<void> {
  if (!ctx.input.config.publish) {
    await restForReview(ctx, 'Publishing disabled (--no-publish); stopped after review');
  } else {
    await publishAndWait(ctx);
  }
}

function outcomeOf(ctx: Ctx): RunOutcome {
  return {
    runId: ctx.st.id,
    runDir: ctx.runDir,
    stage: ctx.st.stage as RunOutcome['stage'],
    note: ctx.st.stageNote,
    prNumber: ctx.st.prNumber,
  };
}

/** Moves a run that stopped on `e` to its end stage, with the inbox item that explains it. */
async function endRun(ctx: Ctx, e: unknown): Promise<void> {
  const { input } = ctx;
  await ctx.pending.catch(() => undefined);
  const cancelled =
    !isShutdown(input.signal) && (input.signal?.aborted === true || e instanceof InterruptedError);
  if (isTerminal(ctx.st.stage)) {
    // A cancel that reached a resume before it left the stopped stage ends the run.
    if (cancelled && canResume(ctx.st.stage)) {
      await cancelRun(ctx, true);
      return;
    }
    // A resume that failed before the run left its stopped stage: it stays stopped, and the
    // question comes back saying why.
    reopenStopped(ctx, e);
    return;
  }
  if (isResting(ctx.st.stage)) {
    if (cancelled) {
      await cancelRun(ctx, false);
      return;
    }
    // A continuation that failed before leaving rest: the run has not moved, so it cannot end
    // (a resting run only leaves by its own moves).
    // Offer the same question again (the final review, or the plan approval).
    ctx.rec.reopenRestDecision(ctx.st.stage, (e as Error).message);
    return;
  }
  if (isShutdown(input.signal)) {
    // The process driving the run is stopping: the run did not choose to end here. Its agent's
    // terminal is left running, so a resume can attach to it again.
    const reason = (input.signal!.reason as ShutdownError).message;
    const last = ctx.st.stage;
    const lastNote = ctx.st.stageNote;
    // An execution still open is closed too (normally the stage already ended as cancelled).
    ctx.rec.endStage('cancelled', { error: reason });
    await setStage(ctx, 'interrupted', reason);
    ctx.rec.event('run.interrupted', { stage: last, note: reason, cause: 'shutdown' });
    ctx.rec.openDecision(
      'interrupted',
      'Run interrupted',
      interruptedBody(last, lastNote, reason),
      attachCommand(ctx),
      RESUME_OPTIONS,
    );
  } else if (cancelled) {
    // Cancellation wins over whatever failure the killed work produced.
    await cancelRun(ctx, false);
  } else if (e instanceof Halt) {
    await setStage(ctx, e.stage, e.message);
    openEndDecision(ctx, e);
  } else {
    // Includes IllegalTransitionError: failed is reachable from every active stage.
    await setStage(ctx, 'failed', (e as Error).message);
    openEndDecision(ctx, e);
  }
}

/** The parts of a run that stopping its agents needs. */
type AgentCtx = Pick<Ctx, 'rec' | 'deps' | 'runDir'> & {
  session?: ImplementerSession | undefined;
  plannerSession?: ImplementerSession | undefined;
};

/**
 * Cancel: closes the agent sessions the run started, planner and implementer, without the
 * polite exit. A pane's last screen is saved to `logs/<label>-final.txt` first. Never throws.
 */
async function stopAgentsForCancel(ctx: AgentCtx): Promise<void> {
  const opts = { force: true, runDir: ctx.runDir, eventsPath: join(ctx.runDir, 'events.jsonl') };
  for (const [role, session] of [
    ['implementer', ctx.session],
    ['planner', ctx.plannerSession],
  ] as const) {
    if (!session) continue;
    try {
      await ctx.deps.adapter.stop(session, opts);
    } catch (e) {
      ctx.rec.event(`${role}.stop_failed`, { error: (e as Error).message });
    }
  }
}

/**
 * The one way a run ends cancelled, from any stage: the open stage execution is closed, the
 * agents are stopped, `run.cancelled` is recorded and the run moves to `cancelled` (which
 * closes its open questions). The worktree, branch and run directory are left alone.
 */
async function cancelRun(ctx: Ctx, stopped: boolean): Promise<void> {
  const last = ctx.st.stage;
  ctx.rec.endStage('cancelled', { error: 'cancelled' });
  await stopAgentsForCancel(ctx);
  ctx.rec.event('run.cancelled', { stage: last });
  await setStage(ctx, 'cancelled', 'cancelled', false, stopped);
}

/** Step 1. Errors before the run directory exists are thrown to the caller. */
async function preflight(input: RunInput, deps: PipelineDeps): Promise<Ctx> {
  const now = deps.now ?? (() => new Date());
  const { git } = deps;
  if ((input.planFile === undefined) === (input.description === undefined)) {
    throw new Error('A run starts from either a plan file or a description');
  }
  let planText: string | null = null;
  let plan: Plan | null = null;
  if (input.planFile !== undefined) {
    planText = await readFile(input.planFile, 'utf8');
    const parsed = parsePlan(planText);
    if (!parsed.ok) throw new Error(`Invalid plan:\n- ${parsed.errors.join('\n- ')}`);
    plan = parsed.plan;
  }

  const repoPath = await git.repoRoot(input.repo);
  const origin = await git.originRepo(repoPath);
  const loaded = deps.loadProjectChecks(repoPath);
  const configErrors = loaded.errors;
  if (!loaded.config) {
    throw new Error(
      'No checks: section in .block-party.yaml. Run `block-party checks init --write` first.',
    );
  }
  const checks = loaded.config;
  // An invalid `verify:` section fails the run here, before anything is created.
  const verifyConfig = loadVerifyConfig(repoPath);
  const lock = deps.lockProject ?? (<T>(fn: () => Promise<T>) => fn());
  const base = await lock(() => git.fetchBase(repoPath, input.baseRef), input.signal);
  // Stopped while preparing: no run is created (the error goes to the caller).
  throwIfAborted(input.signal);

  const runId = input.runId ?? newRunId(now());
  const paths = deps.paths ?? {
    runDir: (id: string) => defaultRunDir(id),
    worktreePath: (o: string, r: string, id: string) => defaultWorktreePath(o, r, id),
  };
  const runDir = paths.runDir(runId);
  const wt = paths.worktreePath(origin.owner, origin.repo, runId);
  const log = deps.createLog(runDir);
  const title = input.title ?? plan?.title ?? titleFromDescription(input.description!);
  const branch = branchName(title, runId);
  // A pasted plan is version 1, already approved; a description's plan comes from the planner.
  const planPath =
    planText !== null ? (await writeArtifact(runDir, 'plans/v1.md', planText)).path : '';
  if (input.description !== undefined) {
    await writeArtifact(runDir, 'inputs/description.md', input.description);
  }
  // What a continuation needs to rebuild this run's context later.
  await writeArtifact(runDir, 'inputs/config.json', input.config);
  const ts = now().toISOString();
  const st: RunState = {
    id: runId,
    title,
    repoPath,
    owner: origin.owner,
    repo: origin.repo,
    baseRef: input.baseRef,
    baseSha: base.sha,
    branch,
    worktreePath: wt,
    headSha: null,
    planPath,
    planHash: plan?.contentHash ?? '',
    planVersion: plan ? 1 : 0,
    stage: 'setup',
    stageNote: null,
    implementer: null,
    planner: null,
    sessionEnded: false,
    rounds: {
      checkFix: 0,
      reviewFix: 0,
      ciFix: 0,
      feedback: 0,
      checkRuns: 0,
      verifyFix: 0,
      verifyRuns: 0,
    },
    prNumber: null,
    createdAt: ts,
    updatedAt: ts,
  };
  await saveRunState(runDir, st);
  const rec = new RunRecorder(log, deps.store);
  // A queued start already has its row: this process takes it over instead of creating one.
  if (input.runId !== undefined) rec.adopt(runId);
  rec.state(st);

  if (plan) {
    rec.addPlanVersion({
      version: 1,
      path: planPath,
      contentHash: plan.contentHash,
      title: plan.title,
      status: 'approved',
      createdBy: 'me',
    });
  }

  const ctx = buildCtx({
    input,
    deps,
    rec,
    st,
    runDir,
    plan: plan ?? unapprovedPlan(title),
    checks,
    verifyConfig,
  });

  for (const e of configErrors) rec.event('checks.warning', { warning: e });
  for (const r of broadPermissionRules(input.config.permissions.allow)) {
    rec.event('permissions.warning', {
      warning: `run.permissions.allow has ${r}, which lets the agent do far more than run one command`,
      rule: r,
    });
  }
  rec.event('run.started', {
    runId,
    runDir,
    worktree: wt,
    branch,
    ...(input.config.policy.sandbox === 'on' ? { sandboxed: true } : {}),
  });
  for (const w of [...(loaded.drift?.warnings ?? [])]) rec.event('drift.warning', { warning: w });
  if (loaded.drift) {
    for (const m of loaded.drift.missing) rec.event('drift.missing', { ref: m.ref });
    for (const s of loaded.drift.stale) rec.event('drift.stale', { check: s.check, ref: s.ref });
  }

  input.onStarted?.(runId);
  return ctx;
}

/** JSON Schema of report.json, generated from the zod schema the pipeline validates with. */
export function reportJsonSchema(): object {
  return {
    ...z.toJSONSchema(ReportObjectSchema),
    description:
      'Final report written to report.json. Rule: when status is "blocked", questions must be non-empty; for any other status, questions must be empty.',
  };
}

/** Step 2: worktree, setup command, and the agent/settings files. */
async function provision(ctx: Ctx): Promise<void> {
  const { deps, st, runDir, checks, input } = ctx;
  // Aborted as the run was created: end it before any side effect (no worktree).
  throwIfAborted(input.signal);
  const lock = deps.lockProject ?? (<T>(fn: () => Promise<T>) => fn());
  await lock(
    () =>
      deps.git.createWorktree({
        repo: st.repoPath,
        path: st.worktreePath,
        branch: st.branch,
        baseSha: st.baseSha,
      }),
    input.signal,
  );
  if (checks.setup) {
    const logPath = join(runDir, 'logs', 'setup.log');
    const r = await deps.runShell({
      command: checks.setup,
      cwd: st.worktreePath,
      logPath,
      timeoutMs: input.config.policy.checkTimeoutMs,
      signal: input.signal,
      env: agentEnv(),
    });
    if (r.code !== 0 || r.timedOut) throw new Halt('failed', `Setup failed (see ${logPath})`);
  }
  await writeArtifact(runDir, 'report.schema.json', reportJsonSchema());
  await writeImplementerFiles(ctx);
}

const PROMPT_PLAN = (p: string) => `Read the planning brief at ${p} and follow it.`;
const PROMPT_PLAN_REVISE = (p: string) => `Read the revision brief at ${p} and follow it.`;

/** One more than the highest `plans/v<n>.md` in the run directory. */
async function nextPlanVersion(runDir: string): Promise<number> {
  return (await latestPlanVersion(runDir)) + 1;
}

/** The highest `plans/v<n>.md` in the run directory; 0 when there is none. */
async function latestPlanVersion(runDir: string): Promise<number> {
  const names = await readdir(join(runDir, 'plans')).catch(() => [] as string[]);
  return Math.max(0, ...names.map((n) => Number(/^v(\d+)\.md$/.exec(n)?.[1] ?? 0)));
}

/** How a planner turn starts: read-only tools, and everything else asks a human. */
function plannerStart(ctx: Ctx, planPath: string): Omit<ImplementerStartInput, 'prompt'> {
  const perms = plannerPermissions(planPath, ctx.reportPath);
  return {
    ...ctx.start,
    role: 'plan',
    settingsPath: join(ctx.runDir, 'planner-settings.json'),
    agentsPath: join(ctx.runDir, 'planner-agents.json'),
    permissionMode: 'default',
    allowedTools: perms.allowedTools,
    disallowedTools: perms.disallowedTools,
    onPermission: (message) => {
      const attach = ctx.plannerSession ? ctx.deps.adapter.describe(ctx.plannerSession) : null;
      ctx.rec.event('planner.waiting_for_human', {
        notice: `Planner needs your approval - attach: ${attach ?? '(session starting)'}`,
        message,
      });
      if (ctx.abandoned) return;
      ctx.rec.permissionWait(message, attach);
      ctx.stall?.agentState('blocked');
    },
  };
}

type PlanRead = { ok: true; plan: Plan } | { ok: false; errors: string[] };

async function readPlanFile(path: string): Promise<PlanRead> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return { ok: false, errors: [`The plan file was not written (${path})`] };
  }
  return parsePlan(text);
}

/** Stops the planner process; its conversation can still be resumed. */
async function stopPlanner(ctx: Ctx): Promise<void> {
  if (!ctx.plannerSession) return;
  try {
    await ctx.deps.adapter.stop(ctx.plannerSession);
  } catch (e) {
    ctx.rec.event('planner.stop_failed', { error: (e as Error).message });
  }
}

/**
 * Planning: a read-only planner session explores the repo and writes the next plan version
 * (`feedback` is the note that asked for it; null for the first). An invalid plan gets one
 * retry turn. The version is stored, a `plan_approval` item is opened, the planner is stopped
 * (its session id stays in run.json) and the run rests in `awaiting_plan_approval`.
 */
async function planStep(
  ctx: Ctx,
  feedback: string | null,
  /** A resume: a planner still working in its live terminal is waited on, not prompted again. */
  reattach = false,
  /**
   * A resume: the version whose turn is picked up again (the one after the last recorded
   * version), and whether that turn already finished (its plan and report are on disk), in
   * which case it is judged as it stands and nothing is sent.
   */
  resumeAt?: { n: number; finished: boolean },
): Promise<void> {
  const { deps, input, runDir } = ctx;
  if (input.description === undefined) throw new Error('This run has no description to plan');
  const n = resumeAt?.n ?? (await nextPlanVersion(runDir));
  let finished = resumeAt?.finished === true;
  await setStage(ctx, 'planning', n > 1 ? `version ${n}` : null);
  const planPath = join(runDir, 'plans', `v${n}.md`);
  const previous = n > 1 ? join(runDir, 'plans', `v${n - 1}.md`) : null;
  const templatePath = (await writeArtifact(runDir, 'inputs/plan-template.md', PLAN_TEMPLATE)).path;
  const brief = await writeArtifact(
    runDir,
    `briefs/plan-${n}.md`,
    renderPlannerBrief({
      description: input.description,
      planPath,
      templatePath,
      reportPath: ctx.reportPath,
      reportSchemaPath: join(runDir, 'report.schema.json'),
      feedback,
      previousPlanPath: previous,
    }),
  );
  const start = {
    ...plannerStart(ctx, planPath),
    onSession: (session: ImplementerSession) => recordSession(ctx, 'planner', session),
  };
  const plannerTarget = (): NudgeTarget => ({ session: () => ctx.plannerSession, start });
  const onSession = (session: ImplementerSession) => recordSession(ctx, 'planner', session);
  // One planner turn: the first starts the session, later ones continue it.
  const turn = async (prompt: string, kind: string) => {
    await writePlannerFiles(ctx);
    let outcome: TurnOutcome;
    const headBefore = await deps.git.headSha(ctx.st.worktreePath);
    if (finished) {
      // The planner finished while block-party was not looking: judge what it left.
      finished = false;
      outcome = { kind: 'report' };
      ctx.rec.event('resume.plan_accepted', { version: n });
    } else if (ctx.plannerSession) {
      const session = ctx.plannerSession;
      const tryAttach = reattach;
      reattach = false;
      outcome = await turnEnded(
        ctx,
        async (signal) => {
          const attached = tryAttach
            ? await deps.adapter.reattach?.(session, { ...start, prompt, signal })
            : null;
          if (attached) {
            ctx.rec.event('resume.reattached', { label: session.paneLabel, agent: 'planner' });
            return attached;
          }
          return deps.adapter.send(session, { ...start, prompt, signal }, prompt);
        },
        plannerTarget(),
      );
    } else {
      const started = await turnEnded(
        ctx,
        (signal) => deps.adapter.start({ ...start, prompt, onSession, signal }),
        plannerTarget(),
      );
      if (!ctx.plannerSession) onSession(started.session);
      ctx.plannerSession = started.session;
      await ctx.pending;
      outcome = started.outcome;
    }
    // A resume may have relaunched the pane under a new label.
    const label = ctx.plannerSession?.paneLabel ?? null;
    if (ctx.plannerSession && ctx.st.planner && ctx.st.planner.paneLabel !== label) {
      await patchState(ctx, { planner: { ...ctx.st.planner, paneLabel: label } });
    }
    await judgeTurn(ctx, outcome, kind, n, headBefore, { planner: true });
  };

  const plan = await inStage(
    ctx,
    'plan',
    n,
    { brief: brief.path, model: ctx.start.model },
    async () => {
      await turn(feedback ? PROMPT_PLAN_REVISE(brief.path) : PROMPT_PLAN(brief.path), 'plan');
      let read = await readPlanFile(planPath);
      if (!read.ok) {
        ctx.rec.event('plan.invalid', { version: n, errors: read.errors });
        const list = read.errors.map((e) => `- ${e}`).join('\n');
        await turn(
          `The plan at ${planPath} failed validation:\n${list}\n\nFix these in the same file, ` +
            'write report.json again (status "done"), and stop.',
          'plan-retry',
        );
        read = await readPlanFile(planPath);
        if (!read.ok) {
          throw new Halt(
            'blocked',
            `The plan is still invalid after one retry:\n- ${read.errors.join('\n- ')}`,
          );
        }
      }
      return read.plan;
    },
    (p) => ({ output: { version: n, planPath, title: p.title } }),
  );
  ctx.rec.addPlanVersion({
    version: n,
    path: planPath,
    contentHash: plan.contentHash,
    title: plan.title,
    createdBy: 'agent',
    feedback,
  });
  // Stopped while the run is still active, so a failure here still ends the run normally.
  await stopPlanner(ctx);
  await setStage(ctx, 'awaiting_plan_approval', `Plan version ${n} ready`);
  ctx.rec.openDecision(
    'plan_approval',
    PLAN_APPROVAL_TITLE,
    `${plan.title}: version ${n} of the plan is ready for your approval.`,
    null,
    PLAN_APPROVAL_OPTIONS,
  );
}

/**
 * Approves the latest plan version and implements from it: the plan's title, path and hash
 * go into the run, the version is approved (the others superseded), and the usual
 * implement, verify and publish steps follow.
 */
async function approvePlanStep(ctx: Ctx): Promise<void> {
  // The latest stored version (without a store, the latest file).
  const row = ctx.rec.listPlans().at(-1);
  const n = row?.version ?? (await latestPlanVersion(ctx.runDir));
  if (n === 0) throw new Error('This run has no plan to approve');
  const path = join(ctx.runDir, 'plans', `v${n}.md`);
  const read = await readPlanFile(path);
  if (!read.ok) throw new Error(`Invalid plan:\n- ${read.errors.join('\n- ')}`);
  const { plan } = read;
  if (row && row.contentHash !== plan.contentHash) {
    throw new Error(`Plan version ${n} changed after it was stored (hash mismatch)`);
  }
  // Still resting here, so a failure up to the stage move reopens the approval, and the
  // plan stays a draft: the approval is recorded only once the run has left rest.
  await setStage(ctx, 'implementing');
  if (!ctx.rec.approvePlan(n)) ctx.rec.event('plan.approval_unrecorded', { version: n });
  await patchState(ctx, {
    planPath: path,
    planHash: plan.contentHash,
    planVersion: n,
    title: plan.title,
  });
  ctx.rec.event('plan.approved', { version: n });
  ctx.plan = plan;
  ctx.planPath = path;
  ctx.briefBase = { ...ctx.briefBase, runTitle: plan.title, planPath: path, planVersion: n };
  await implement(ctx);
  await reviewAndVerify(ctx);
  await finishRun(ctx);
}

/** Step 3: write the implement brief and run the first turn. */
async function implement(ctx: Ctx): Promise<void> {
  const { deps, st } = ctx;
  // An approved plan's continuation has already moved the run here.
  if (ctx.st.stage !== 'implementing') await setStage(ctx, 'implementing');
  const brief = await writeArtifact(
    ctx.runDir,
    'briefs/implement-1.md',
    renderBrief({ ...ctx.briefBase, stage: 'implement' }),
  );
  await writeRulings(ctx);
  await writeImplementerFiles(ctx);
  const prevHead = await deps.git.headSha(st.worktreePath);
  const onSession = (session: ImplementerSession) => recordSession(ctx, 'implementer', session);
  await inStage(
    ctx,
    'implement',
    1,
    turnInput(ctx, brief.path),
    async () => {
      const { session, outcome } = await turnEnded(ctx, (signal) =>
        deps.adapter.start({
          ...ctx.start,
          prompt: PROMPT_IMPLEMENT(brief.path),
          onSession,
          signal,
        }),
      );
      if (!ctx.session) onSession(session);
      ctx.session = session;
      await ctx.pending;
      return judgeTurn(ctx, outcome, 'implement', 1, prevHead);
    },
    () => turnOutput(ctx, 'implement', 1),
  );
}

function turnInput(ctx: Ctx, briefPath: string) {
  return { brief: briefPath, model: ctx.start.model };
}

function turnOutput(ctx: Ctx, kind: string, n: number) {
  return { output: { report: join(ctx.runDir, 'reports', `${kind}-${n}.json`) } };
}

interface TurnChecks {
  /** Returns an error message when the report does not account for the findings. */
  validate?: (report: Report) => string | null;
  /** Whether this turn must have produced a new commit (default true). */
  requireCommit?: (report: Report) => boolean;
  /**
   * A planner turn: no commit is expected and nothing is recorded as implementer work, but
   * the worktree must still be clean.
   */
  planner?: boolean;
}

/**
 * Step 4: interpret a finished turn. Returns the accepted `done` report, or halts as blocked.
 * The consumed report file is moved to reports/<kind>-<n>.json so the next turn starts fresh.
 */
async function judgeTurn(
  ctx: Ctx,
  outcome: TurnOutcome,
  kind: string,
  n: number,
  prevHead: string,
  extra: TurnChecks = {},
): Promise<Report> {
  const { deps, st } = ctx;
  const planner = extra.planner === true;
  const who = planner ? 'Planner' : 'Implementer';
  if (outcome.kind !== 'report') {
    const why =
      outcome.kind === 'permission'
        ? `waiting for a permission decision: ${outcome.message}`
        : outcome.kind === 'exited'
          ? `exited: ${outcome.reason}`
          : outcome.kind === 'no_report'
            ? `finished without a report${outcome.detail ? ` (${outcome.detail})` : ''}`
            : 'timed out';
    throw new Halt('blocked', `${who} ${why} during ${kind}-${n}.`);
  }
  const read = await readReport(ctx.reportPath);
  if ('missing' in read) {
    throw new Halt('blocked', `${who} reported but report.json is missing (${kind}-${n}).`);
  }
  await mkdir(join(ctx.runDir, 'reports'), { recursive: true });
  await rename(ctx.reportPath, join(ctx.runDir, 'reports', `${kind}-${n}.json`)).catch(
    () => undefined,
  );
  if (!read.ok) {
    throw new Halt('blocked', `Invalid report.json (${kind}-${n}): ${read.error}.`);
  }
  const report = read.report;
  if (report.status === 'blocked') {
    for (const q of report.questions) ctx.rec.event('question', { question: q });
    throw new Halt(
      'blocked',
      `${who} is blocked and has questions: ${report.questions.join(' | ')}.`,
    );
  }
  if (report.status === 'partial') {
    throw new Halt('blocked', `${who} reported partial work: ${report.summary}.`);
  }
  const problem = extra.validate?.(report);
  if (problem) throw new Halt('blocked', `${problem}.`);

  const wt = st.worktreePath;
  if (!(await deps.git.isClean(wt))) {
    throw new Halt('blocked', `Worktree has uncommitted changes after ${kind}-${n}.`);
  }
  const head = await deps.git.headSha(wt);
  if (planner) {
    // A planner never commits; a moved HEAD means it changed the branch.
    if (head !== prevHead) {
      throw new Halt(
        'blocked',
        `Planner moved HEAD (${prevHead.slice(0, 7)} to ${head.slice(0, 7)}) during ${kind}-${n}.`,
      );
    }
    return report;
  }
  const needCommit = extra.requireCommit ? extra.requireCommit(report) : true;
  if (needCommit) {
    const commits = head === prevHead ? [] : await deps.git.commitsBetween(wt, prevHead, head);
    if (commits.length === 0) {
      throw new Halt('blocked', `No new commits after ${kind}-${n}.`);
    }
  }
  await patchState(ctx, { headSha: head });
  ctx.lastReport = report;
  ctx.reports.push({ kind, round: n, report });
  return report;
}

async function fixTurn(
  ctx: Ctx,
  kind: 'check-fix' | 'review-fix' | 'ci-fix' | 'verify-fix' | 'feedback',
  n: number,
  findingsPath: string,
  extra: TurnChecks,
): Promise<Report> {
  const { deps, st } = ctx;
  const rulingsPath = await writeRulings(ctx);
  await writeImplementerFiles(ctx);
  const brief = await writeArtifact(
    ctx.runDir,
    `briefs/${kind}-${n}.md`,
    renderBrief({ ...ctx.briefBase, stage: 'fix', kind, round: n, findingsPath, rulingsPath }),
  );
  await setStage(ctx, 'fixing', `${kind} ${n}`);
  const prevHead = await deps.git.headSha(st.worktreePath);
  const report = await inStage(
    ctx,
    kind,
    n,
    turnInput(ctx, brief.path),
    async () => {
      const outcome = await turnEnded(ctx, (signal) =>
        deps.adapter.send(
          ctx.session!,
          { ...ctx.start, prompt: PROMPT_FIX(brief.path), signal },
          PROMPT_FIX(brief.path),
        ),
      );
      return judgeTurn(ctx, outcome, kind, n, prevHead, extra);
    },
    () => turnOutput(ctx, kind, n),
  );
  ctx.lastFix = { from: prevHead, to: ctx.st.headSha ?? prevHead };
  return report;
}

/** Step 5: local CI on HEAD; failing checks go back to the implementer up to the cap. */
async function checksGreen(ctx: Ctx): Promise<void> {
  const { deps, input } = ctx;
  const policy = input.config.policy;
  for (;;) {
    const head = await deps.git.headSha(ctx.st.worktreePath);
    await setStage(ctx, 'checking', head.slice(0, 7));
    const checkRun = ctx.st.rounds.checkRuns + 1;
    await patchState(ctx, { rounds: { ...ctx.st.rounds, checkRuns: checkRun } });
    const res = await inStage(
      ctx,
      'checks',
      checkRun,
      { headSha: head },
      async () => {
        const r = await abortable(
          deps.runChecks({
            cwd: ctx.st.worktreePath,
            checks: ctx.checks.required,
            logDir: join(ctx.runDir, 'checks', head.slice(0, 7)),
            headSha: head,
            timeoutMs: policy.checkTimeoutMs,
            signal: input.signal,
          }),
          input.signal,
        );
        ctx.lastChecks = r;
        ctx.rec.event('checks.result', { head: head.slice(0, 7), passed: r.passed });
        return r;
      },
      (r) => {
        const failed = new Set(failedChecks(r.results));
        return {
          state: r.passed ? 'succeeded' : 'failed',
          output: {
            passed: r.passed,
            checks: r.results.map((c) => ({
              name: c.name,
              passed: !failed.has(c),
              logPath: c.logPath,
            })),
          },
        };
      },
    );
    if (res.passed) return;
    const names = failedChecks(res.results)
      .map((r) => r.name)
      .join(', ');
    const usedCheckFix = ctx.st.rounds.checkFix - ctx.fixBase.checkFix;
    if (usedCheckFix >= policy.maxCheckFixRounds) {
      throw new Halt(
        'blocked',
        `Local CI still failing (${names}) after ${usedCheckFix} fix round(s).`,
        true,
      );
    }
    const n = ctx.st.rounds.checkFix + 1;
    await patchState(ctx, { rounds: { ...ctx.st.rounds, checkFix: n } });
    const failures = await writeArtifact(
      ctx.runDir,
      `inputs/check-failures-${n}.md`,
      renderCheckFailures(res.results, head),
    );
    await fixTurn(ctx, 'check-fix', n, failures.path, {});
  }
}

/** Steps 6-7: Codex review, triage, and one (configurable) fix round for the fix set. */
async function reviewLoop(ctx: Ctx, opts: { skipChecks?: boolean } = {}): Promise<void> {
  const { deps, input } = ctx;
  const policy = input.config.policy;
  // A resume at the review has local CI passing on this head already: the first pass skips it.
  let skipChecks = opts.skipChecks === true;
  // A continuation numbers its reviews after the ones already done.
  for (let round = Math.max(0, ...ctx.rounds.map((r) => r.round)) + 1; ; round++) {
    if (skipChecks) skipChecks = false;
    else await checksGreen(ctx);
    const head = await deps.git.headSha(ctx.st.worktreePath);
    await setStage(ctx, 'reviewing', `round ${round}`);
    const outDir = join(ctx.runDir, 'reviews', `round-${round}`);
    // The reviewer reads the rulings file: put back what the database holds.
    await writeRulings(ctx);
    // Stored rows are the record of what a round found and how it ended; rounds from before
    // they existed have only the findings files, which ctx.rounds was built from.
    const prior = mergedPriorFindings(ctx.rounds, ctx.rec.listFindings(), ctx.rulings);
    const { rec } = await inStage(
      ctx,
      'review',
      round,
      { reviewedSha: head },
      async () => {
        const rr = await abortable(
          deps.reviewWithCodex({
            worktree: ctx.st.worktreePath,
            baseSha: ctx.st.baseSha,
            headSha: head,
            planPath: ctx.planPath,
            priorFindings: prior,
            outDir,
            round,
            ...(input.config.reviewer.model ? { model: input.config.reviewer.model } : {}),
            signal: input.signal,
          }),
          input.signal,
        );
        if (!rr.ok) throw new Halt('blocked', `Codex review failed: ${rr.error}`);
        const rec: ReviewRoundInput = {
          round,
          reviewedSha: head,
          summary: rr.output.summary,
          findings: rr.output.findings,
          resolutions: {},
        };
        ctx.rounds.push(rec);
        const blocking = rec.findings.filter((f) => triageOf(policy, f.severity) === 'auto_fix');
        ctx.rec.recordFindings(round, rec.findings, (f) => triageOf(policy, f.severity));
        ctx.rec.event('review.result', {
          round,
          findings: rec.findings.length,
          blocking: blocking.length,
        });
        return { rec, blocking };
      },
      (r) => {
        const bySeverity: Record<string, number> = {};
        for (const f of r.rec.findings) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
        return {
          output: {
            findings: r.rec.findings.length,
            blocking: r.blocking.length,
            summary: r.rec.summary,
            bySeverity,
            findingsPath: join(outDir, 'findings.json'),
          },
        };
      },
    );
    haltOnRepeatOfFixed(env, ctx, rec);
    const inherited = await inheritRulings(ctx, rec);
    if (ctx.st.rounds.reviewFix - ctx.fixBase.reviewFix >= policy.maxReviewFixRounds) {
      // Past the cap nothing new is fixed or asked. An upheld finding still gets its one
      // extra fix turn, so "fix it anyway" is never a no-op.
      reportNotAsked(ctx, rec, inherited);
      const upheld = buildFixSet(ctx, rec, inherited, new Set(), true);
      if (upheld.length === 0) {
        escalateUpheld(ctx);
        acceptReview(ctx, head, round);
        return;
      }
      await reviewFix(ctx, rec, upheld);
      continue;
    }
    const answeredFix = await askTriage(env, ctx, rec, inherited);
    const fixSet = buildFixSet(ctx, rec, inherited, answeredFix, false);
    if (fixSet.length === 0) {
      escalateUpheld(ctx);
      acceptReview(ctx, head, round);
      return;
    }
    await reviewFix(ctx, rec, fixSet);
  }
}

/**
 * Records that the loop is done with `head`: its review was clean, or what it found is
 * accepted (the fix cap, or findings the owner ruled on). A resume does not review it again.
 */
function acceptReview(ctx: Ctx, head: string, round: number): void {
  ctx.rec.event('review.accepted', { head, round });
}

/** Runs one fix turn for `items`, then rules on what it disputed and how broad it was. */
async function reviewFix(ctx: Ctx, rec: ReviewRoundInput, items: FixItem[]): Promise<void> {
  const n = ctx.st.rounds.reviewFix + 1;
  await patchState(ctx, { rounds: { ...ctx.st.rounds, reviewFix: n } });
  // Ids restart every round, so a finding from an earlier round goes by its key.
  const fileId = (i: FixItem) => (i.round === rec.round ? i.id : i.key);
  const findings = await writeArtifact(
    ctx.runDir,
    `inputs/findings-round-${rec.round}.json`,
    items.map((i) => ({ ...i.finding, id: fileId(i) })),
  );
  const duties = reviewFixDuties(env, ctx, items, fileId);
  const report = await fixTurn(ctx, 'review-fix', n, findings.path, duties.extra);
  await duties.after(report);
}

/**
 * The review loop, then the verify stage: what every pass that is about to publish or rest
 * goes through. Verify sends failures back to the implementer and the review loop runs again
 * on what it fixed, so this returns only when the head is reviewed and tested (or not tested
 * because no profile applies).
 */
async function reviewAndVerify(ctx: Ctx, opts: { skipChecks?: boolean } = {}): Promise<void> {
  await reviewLoop(ctx, opts);
  await verifyStage(ctx);
}

/** Tests the head, and while it fails sends it back and reviews the fix, up to the cap. */
async function verifyStage(ctx: Ctx): Promise<void> {
  while ((await verifyPass(ctx)) === 'fixed') await reviewLoop(ctx);
}

/**
 * One pass of testing: each matching profile gets its own environment and QA agent. Returns
 * `fixed` when something did not work and the implementer fixed it (the head moved), `done`
 * when the head was tested (or there was nothing to test it with).
 */
async function verifyPass(ctx: Ctx): Promise<'done' | 'fixed'> {
  const { deps, st } = ctx;
  const head = await deps.git.headSha(st.worktreePath);
  const { plan, files } = await verifyPlanFor(ctx, head);
  if (!plan.applies) {
    ctx.rec.event('verify.skipped', { reason: notTestedReason(plan), head });
    return 'done';
  }
  // A resume does not test again what was already tested on this head.
  const tested = new Set(verifiedProfiles(deps.store?.listStages(st.id) ?? [], head));
  const todo = plan.profiles.filter((p) => !tested.has(p.name));
  if (todo.length === 0) return 'done';
  const round = st.rounds.verifyRuns + 1;
  await patchState(ctx, { rounds: { ...ctx.st.rounds, verifyRuns: round } });
  await setStage(ctx, 'verifying', `round ${round}`);
  const summary = diffSummary(st.title, files);
  const failed: { profile: string; results: QaOutcome['results'] }[] = [];
  for (const profile of todo) {
    const out = await testProfile(ctx, profile, plan.criteria, round, head, summary);
    if (out.results.some((r) => r.result === 'fail')) {
      failed.push({ profile: profile.name, results: out.results });
    }
  }
  const failures = failed.map((f) => ({
    profile: f.profile,
    findings: verifyFindings(f.results, f.profile, head, `e2e_${f.profile}`),
  }));
  recordVerifyFailures(
    ctx,
    VERIFY_ROUND_BASE + round,
    todo.map((p) => p.name),
    failures,
  );
  if (failed.length === 0) return 'done';

  const criteria = [
    ...new Set(
      failed.flatMap((f) => f.results.filter((r) => r.result === 'fail')).map((r) => r.criterion),
    ),
  ];
  const used = ctx.st.rounds.verifyFix - ctx.fixBase.verifyFix;
  if (used >= ctx.verifyConfig.maxVerifyRounds) {
    throw new Halt(
      'blocked',
      `Still failing after ${used} fix round(s): ${criteria.join('; ')}`,
      true,
    );
  }
  const n = ctx.st.rounds.verifyFix + 1;
  await patchState(ctx, { rounds: { ...ctx.st.rounds, verifyFix: n } });
  const file = await writeArtifact(
    ctx.runDir,
    `inputs/verify-failures-${n}.json`,
    failures.flatMap((f) => f.findings),
  );
  await fixTurn(ctx, 'verify-fix', n, file.path, {});
  return 'fixed';
}

/**
 * Brings the stored e2e findings in line with a pass: an open one whose criterion works now
 * (in a profile that was tested again) is marked fixed; a criterion still failing keeps its
 * open finding and gets no second one; new failures are recorded open.
 */
function recordVerifyFailures(
  ctx: Ctx,
  round: number,
  tested: string[],
  failures: { profile: string; findings: Finding[] }[],
): void {
  const failing = new Set(
    failures.flatMap((f) => f.findings.map((x) => `${f.profile}\n${x.title}`)),
  );
  const open = ctx.rec.listFindings().filter((r) => isVerifyRound(r.round) && r.status === 'open');
  const stillOpen = new Set<string>();
  for (const row of open) {
    const key = `${findingProfile(row.body) ?? ''}\n${row.title}`;
    if (failing.has(key)) stillOpen.add(key);
    else if (tested.includes(findingProfile(row.body) ?? '')) {
      ctx.rec.setFindingStatus(row.round, row.id, 'fixed', 'Tested again: it works now');
    }
  }
  const fresh = failures.flatMap((f) =>
    f.findings.filter((x) => !stillOpen.has(`${f.profile}\n${x.title}`)),
  );
  if (fresh.length > 0) ctx.rec.recordFindings(round, fresh, () => 'auto_fix');
}

/** Why a profile could not be tested, in plain words; anything else is not ours to explain. */
function verifyHalt(ctx: Ctx, profile: string, e: unknown): unknown {
  // A cancel or a shutdown stops the work: its own handling explains the end.
  if (ctx.input.signal?.aborted) return e;
  if (e instanceof EnvironmentError) {
    // The error is usually the last thing the environment printed.
    const last = e.logTail
      .split('\n')
      .findLast((l) => l.trim() !== '')
      ?.trim()
      .slice(0, 200);
    const why = last ? `${last}…` : e.message;
    return new Halt(
      'blocked',
      `Couldn't start the ${profile} test environment: ${why} (log: ${e.logPath})`,
    );
  }
  if (e instanceof QaError) {
    const what = {
      driver_missing: "a tool it needs isn't available",
      agent_failed: 'the tester stopped before it finished',
      timeout: 'the tester ran out of time',
    }[e.code];
    return new Halt('blocked', `Couldn't test the ${profile} setup: ${what}. ${e.message}`);
  }
  return e;
}

/** One profile's environment and QA agent, as one recorded `verify` stage execution. */
async function testProfile(
  ctx: Ctx,
  profile: VerifyProfile,
  criteria: string[],
  round: number,
  head: string,
  summary: string,
): Promise<QaOutcome> {
  const { deps, st, input } = ctx;
  const v = deps.verify;
  const dir = join(ctx.runDir, 'verify', `round-${round}`, profile.name);
  await mkdir(dir, { recursive: true });
  const qa = v?.runQaAgent ?? runQaAgent;
  const start: StartEnvironmentOptions = {
    runId: st.id,
    profile,
    worktree: st.worktreePath,
    dir,
    ...(v?.database ? { database: v.database } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  };
  return inStage(
    ctx,
    'verify',
    round,
    { headSha: head, profile: profile.name },
    async () => {
      try {
        // A missing tool is found before the environment is started and paid for.
        for (const name of profile.drivers) {
          const problem = await v?.drivers[name]?.preflight?.();
          if (problem) throw new Halt('blocked', problem);
        }
        const out = await withEnvironment(
          start,
          (env) =>
            abortable(
              qa({
                adapter: v?.adapter ?? deps.adapter,
                runId: st.id,
                profile,
                env,
                drivers: v?.drivers ?? {},
                criteria,
                diffSummary: summary,
                planPath: st.planPath === '' ? null : st.planPath,
                worktree: st.worktreePath,
                dir,
                headSha: head,
                model: ctx.verifyConfig.model,
                timeoutMs: ctx.verifyConfig.timeoutMs,
                signal: input.signal,
              }),
              input.signal,
            ),
          v?.startEnvironment,
        );
        ctx.rec.recordVerifyResults(round, head, profile.name, out.results);
        ctx.rec.event('verify.result', {
          profile: profile.name,
          round,
          head,
          ...countResults(out.results),
          reportPath: out.reportPath,
          problems: out.problems,
        });
        return out;
      } catch (e) {
        throw verifyHalt(ctx, profile.name, e);
      }
    },
    (out) => {
      const n = countResults(out.results);
      return {
        state: n.fail > 0 ? 'failed' : 'succeeded',
        output: { profile: profile.name, ...n, reportPath: out.reportPath, problems: out.problems },
      };
    },
  );
}

/** Stops the implementer process; the conversation can still be resumed later. */
async function stopSession(ctx: Ctx): Promise<void> {
  if (!ctx.session) return;
  try {
    await ctx.deps.adapter.stop(ctx.session);
  } catch (e) {
    ctx.rec.event('implementer.stop_failed', { error: (e as Error).message });
  }
}

/**
 * The end of every successful pass: the run rests in `awaiting_review` with a `final_review`
 * inbox item. The implementer is stopped first, while the run is still active, so a failure
 * there still ends the run normally.
 */
async function restForReview(ctx: Ctx, note: string | null): Promise<void> {
  openUnresolvedDecision(ctx);
  await stopSession(ctx);
  await patchState(ctx, { sessionEnded: true });
  await setStage(ctx, 'awaiting_review', note);
  const pr =
    ctx.st.prNumber !== null
      ? `https://github.com/${ctx.st.owner}/${ctx.st.repo}/pull/${ctx.st.prNumber}`
      : null;
  const base = pr
    ? `${ctx.st.title} is ready for review: ${pr}`
    : `${ctx.st.title} is ready for review.`;
  const tested = await testedSummary(ctx);
  ctx.rec.openDecision(
    'final_review',
    FINAL_REVIEW_TITLE,
    tested ? `${base}\n${tested}` : base,
    null,
    FINAL_REVIEW_OPTIONS,
  );
}

/** The final review's line about testing, from what was stored for the current head. */
async function testedSummary(ctx: Ctx): Promise<string | null> {
  try {
    const head = await ctx.deps.git.headSha(ctx.st.worktreePath);
    const { plan } = await verifyPlanFor(ctx, head);
    return testedLine(ctx.rec.listVerifyResults(), head, plan);
  } catch {
    // The line is a courtesy: the review item matters more.
    return null;
  }
}

/** What the PR's "Tested" section says about `head`; left out when it cannot be worked out. */
async function testedForPrBody(ctx: Ctx, head: string): Promise<PrBodyInput['verify']> {
  try {
    const { plan } = await verifyPlanFor(ctx, head);
    return testedForPr(ctx.rec.listVerifyResults(), head, plan);
  } catch {
    return undefined;
  }
}

const CI_GAP_OPTIONS: DecisionOption[] = [
  { id: 'retry', label: 'Try another fix round' },
  { id: 'stop', label: 'Stop' },
];

/**
 * Step 8: push, draft PR, then wait for GitHub CI. When CI fails on a head that passed local
 * CI, the implementer gets the failures in a `ci-fix` round, local CI and review run again,
 * and the push repeats. Rounds are counted per pass (against `fixBase`); past the budget the
 * owner is asked whether to try another round or stop.
 */
async function publishAndWait(ctx: Ctx, opts: { startAtCi?: boolean } = {}): Promise<void> {
  // A resume after the push goes straight to waiting for CI.
  let pushed = opts.startAtCi === true;
  for (;;) {
    const failure = pushed ? await waitForPushedCi(ctx) : await publishOnce(ctx);
    pushed = false;
    if (!failure) return;
    const { input } = ctx;
    const max = input.config.policy.maxCiFixRounds;
    const used = ctx.st.rounds.ciFix - ctx.fixBase.ciFix;
    if (used >= max) await askCiGap(ctx, failure, used);
    const n = ctx.st.rounds.ciFix + 1;
    await patchState(ctx, { rounds: { ...ctx.st.rounds, ciFix: n } });
    const file = await writeArtifact(
      ctx.runDir,
      `inputs/ci-failures-${n}.md`,
      renderCiFailures(failure.checks, failure.head, ctx.lastChecks?.results ?? []),
    );
    await fixTurn(ctx, 'ci-fix', n, file.path, {});
    await reviewAndVerify(ctx);
  }
}

interface CiFailure {
  head: string;
  prNumber: number;
  checks: CiCheck[];
}

/** Opens the once-per-head informational `ci_gap` item. */
function openCiGapInfo(ctx: Ctx, failure: CiFailure, names: string): void {
  const short = failure.head.slice(0, 7);
  const title = `GitHub CI failed on ${short}`;
  const seen = ctx.deps.store?.listDecisions({ runId: ctx.st.id }) ?? [];
  if (seen.some((d) => d.kind === 'ci_gap' && d.title === title)) return;
  ctx.rec.openDecision(
    'ci_gap',
    title,
    `GitHub CI failed on ${short} after local CI passed: ${names}.`,
    attachCommand(ctx),
  );
}

/** Past the CI fix budget: asks whether to try another round; `stop` or a dismissal blocks. */
async function askCiGap(ctx: Ctx, failure: CiFailure, used: number): Promise<void> {
  const [id] = await openDecisions(
    env,
    ctx,
    'ci_gap',
    [
      {
        title: 'GitHub CI still failing',
        body:
          `GitHub CI still fails on ${failure.head.slice(0, 7)} after ${used} fix round(s) ` +
          `(PR #${failure.prNumber}). Try another fix round, or stop?`,
        options: CI_GAP_OPTIONS,
      },
    ],
    'GitHub CI still failing',
  );
  const [answer] = await awaitAnswers(env, ctx, [id!]);
  if (answer!.choice !== 'retry') {
    throw new Halt(
      'blocked',
      `Stopped at your request: GitHub CI keeps failing (PR #${failure.prNumber}).`,
    );
  }
}

/** The CI wait of a head that is already pushed (a resume after the push). */
async function waitForPushedCi(ctx: Ctx): Promise<CiFailure | null> {
  const { st } = ctx;
  if (st.prNumber === null) throw new Halt('blocked', 'The run has no pull request to wait on.');
  const head = await ctx.deps.git.headSha(st.worktreePath);
  const url = `https://github.com/${st.owner}/${st.repo}/pull/${st.prNumber}`;
  return afterPublish(ctx, { prNumber: st.prNumber, url }, head);
}

/** One push and CI wait. Returns the failure when GitHub CI failed; rests or halts otherwise. */
async function publishOnce(ctx: Ctx): Promise<CiFailure | null> {
  const { deps, st, input } = ctx;
  const wt = st.worktreePath;
  const head = await deps.git.headSha(wt);
  const last = ctx.rounds[ctx.rounds.length - 1];
  if (!(await deps.git.isClean(wt))) {
    throw new Halt('blocked', `Worktree is dirty before publishing.`);
  }
  if (!ctx.lastChecks?.passed || ctx.lastChecks.headSha !== head || last?.reviewedSha !== head) {
    throw new Halt(
      'blocked',
      `HEAD ${head.slice(0, 7)} is not the commit that passed local CI and was reviewed ` +
        `(CI: ${ctx.lastChecks?.headSha.slice(0, 7) ?? 'none'}, review: ${last?.reviewedSha.slice(0, 7) ?? 'none'}).`,
    );
  }
  await setStage(ctx, 'publishing');
  const body = renderPrBody({
    plan: ctx.plan,
    report: ctx.lastReport!,
    reports: ctx.reports,
    checks: ctx.lastChecks,
    reviewRounds: ctx.rounds,
    runId: st.id,
    verify: await testedForPrBody(ctx, head),
  });
  const repo = { owner: st.owner, repo: st.repo };
  const github = await deps.github();
  const pr = await inStage(
    ctx,
    'publish',
    ctx.st.rounds.feedback + 1,
    { headSha: head },
    async (): Promise<PublishResult> => {
      let pr: PublishResult;
      try {
        pr = await deps.publishRun({
          git: deps.git,
          github,
          repo,
          worktree: wt,
          branch: st.branch,
          base: st.baseRef,
          title: st.title,
          body,
          prNumber: st.prNumber,
          signal: input.signal,
        });
      } catch (e) {
        if (e instanceof PublishError) {
          // Record external effects that already happened (they survive an interrupt).
          if (e.done.prNumber !== undefined) await patchState(ctx, { prNumber: e.done.prNumber });
          ctx.rec.event('publish.stopped', {
            code: e.code,
            pushed: e.done.pushed,
            prNumber: e.done.prNumber,
          });
          throw new Halt('blocked', `Publish failed (${e.code}): ${e.message}`);
        }
        throw e;
      }
      await patchState(ctx, { prNumber: pr.prNumber });
      ctx.rec.event('pr', { number: pr.prNumber, url: pr.url });
      return pr;
    },
    (p) => ({ output: { prNumber: p.prNumber, url: p.url } }),
  );
  return afterPublish(ctx, pr, head);
}

/** What follows a push: rest for review, or wait for GitHub CI. Returns the failure of a red CI. */
async function afterPublish(
  ctx: Ctx,
  pr: { prNumber: number; url: string },
  head: string,
): Promise<CiFailure | null> {
  const { deps, st, input } = ctx;
  const github = await deps.github();
  const repo = { owner: st.owner, repo: st.repo };
  if (!input.config.waitForCi) {
    await restForReview(ctx, `PR #${pr.prNumber} ${pr.url}`);
    return null;
  }

  await setStage(ctx, 'waiting_ci', `PR #${pr.prNumber}`);
  const ci = await inStage(
    ctx,
    'wait-ci',
    ctx.st.rounds.feedback + 1,
    { prNumber: pr.prNumber, headSha: head },
    () =>
      abortable(deps.waitForCi({ github, repo, sha: head, signal: input.signal }), input.signal),
    (r) => ({
      state: r.state === 'failure' ? 'failed' : r.state === 'timeout' ? 'blocked' : 'succeeded',
      output: { state: r.state },
    }),
  );
  if (ci.state === 'failure') {
    const failed = failedCiChecks(ci.checks);
    const names = failed.map((c) => codeSpan(c.name)).join(', ');
    ctx.rec.event('ci.failed', {
      head: head.slice(0, 7),
      checks: failed.map((c) => oneLine(c.name)),
    });
    openCiGapInfo(
      ctx,
      { head, prNumber: pr.prNumber, checks: ci.checks },
      names || 'unnamed check',
    );
    return { head, prNumber: pr.prNumber, checks: ci.checks };
  }
  if (ci.state === 'timeout') {
    throw new Halt('blocked', `Timed out waiting for GitHub CI on PR #${pr.prNumber}.`);
  }
  await restForReview(ctx, `PR #${pr.prNumber} ${pr.url} (CI: ${ci.state})`);
  return null;
}

export type ContinueEntry =
  /** `findingKeys`: the findings the text asks the implementer to resolve (by key). */
  | { kind: 'feedback'; text: string; findingKeys?: string[] }
  | { kind: 'approve' }
  | { kind: 'plan_approve' }
  | { kind: 'plan_revise'; note: string }
  /** Ends a resting run: moves it to `cancelled` and closes its open question. */
  | { kind: 'cancel' }
  /**
   * Picks up an `interrupted` or `blocked` run where its evidence says it got to. `keep`
   * accepts the worktree as it is (uncommitted changes, moved HEAD) after the owner was asked.
   */
  | { kind: 'resume'; keep?: boolean };

/** Header of a feedback file: what the implementer is asked to do with the text below it. */
function feedbackHeader(withFindings: boolean): string {
  return `# Feedback from your human reviewer

The pull request is ready, and your human sent it back with the feedback below. Address every
item: change the code (and tests) where the feedback is right, and explain where you
disagree.

In report.json set \`feedbackOutcome\` to \`"changed"\` when you committed changes, or to
\`"no_changes"\` when you answered every item without changing anything (no commit is needed
then; say why in \`summary\`). ${
    withFindings
      ? `Every finding listed below goes into \`findingResolutions\`: use its key (such as
\`r1:f_2\`) as \`findingId\` and resolve it as \`fixed\`, \`disputed\` or \`deferred\` with a
note. Reviewer comments need no resolution.`
      : 'Findings do not apply here: leave `findingResolutions` empty.'
  }

---

`;
}

/**
 * Continues a run that is resting. In `awaiting_plan_approval`: `plan_approve` implements from
 * the latest plan version, and `plan_revise` resumes the planner with the note for the next
 * version. In `awaiting_review`: approval completes it; feedback goes
 * to the same implementer session, then local CI, review, a push to the same PR and CI again,
 * and the run rests for review once more. A failure after the run leaves rest ends it as in
 * `runPipeline`; a failure before that reopens the question (the final review or the plan
 * approval), so the answer can be retried.
 */
/** What the resume logic (`resume.ts`) borrows from this file. */
const resumeSteps: ResumeSteps = {
  setStage,
  patchState,
  planStep,
  implement,
  judgeTurn,
  inStage,
  turnEnded,
  reviewLoop,
  reviewAndVerify,
  verifyStage,
  finishRun,
  publishAndWait,
  restForReview,
  requireOpenPr,
  loopEnv: env,
  halt: (note) => new Halt('blocked', note),
};

export async function continueRun(
  runId: string,
  entry: ContinueEntry,
  deps: PipelineDeps,
  signal?: AbortSignal,
): Promise<RunOutcome> {
  const runDir = (deps.paths?.runDir ?? ((id: string) => defaultRunDir(id)))(runId);
  let ctx: Ctx | undefined;
  try {
    if (entry.kind === 'approve') {
      // Approving needs only the run's state: no plan, config or checks.
      const st = await loadRunState(runDir);
      if (st.stage !== 'awaiting_review') {
        throw new Error(`Run ${runId} is not waiting for review (stage: ${st.stage})`);
      }
      const rec = new RunRecorder(deps.createLog(runDir), deps.store);
      rec.resume(st);
      const light = { st, runDir, rec, deps };
      // A failure here leaves the run resting: the catch below reopens the review.
      throwIfAborted(signal);
      await setStage(light, 'complete', 'Approved');
      return outcomeFromState(light.st, runDir);
    }
    if (entry.kind === 'cancel') {
      const st = await loadRunState(runDir);
      const stopped = canResume(st.stage);
      if (!isResting(st.stage) && !stopped) {
        throw new Error(`Run ${runId} is not resting or stopped (stage: ${st.stage})`);
      }
      const rec = new RunRecorder(deps.createLog(runDir), deps.store);
      rec.resume(st);
      const light = {
        st,
        runDir,
        rec,
        deps,
        // A stopped run's terminal may still be open (the server died, its terminal did not).
        ...(stopped && st.implementer
          ? {
              session: {
                mode: st.implementer.mode,
                sessionId: st.implementer.sessionId,
                cwd: st.worktreePath,
                ...(st.implementer.paneLabel ? { paneLabel: st.implementer.paneLabel } : {}),
              },
            }
          : {}),
        ...(stopped && st.planner
          ? {
              plannerSession: {
                mode: st.planner.mode,
                sessionId: st.planner.sessionId,
                cwd: st.worktreePath,
                ...(st.planner.paneLabel ? { paneLabel: st.planner.paneLabel } : {}),
              },
            }
          : {}),
      };
      // Any stage execution a dead process left open is closed with the run.
      if (stopped) closeStaleStages(light);
      await stopAgentsForCancel(light);
      rec.event('run.cancelled', { stage: st.stage });
      // Closes the open question too (a terminal stage).
      await setStage(
        light,
        'cancelled',
        stopped ? 'Cancelled while stopped' : 'Cancelled while waiting for review',
        false,
        stopped,
      );
      return outcomeFromState(light.st, runDir);
    }
    if (entry.kind === 'resume') {
      await syncStoppedState(runId, runDir, deps);
      ctx = await loadContext(runId, deps, signal, 'resumable');
      // The owner is claimed now; a resume that stops before the run moves releases it again.
      ctx.rec.resume(ctx.st);
      throwIfAborted(signal);
      await resumeRun(ctx, entry, resumeSteps);
      return outcomeOf(ctx);
    }
    if (entry.kind === 'plan_approve' || entry.kind === 'plan_revise') {
      ctx = await loadContext(runId, deps, signal);
      if (ctx.st.stage !== 'awaiting_plan_approval') {
        throw new Error(`Run ${runId} is not waiting for plan approval (stage: ${ctx.st.stage})`);
      }
      ctx.rec.resume(ctx.st);
      // A shutdown here keeps the run resting, and its question reopens.
      throwIfAborted(signal);
      if (entry.kind === 'plan_revise') await planStep(ctx, entry.note);
      else await approvePlanStep(ctx);
      return outcomeOf(ctx);
    }
    ctx = await loadContext(runId, deps, signal);
    if (ctx.st.stage !== 'awaiting_review') {
      throw new Error(`Run ${runId} is not waiting for review (stage: ${ctx.st.stage})`);
    }
    ctx.rec.resume(ctx.st);
    const n = ctx.st.rounds.feedback + 1;
    throwIfAborted(signal);
    await setStage(ctx, 'fixing', `feedback ${n}`);
    await requireOpenPr(ctx);
    await patchState(ctx, { rounds: { ...ctx.st.rounds, feedback: n }, sessionEnded: false });
    // The findings the reviewer sent, as fix items (a key this run does not know is ignored).
    const items = (entry.findingKeys ?? []).flatMap((key) => {
      const found = findingOfKey(ctx!, key);
      return found ? [fixItem(found.round, found.finding)] : [];
    });
    const file = await writeArtifact(
      ctx.runDir,
      `inputs/feedback-${n}.md`,
      feedbackHeader(items.length > 0) + entry.text,
    );
    // Which keys were sent, so the report can be checked against them.
    await writeArtifact(
      ctx.runDir,
      `inputs/feedback-${n}.keys.json`,
      items.map((i) => i.key),
    );
    const duties = feedbackDuties(env, ctx, items);
    const report = await fixTurn(ctx, 'feedback', n, file.path, duties.extra);
    await duties.after(report);
    await reviewAndVerify(ctx);
    await finishRun(ctx);
  } catch (e) {
    if (ctx) {
      await endRun(ctx, e);
      return outcomeOf(ctx);
    }
    // No context yet (nothing was loaded or moved): if the run is still resting, offer the
    // review again, then tell the caller.
    await reopenIfResting(runId, runDir, deps, e, entry.kind === 'resume');
    throw e;
  }
  return outcomeOf(ctx);
}

/** Feedback on a PR that is closed or merged would push to nothing: halt before any work. */
async function requireOpenPr(ctx: Ctx): Promise<void> {
  const { st } = ctx;
  if (st.prNumber == null) return;
  const github = await ctx.deps.github();
  const pr = await abortable(
    github.getPr({ owner: st.owner, repo: st.repo }, st.prNumber),
    ctx.input.signal,
  );
  if (pr.state !== undefined && pr.state !== 'open') {
    throw new Halt(
      'blocked',
      `Publish failed (pr_closed): PR #${pr.number} is ${pr.state}; not opening a second one for ${st.branch}.`,
    );
  }
}

function outcomeFromState(st: RunState, runDir: string): RunOutcome {
  return {
    runId: st.id,
    runDir,
    stage: st.stage as RunOutcome['stage'],
    note: st.stageNote,
    prNumber: st.prNumber,
  };
}

/** A continuation failed before it had a context: reopen the run's question if it rests. */
/**
 * The database is authoritative for a stopped run: a process killed with -9 never wrote its
 * `interrupted` stage to run.json. Patches run.json to match before the resume loads it.
 */
async function syncStoppedState(runId: string, runDir: string, deps: PipelineDeps): Promise<void> {
  const row = deps.store?.getRun(runId);
  if (!row || !canResume(row.stage)) return;
  const st = await loadRunState(runDir);
  if (st.stage === row.stage) return;
  await saveRunState(runDir, {
    ...st,
    stage: row.stage as RunState['stage'],
    stageNote: row.stageNote,
  });
}

async function reopenIfResting(
  runId: string,
  runDir: string,
  deps: PipelineDeps,
  e: unknown,
  wasResume = false,
): Promise<void> {
  try {
    // A resume that failed before it had a context (say, run.json could not be loaded): the
    // run is still stopped, so its question comes back, whatever run.json says.
    const row = deps.store?.getRun(runId);
    if (row && canResume(row.stage) && wasResume) {
      const rec = new RunRecorder(deps.createLog(runDir), deps.store);
      rec.attach(runId);
      const interrupted = row.stage === 'interrupted';
      rec.event('resume.failed', { reason: (e as Error).message });
      const open = deps.store?.listDecisions({ runId, status: 'open' }) ?? [];
      if (!open.some((d) => d.kind === (interrupted ? 'interrupted' : 'blocked'))) {
        rec.openDecision(
          interrupted ? 'interrupted' : 'blocked',
          interrupted ? 'Run interrupted' : 'Run blocked',
          `${row.title} could not be resumed: ${(e as Error).message}`,
          null,
          RESUME_OPTIONS,
        );
      }
      return;
    }
    const st = await loadRunState(runDir);
    if (!restDecisionFor(st.stage)) return;
    const rec = new RunRecorder(deps.createLog(runDir), deps.store);
    rec.attach(runId);
    rec.reopenRestDecision(st.stage, (e as Error).message);
  } catch {
    // run.json is unreadable too: nothing here can say what the run needs.
  }
}
