import { useCallback, useEffect, useRef, useState } from 'react';
import { canResume, isResting, isTerminal, type RunStage } from '../../core/run/machine';
import { api, openStream } from '../api';
import { runProject } from '../lib/home';
import { evidenceFor, headLine, staleLines } from '../lib/evidence';
import { prHref, relativeTime } from '../lib/route';
import { planActions, plannerAttach, stageNoteLabel } from '../lib/plans';
import {
  isNoisyEvent,
  isSandboxed,
  lastActivityLabel,
  mayHaveLegacyPlan,
  stageStrip,
  summarizeEvent,
  testingSkipped,
  type StripState,
} from '../lib/runView';
import type {
  AcceptanceItem,
  PlanVersion,
  ReviewRound,
  RunDetailResponse,
  RunEvent,
  RunFindings,
  RunPlan,
  StageRow,
  VerifyRound,
} from '../types';
import { AppFooter, headingText, linkButton, sectionHeading, TopBar } from './AppShell';
import { DecisionItem } from './DecisionItem';
import { PlanPanel, panelHasControls } from './PlanPanel';
import { listClass } from './PickerShell';
import { AcceptanceSection, EvidenceSection, PlanSection } from './RunEvidence';
import { RunTerminalSection } from './RunTerminalSection';
import { StageBadge } from './StageBadge';
import { VerifyPanel } from './VerifyPanel';

const EVENT_PAGE = 2000;
/** Run-event types after which stage rows or decisions have likely changed. */
const REFETCH_TYPES = new Set([
  'stage',
  'checks.result',
  'review.result',
  'verify.result',
  'verify.skipped',
  'pr',
  'publish.stopped',
  'run.interrupted',
  'question',
  'triage.answered',
  'dispute.answered',
  'decision.answered',
]);

const STRIP_CLASS: Record<StripState, string> = {
  pending: 'border-line text-muted',
  skipped: 'border-line text-muted opacity-60',
  running: 'border-info bg-info-soft text-info',
  waiting: 'border-warning bg-warning-soft text-warning',
  done: 'border-success bg-success-soft text-success',
  failed: 'border-error bg-error-soft text-error',
  blocked: 'border-error bg-error-soft text-error',
  cancelled: 'border-line bg-surface-elevated text-muted',
  stopped: 'border-line bg-surface-elevated text-muted',
};

const clock = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour12: false });
};

/** Review and review-fix executions, so the findings are refetched when one changes. */
const reviewSignature = (stages: StageRow[]): string =>
  stages
    .filter((s) => s.kind === 'review' || s.kind === 'review-fix')
    .map((s) => `${s.id}:${s.state}`)
    .join(',');

/** Verify executions, so the results are refetched when one changes. */
const verifySignature = (stages: StageRow[]): string =>
  stages
    .filter((s) => s.kind === 'verify')
    .map((s) => `${s.id}:${s.state}`)
    .join(',');

/** Criteria of the plan that are met; extra report entries are not counted. */
const metCount = (items: AcceptanceItem[] | null) => {
  const planned = (items ?? []).filter((i) => !i.extra);
  return { met: planned.filter((i) => i.status === 'met').length, total: planned.length };
};

function Strip({
  detail,
  acceptance,
  plans,
  events,
}: {
  detail: RunDetailResponse;
  acceptance: AcceptanceItem[] | null;
  plans: PlanVersion[] | null;
  events: RunEvent[];
}) {
  // Without plan versions (still loading, or an old run) the strip works it out from the stages.
  const approved = plans && plans.length > 0 ? plans.some((p) => p.status === 'approved') : null;
  const items = stageStrip(
    detail.stages,
    detail.run,
    metCount(acceptance),
    approved,
    testingSkipped(detail.stages, events),
  );
  return (
    <ol className="mb-6 flex flex-wrap gap-2" aria-label="Stages">
      {items.map((i) => (
        <li
          key={i.key}
          className={`rounded-md border px-2.5 py-1 text-sm ${STRIP_CLASS[i.state]}`}
          data-state={i.state}
        >
          <span className="font-medium">{i.label}</span>{' '}
          <span className="text-xs">
            {i.text ?? i.state}
            {i.count > 1 ? ` x${i.count}` : ''}
            {i.ciFixes ? ` · ${i.ciFixes} CI fix${i.ciFixes === 1 ? '' : 'es'}` : ''}
            {i.met ? ` · criteria ${i.met.met}/${i.met.total}` : ''}
          </span>
        </li>
      ))}
    </ol>
  );
}

function Activity({ events }: { events: RunEvent[] }) {
  const [showAgent, setShowAgent] = useState(false);
  const noisy = events.filter((e) => isNoisyEvent(e.type)).length;
  const shown = showAgent ? events : events.filter((e) => !isNoisyEvent(e.type));
  return (
    <section className="mb-8" aria-labelledby="activity">
      <div className="mb-2 flex items-baseline gap-3">
        <h2 id="activity" className={headingText}>
          Activity
        </h2>
        <span className="flex-1" />
        {noisy > 0 && (
          <button
            type="button"
            className="text-sm text-accent hover:underline"
            aria-expanded={showAgent}
            onClick={() => setShowAgent((s) => !s)}
          >
            {showAgent ? 'Hide' : 'Show'} {noisy} agent event{noisy === 1 ? '' : 's'}
          </button>
        )}
      </div>
      {shown.length === 0 ? (
        <p className="rounded-md border border-line px-3 py-3 text-sm text-muted">
          No activity yet.
        </p>
      ) : (
        <ol className={listClass}>
          {shown.map((e) => (
            <li
              key={e.id}
              title={e.type}
              className={`flex flex-wrap items-baseline gap-x-3 px-3 py-1 text-sm ${isNoisyEvent(e.type) ? 'text-muted' : ''}`}
            >
              <time className="font-mono text-xs text-muted" dateTime={e.ts} title={e.ts}>
                {clock(e.ts)}
              </time>
              <span className="min-w-0 break-words">{summarizeEvent(e)}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

/** One run in full: loaded once, then kept live by the run's event stream. */
export function RunView({ id }: { id: string }) {
  const [detail, setDetail] = useState<RunDetailResponse | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [plan, setPlan] = useState<RunPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [plans, setPlans] = useState<PlanVersion[] | null>(null);
  const [plansError, setPlansError] = useState<string | null>(null);
  const [acceptance, setAcceptance] = useState<AcceptanceItem[] | null>(null);
  const [rounds, setRounds] = useState<ReviewRound[] | null>(null);
  const [findingsError, setFindingsError] = useState<string | null>(null);
  const [verifyRounds, setVerifyRounds] = useState<VerifyRound[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cancelNote, setCancelNote] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [resuming, setResuming] = useState(false);
  const refetchRef = useRef<() => void>(() => {});
  const [reloadKey, setReloadKey] = useState(0);
  // Re-renders every 30 s so "Last activity" stays current.
  const [clockNow, setClockNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setClockNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const ctrl = new AbortController();
    const alive = () => !ctrl.signal.aborted;
    let lastEventId = 0;
    let signature: string | null = null;
    // Plans are refetched when the stage or the latest plan version changes.
    let planSignature: string | null = null;
    let plansSeq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    // A response older than the newest request must not overwrite a newer one.
    let findingsSeq = 0;
    let acceptanceSeq = 0;
    let acceptanceSignature: string | null = null;
    let detailSeq = 0;
    let verifySeq = 0;
    let verifySig: string | null = null;

    const loadVerify = () => {
      const seq = ++verifySeq;
      return api<{ rounds: VerifyRound[] }>(`/api/runs/${id}/verify`).then(
        (r) => alive() && seq === verifySeq && setVerifyRounds(r.rounds),
        () => {
          // Shown as absent; the next change of verify stages tries again.
          if (alive() && seq === verifySeq) verifySig = null;
        },
      );
    };

    const refreshVerify = (d: RunDetailResponse) => {
      const sig = verifySignature(d.stages);
      if (sig === verifySig) return;
      verifySig = sig;
      void loadVerify();
    };

    const loadFindings = () => {
      const seq = ++findingsSeq;
      return api<RunFindings>(`/api/runs/${id}/findings`).then(
        (f) => {
          if (!alive() || seq !== findingsSeq) return;
          setRounds(f.rounds);
          setFindingsError(null);
        },
        (e: Error) => alive() && seq === findingsSeq && setFindingsError(e.message),
      );
    };

    const loadAcceptance = () => {
      const seq = ++acceptanceSeq;
      return api<{ criteria: AcceptanceItem[] }>(`/api/runs/${id}/acceptance`).then(
        (r) => alive() && seq === acceptanceSeq && setAcceptance(r.criteria),
        () => {
          // Shown as absent; the next change of stages or plan tries again.
          if (alive() && seq === acceptanceSeq) acceptanceSignature = null;
        },
      );
    };

    /** Reports and the approved plan change with stage rows and the plan version. */
    const refreshAcceptance = (d: RunDetailResponse) => {
      const sig = `${d.run.planVersion ?? ''}|${d.stages.map((s) => `${s.id}:${s.state}`).join(',')}`;
      if (sig === acceptanceSignature) return;
      acceptanceSignature = sig;
      void loadAcceptance();
    };

    const loadPlans = (stage: RunStage, stages: readonly StageRow[]) => {
      const seq = ++plansSeq;
      return api<{ plans: PlanVersion[] }>(`/api/runs/${id}/plans`).then(
        async (r) => {
          if (!alive() || seq !== plansSeq) return;
          setPlans(r.plans);
          setPlansError(null);
          // A run from before plan versions has only its plan file.
          if (r.plans.length === 0 && stage !== 'planning' && stage !== 'setup') {
            if (!mayHaveLegacyPlan(stage, stages)) {
              // Nothing was ever written, so there is no file to ask for.
              setPlanError('plan not found');
              return;
            }
            await api<RunPlan>(`/api/runs/${id}/plan`).then(
              (p) => {
                if (!alive() || seq !== plansSeq) return;
                setPlan(p);
                setPlanError(null);
              },
              (e: Error) => alive() && seq === plansSeq && setPlanError(e.message),
            );
          }
        },
        (e: Error) => {
          if (!alive() || seq !== plansSeq) return;
          setPlansError(e.message);
          // So the next frame tries again.
          planSignature = null;
        },
      );
    };

    const refreshPlans = (d: RunDetailResponse) => {
      const sig = `${d.run.stage}|${d.run.planVersion ?? ''}`;
      if (sig === planSignature) return;
      planSignature = sig;
      void loadPlans(d.run.stage, d.stages);
    };

    const loadDetail = () => {
      const seq = ++detailSeq;
      return api<RunDetailResponse>(`/api/runs/${id}`).then(
        (d) => {
          if (!alive() || seq !== detailSeq) return;
          setDetail(d);
          setError(null);
          refreshPlans(d);
          refreshAcceptance(d);
          refreshVerify(d);
          const sig = reviewSignature(d.stages);
          if (sig !== signature) {
            signature = sig;
            void loadFindings();
          }
        },
        (e: Error) => alive() && seq === detailSeq && setError(e.message),
      );
    };

    // Several triggers close together (a stage frame and a run frame) cost one fetch.
    refetchRef.current = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void loadDetail(), 100);
    };

    const start = async () => {
      setError(null);
      try {
        const seq = ++detailSeq;
        const first = await api<RunDetailResponse>(`/api/runs/${id}`);
        if (!alive()) return;
        if (seq === detailSeq) setDetail(first);
        signature = reviewSignature(first.stages);
        void loadFindings();
        refreshPlans(first);
        refreshAcceptance(first);
        refreshVerify(first);
        const all: RunEvent[] = [];
        for (;;) {
          const page = await api<{ events: RunEvent[]; lastId: number }>(
            `/api/runs/${id}/events?after=${lastEventId}&limit=${EVENT_PAGE}`,
          );
          all.push(...page.events);
          lastEventId = page.lastId;
          if (page.events.length < EVENT_PAGE) break;
        }
        if (!alive()) return;
        setEvents(all);
      } catch (e) {
        if (alive()) setError((e as Error).message);
        return;
      }
      // Resumes after the loaded events, so none is missed or repeated.
      void openStream(
        `/api/runs/${id}/stream?after=${lastEventId}`,
        (msg) => {
          if (msg.event === 'run-event') {
            const ev = JSON.parse(msg.data) as RunEvent;
            if (ev.id <= lastEventId) return;
            lastEventId = ev.id;
            setEvents((cur) => [...cur, ev]);
            if (REFETCH_TYPES.has(ev.type)) refetchRef.current();
          } else if (msg.event === 'run') {
            refetchRef.current();
          }
        },
        ctrl.signal,
      );
    };
    void start();

    return () => {
      ctrl.abort();
      clearTimeout(timer);
      refetchRef.current = () => {};
    };
  }, [id, reloadKey]);

  const run = detail?.run;
  useEffect(() => {
    if (!run) return;
    document.title = `${run.title} - block-party`;
    return () => {
      document.title = 'block-party';
    };
  }, [run?.title]);

  const ev = evidenceFor(run?.headSha ?? null, detail?.stages ?? [], rounds);
  const headSummary = { line: headLine(ev), stale: staleLines(ev) };

  const dismiss = useCallback((decisionId: number) => {
    api<{ changed: boolean }>(`/api/inbox/${decisionId}/dismiss`, { method: 'POST' }).then(
      () => refetchRef.current(),
      (e: Error) => setError(e.message),
    );
  }, []);

  const resumeRun = () => {
    setResuming(true);
    setCancelNote(null);
    api<{ resumed: boolean }>(`/api/runs/${id}/resume`, { method: 'POST' }).then(
      () => {
        setResuming(false);
        refetchRef.current();
      },
      (e: Error) => {
        setResuming(false);
        setError(e.message);
      },
    );
  };

  const cancel = () => {
    setCancelling(true);
    setCancelNote(null);
    api<{ cancelled: boolean; state?: string }>(`/api/runs/${id}/cancel`, { method: 'POST' }).then(
      (r) => {
        setCancelling(false);
        if (r.state === 'cancelling') {
          setCancelNote('Cancelling — this can take a moment while a push finishes.');
        } else if (!r.cancelled) {
          setCancelNote(
            'This run has already finished or ended another way, so it could not be cancelled.',
          );
        }
        refetchRef.current();
      },
      (e: Error) => {
        setCancelling(false);
        setError(e.message);
      },
    );
  };

  if (!detail || !run) {
    return (
      <div className="mx-auto max-w-4xl px-4 py-6">
        <TopBar />
        {error ? (
          <p role="alert" className="rounded-md bg-error-soft px-3 py-2 text-sm text-error">
            {error}{' '}
            <button type="button" className="underline" onClick={() => setReloadKey((k) => k + 1)}>
              Retry
            </button>
          </p>
        ) : (
          <p className="text-muted">Loading…</p>
        )}
        <AppFooter />
      </div>
    );
  }

  const project = runProject(run);
  const working = !isTerminal(run.stage) && !isResting(run.stage);
  const activity = lastActivityLabel(events, clockNow);
  // The plan panel carries the plan approval's buttons, so the list leaves it out.
  const planDecision = planActions(run, detail.decisions);
  const panelShown = plans !== null && (plans.length > 0 || run.stage === 'planning' || plansError);
  const open = detail.decisions.filter(
    (d) => d.status === 'open' && !(d === planDecision && panelHasControls(plans, planDecision)),
  );
  const answered = detail.decisions.filter((d) => d.status === 'answered' && d.options !== null);

  return (
    <div className="mx-auto max-w-4xl px-4 py-6">
      <TopBar />
      {error && (
        <p role="alert" className="mb-3 rounded-md bg-error-soft px-3 py-2 text-sm text-error">
          {error}{' '}
          <button type="button" className="underline" onClick={() => setReloadKey((k) => k + 1)}>
            Retry
          </button>
        </p>
      )}
      <header className="mb-5">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="text-xl font-semibold">{run.title}</h1>
          <StageBadge stage={run.stage} />
          <span className="flex-1" />
          {canResume(run.stage) && (
            <button
              type="button"
              className={linkButton}
              disabled={resuming}
              onClick={resumeRun}
              title="Picks the run up where it stopped, without redoing finished work"
            >
              {resuming ? 'Resuming…' : 'Resume'}
            </button>
          )}
          {(!isTerminal(run.stage) || canResume(run.stage)) && (
            <button
              type="button"
              className={linkButton}
              disabled={cancelling}
              onClick={cancel}
              title="Stops the run for good. Your files and branch are kept."
            >
              {cancelling ? 'Cancelling…' : 'Cancel run'}
            </button>
          )}
        </div>
        {stageNoteLabel(run) && <p className="mt-1 text-sm text-muted">{stageNoteLabel(run)}</p>}
        {run.queue && (
          <p className="mt-1 text-sm text-muted">
            Number {run.queue.position} in line. It starts by itself when another run finishes or
            waits for you.
          </p>
        )}
        {cancelNote && <p className="mt-1 text-sm text-warning">{cancelNote}</p>}
        <div className="mt-1 flex flex-wrap gap-x-3 text-sm text-muted">
          {project && (
            <span>
              {project.owner}/{project.repo}
            </span>
          )}
          <span className="font-mono text-xs">{run.branch}</span>
          {isSandboxed(events) && (
            <span
              title="The agent's shell commands run in a restricted sandbox: they can only change this run's files and the repository's history, and reach only package registries."
              aria-label="Sandboxed: the agent's shell commands can only change this run's files and the repository's history, and reach only package registries."
            >
              Sandboxed
            </span>
          )}
          {project && run.prNumber !== null && (
            <a href={prHref(project, run.prNumber)} className="text-accent hover:underline">
              PR #{run.prNumber}
            </a>
          )}
          <span title={run.createdAt}>created {relativeTime(run.createdAt)}</span>
          <span title={run.updatedAt}>updated {relativeTime(run.updatedAt)}</span>
          {working && activity && <span>{activity}</span>}
        </div>
      </header>
      <Strip detail={detail} acceptance={acceptance} plans={plans} events={events} />
      {open.length > 0 && (
        <section className="mb-8" aria-labelledby="needs-you">
          <h2 id="needs-you" className={sectionHeading}>
            Waiting on you
          </h2>
          <ul className={listClass}>
            {open.map((d) => (
              <DecisionItem
                key={d.id}
                d={d}
                hideRunLink
                onDismiss={() => dismiss(d.id)}
                onAnswered={() => refetchRef.current()}
              />
            ))}
          </ul>
        </section>
      )}
      {answered.length > 0 && (
        <section className="mb-8" aria-labelledby="answered">
          <h2 id="answered" className={sectionHeading}>
            Answered
          </h2>
          <ul className={listClass}>
            {answered.map((d) => (
              <DecisionItem key={d.id} d={d} hideRunLink onDismiss={() => dismiss(d.id)} />
            ))}
          </ul>
        </section>
      )}
      {panelShown ? (
        <PlanPanel
          run={run}
          decisions={detail.decisions}
          plans={plans}
          error={plansError}
          events={events}
          onChanged={() => refetchRef.current()}
        />
      ) : (
        <PlanSection
          plan={plan}
          error={planError}
          planning={run.stage === 'setup' || run.stage === 'planning'}
          ended={isTerminal(run.stage)}
          attach={plannerAttach(events)}
        />
      )}
      <AcceptanceSection items={acceptance} />
      <EvidenceSection
        stages={detail.stages}
        rounds={rounds}
        findingsError={findingsError}
        headSummary={headSummary}
      />
      <VerifyPanel runId={run.id} rounds={verifyRounds} headSha={run.headSha} />
      <RunTerminalSection runId={run.id} stage={run.stage} events={events} />
      <Activity events={events} />
      <AppFooter />
    </div>
  );
}
