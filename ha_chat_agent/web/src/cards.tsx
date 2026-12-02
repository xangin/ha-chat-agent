import { useEffect, useState } from 'preact/hooks';
import { api } from './api';
import { t, tk } from './i18n';
import type { Item } from './view';

type ToolItem = Extract<Item, { kind: 'tool' }>;
type ApprovalItem = Extract<Item, { kind: 'approval' }>;

/** Unified diff with per-line colouring. Text only; never HTML. One block per line (no newline text nodes). */
export function DiffView({ diff }: { diff: string }) {
  const lines = diff
    .replace(/\n$/, '')
    .split('\n')
    .filter((l, i) => !(i < 2 && /^(Index:|=+$)/.test(l)));
  return (
    <pre class="diff">
      <code class="dlines">
        {lines.map((l, i) => (
          <span key={i} class={`dl ${diffLineClass(l)}`}>
            {l || ' '}
          </span>
        ))}
      </code>
    </pre>
  );
}

export function diffLineClass(l: string): string {
  return l.startsWith('+++') || l.startsWith('---') ? 'f' : l.startsWith('+') ? 'a' : l.startsWith('-') ? 'd' : l.startsWith('@@') ? 'h' : '';
}

export function TierBadge({ tier }: { tier: string }) {
  if (!tier) return null;
  return <span class={`tier tier-${tier}`}>{tk(`tier_${tier}`)}</span>;
}

export function ToolCard({ item }: { item: ToolItem }) {
  const icon = item.state === 'running' ? '⏳' : item.state === 'done' ? '✓' : '⚠';
  return (
    <details class={`tool ${item.state}${item.inDoubt ? ' doubt' : ''}`}>
      <summary>
        <span class="ic">{icon}</span>
        <code class="name">{item.tool}</code>
        <TierBadge tier={item.tier} />
        {item.durationMs != null && <span class="dur">{(item.durationMs / 1000).toFixed(1)}s</span>}
      </summary>
      {item.inDoubt && <div class="err small">{t('inDoubt')}</div>}
      {item.args && (
        <>
          <div class="lbl">{t('args')}</div>
          <pre class="mono">{item.args}</pre>
        </>
      )}
      {item.result != null && (
        <>
          <div class="lbl">{t('result')}</div>
          <pre class="mono">{item.result}</pre>
        </>
      )}
    </details>
  );
}

function remaining(expiresAt: number): string {
  const s = Math.max(0, Math.round((expiresAt - Date.now()) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function ApprovalCardView({ item, sessionId }: { item: ApprovalItem; sessionId: string }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [, tick] = useState(0);
  const c = item.card;
  const pending = item.state === 'pending';
  useEffect(() => {
    if (!pending) return;
    const h = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(h);
  }, [pending]);
  const decide = async (decision: 'allow_once' | 'allow_session' | 'deny') => {
    setBusy(true);
    setErr(null);
    try {
      await api(`approvals/${item.id}`, { method: 'POST', body: { session_id: sessionId, decision } });
    } catch (e) {
      setErr(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };
  const stateLabel: Record<string, string> = { allowed: t('approved'), denied: t('rejected'), expired: t('expired'), cancelled: t('cancelled') };
  return (
    <div class={`approval ${item.state} tier-${c.tier}`}>
      <div class="head">
        <span>{pending ? `🔐 ${t('approvalNeeded')}` : stateLabel[item.state]}</span>
        <TierBadge tier={c.tier} />
        {pending && <span class="timer">{remaining(item.expiresAt)}</span>}
      </div>
      <div class="title">{c.title}</div>
      <dl class="kv small">
        {c.targets?.length > 0 && (
          <>
            <dt>{t('targets')}</dt>
            <dd>{c.targets.join(', ')}</dd>
          </>
        )}
        <dt>{t('sideEffects')}</dt>
        <dd>{c.side_effects}</dd>
        <dt>{t('reversible')}</dt>
        <dd>{c.reversible}</dd>
      </dl>
      {c.diff ? (
        <details open={pending}>
          <summary>diff</summary>
          <DiffView diff={c.diff} />
        </details>
      ) : (
        c.args_preview && (
          <details>
            <summary>{t('args')}</summary>
            <pre class="mono">{c.args_preview}</pre>
          </details>
        )
      )}
      {err && <div class="err small">{err}</div>}
      {pending && (
        <div class="actions">
          <button class="primary" disabled={busy} onClick={() => void decide('allow_once')}>
            {t('allowOnce')}
          </button>
          {c.tier !== 'H' && (
            <button disabled={busy} onClick={() => void decide('allow_session')}>
              {t('allowSession')}
            </button>
          )}
          <button class="danger" disabled={busy} onClick={() => void decide('deny')}>
            {t('deny')}
          </button>
        </div>
      )}
    </div>
  );
}

export function SummaryCard({ data }: { data: Record<string, any> }) {
  const chk = data.check ?? {};
  const res = chk.result === 'valid' ? t('checkValid') : chk.result === 'invalid' ? t('checkInvalid') : t('checkUnknown');
  return (
    <div class={`summary ${data.restored ? 'bad' : chk.result === 'valid' ? 'good' : 'bad'}`}>
      <div class="head">📝 {t('changeSummary')}</div>
      <dl class="kv small">
        <dt>file</dt>
        <dd>
          <code>{data.path}</code>
        </dd>
        <dt>{t('configCheck')}</dt>
        <dd>{res}</dd>
        {chk.errors?.length > 0 && (
          <>
            <dt />
            <dd class="err small">{chk.errors.join('\n')}</dd>
          </>
        )}
        <dt>reload</dt>
        <dd>{data.reloaded ? `${t('reloaded')}: ${data.reloaded}${data.reload_ok === false ? ' ⚠' : ''}` : t('notReloaded')}</dd>
        {data.restored && (
          <>
            <dt />
            <dd>{t('restoredAuto')}</dd>
          </>
        )}
        <dt>{t('checkpoint')}</dt>
        <dd>
          <code>{data.checkpoint_id}</code>
        </dd>
      </dl>
    </div>
  );
}
