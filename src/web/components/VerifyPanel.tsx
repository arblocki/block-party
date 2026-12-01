import { useEffect, useState } from 'react';
import { apiBlob } from '../api';
import {
  countsLine,
  earlierVersionNote,
  evidenceName,
  evidenceUrl,
  RESULT_BADGE,
  roundCounts,
  roundLabel,
  type ResultKind,
} from '../lib/verify';
import type { VerifyRound } from '../types';
import { headingText } from './AppShell';
import { listClass } from './PickerShell';

const BADGE_CLASS: Record<'success' | 'error' | 'warning', string> = {
  success: 'bg-success-soft text-success',
  error: 'bg-error-soft text-error',
  warning: 'bg-warning-soft text-warning',
};

type Evidence = VerifyRound['profiles'][number]['results'][number]['evidence'][number];

/**
 * Opens a fetched file in a new tab (text and images), or saves it (anything else). The tab is
 * opened on the click itself, so a popup blocker allows it; it is pointed at the file after.
 */
async function openEvidence(url: string, name: string, kind: Evidence['kind']): Promise<void> {
  const tab = kind === 'other' ? null : window.open('about:blank', '_blank');
  try {
    const href = URL.createObjectURL(await apiBlob(url));
    if (tab) tab.location.href = href;
    else {
      const a = document.createElement('a');
      a.href = href;
      a.download = name;
      a.click();
    }
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
  } catch (e) {
    tab?.close();
    throw e;
  }
}

function EvidenceItem({ url, item }: { url: string; item: Evidence }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const name = evidenceName(item.path);
  useEffect(() => {
    if (item.kind !== 'image') return;
    let alive = true;
    let made: string | null = null;
    apiBlob(url).then(
      (b) => {
        if (!alive) return;
        made = URL.createObjectURL(b);
        setSrc(made);
      },
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [url, item.kind]);
  const open = () => {
    setFailed(false);
    openEvidence(url, name, item.kind).catch(() => setFailed(true));
  };
  return (
    <li className="inline-flex flex-col items-start gap-1">
      {item.kind === 'image' && src ? (
        <button
          type="button"
          onClick={open}
          className="overflow-hidden rounded-md border border-line hover:border-accent"
          title={`Open ${name} full size`}
        >
          <img src={src} alt={`Screenshot: ${name}`} className="block h-24 w-auto max-w-48" />
        </button>
      ) : (
        <button type="button" onClick={open} className="text-sm text-accent hover:underline">
          {item.kind === 'image' ? `Screenshot: ${name}` : name}
        </button>
      )}
      {failed && <span className="text-xs text-error">Could not load {name}</span>}
    </li>
  );
}

function Badge({ result }: { result: ResultKind }) {
  const b = RESULT_BADGE[result];
  return (
    <span
      className={`inline-block shrink-0 rounded px-1.5 py-0.5 text-xs font-medium ${BADGE_CLASS[b.tone]}`}
      data-result={result}
    >
      {b.label}
    </span>
  );
}

/**
 * What testing found, criterion by criterion, with the evidence one click away. The newest
 * round shows first; older rounds are behind the selector.
 */
export function VerifyPanel({
  runId,
  rounds,
  headSha,
}: {
  runId: string;
  rounds: VerifyRound[] | null;
  headSha: string | null;
}) {
  const [chosen, setChosen] = useState<number | null>(null);
  if (!rounds || rounds.length === 0) return null;
  const round = rounds.find((r) => r.round === chosen) ?? rounds[0]!;
  const older = earlierVersionNote(round.sha, headSha);
  const several = round.profiles.length > 1;
  return (
    <section className="mb-8" aria-labelledby="tested">
      <div className="mb-2 flex flex-wrap items-baseline gap-x-3">
        <h2 id="tested" className={headingText}>
          Testing results
        </h2>
        <span className="text-sm text-muted">{countsLine(roundCounts(round))}</span>
        <span className="flex-1" />
        {rounds.length > 1 && (
          <label className="text-sm text-muted">
            Show{' '}
            <select
              className="rounded-md border border-line bg-surface px-1.5 py-0.5 text-sm text-text"
              value={round.round}
              onChange={(e) => setChosen(Number(e.target.value))}
            >
              {rounds.map((r) => (
                <option key={r.round} value={r.round}>
                  {roundLabel(r)}
                  {r.round === rounds[0]!.round ? ' (latest)' : ''}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <p className="mb-2 text-sm text-muted">
        A tester agent tried each acceptance criterion against the running change.
        {older && <span className="ml-1 font-medium text-warning">{older}.</span>}
        {!older && rounds.length === 1 && (
          <span className="ml-1">Tested version {round.sha.slice(0, 7)}.</span>
        )}
      </p>
      {round.profiles.map((p) => (
        <div key={p.profile} className="mb-3">
          {several && <h3 className="mb-1 text-sm font-medium">{p.profile}</h3>}
          <ul className={listClass}>
            {p.results.map((r, i) => (
              <li key={i} className="px-3 py-2">
                <div className="flex items-baseline gap-2">
                  <Badge result={r.result} />
                  <span className="min-w-0 break-words text-sm">{r.criterion}</span>
                </div>
                {r.note && <p className="mt-1 pl-0.5 text-sm text-muted">{r.note}</p>}
                {r.evidence.length > 0 && (
                  <ul className="mt-2 flex flex-wrap items-end gap-3" aria-label="Evidence">
                    {r.evidence.map((e) => (
                      <EvidenceItem
                        key={e.path}
                        item={e}
                        url={evidenceUrl(runId, round.round, p.profile, e.path)}
                      />
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
