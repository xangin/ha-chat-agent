import { useEffect, useState } from 'preact/hooks';
import { api } from './api';
import { t, tk, locale } from './i18n';
import { DiffView, TierBadge } from './cards';
import type { CheckpointDto, McpInfo, ModelDto, ShortcutDto, StateDto, RateWindow } from './types';

function fmtTime(ms: number, tz: string | null): string {
  try {
    return new Date(ms).toLocaleString(locale() === 'en' ? 'en' : 'zh-TW', { timeZone: tz || undefined, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return new Date(ms).toLocaleString();
  }
}

function windowName(w: RateWindow): string {
  const m = w.windowDurationMins;
  if (m === 300) return locale() === 'en' ? '5 h' : '5 小時';
  if (m === 10080) return locale() === 'en' ? 'Weekly' : '每週';
  return m ? `${m} min` : t('usageWindow');
}

export function UsageBars({ state }: { state: StateDto }) {
  const rl = state.rate_limits;
  const wins = [rl?.primary, rl?.secondary].filter((w): w is RateWindow => !!w && typeof w.usedPercent === 'number');
  if (!wins.length) return <p class="help">{t('usage')}: {t('unknown')}</p>;
  return (
    <div class="usage">
      {wins.map((w, i) => {
        const pct = Math.max(0, Math.min(100, 100 - w.usedPercent)); // remaining
        const cls = pct > 40 ? 'good' : pct > 15 ? 'mid' : 'bad';
        return (
          <div key={i} class="bar">
            <div class="row">
              <span>{windowName(w)}</span>
              <span>
                {t('left')} {pct.toFixed(0)}%{w.resetsAt ? ` · ${t('resetsAt')} ${fmtTime(w.resetsAt * 1000, state.timezone)}` : ''}
              </span>
            </div>
            <div class="track">
              <div class={`fill ${cls}`} style={{ width: `${pct}%` }} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

type Diag = {
  processes: Array<{ name: string; anonMB: number; cpuPct: number }>;
  totals: { anonMB: number; cpuPct: number };
  disk: Array<{ path: string; MB: number }>;
  codexThreads: { chats: number } | null;
};

/** Memory actually in use (not shared program files), CPU over 1 s, and the add-on's data on disk. */
function Resources() {
  const [d, setD] = useState<Diag | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    api<Diag>('diag/resources').then(setD, () => setErr(true));
  }, []);
  if (err) return <>—</>;
  if (!d) return <>…</>;
  const mb = (n: number) => `${Math.round(n)} MB`;
  const server = d.processes.filter((p) => p.name.startsWith('node')).reduce((a, p) => a + p.anonMB, 0);
  const codex = d.processes.filter((p) => p.name.startsWith('codex')).reduce((a, p) => a + p.anonMB, 0);
  const top = ['/data/app', '/data/home/.codex', '/data/workspaces', '/data/checkpoints', '/data/uploads'];
  const disk = d.disk.filter((x) => top.includes(x.path)).reduce((a, x) => a + x.MB, 0);
  return (
    <>
      {t('resMemory')} {mb(d.totals.anonMB)}（{t('resServer')} {mb(server)}、Codex {mb(codex)}）· CPU {d.totals.cpuPct}%
      <br />
      {t('resDisk')} {mb(disk)}
      {d.codexThreads ? ` · ${t('resLoaded')} ${d.codexThreads.chats}` : ''}
    </>
  );
}

export function McpPanel({ state, onClose }: { state: StateDto; onClose: () => void }) {
  const [info, setInfo] = useState<McpInfo | null>(null);
  const [cps, setCps] = useState<CheckpointDto[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [diff, setDiff] = useState<{ id: string; path: string; diff: string; conflict: boolean } | null>(null);
  const load = async () => {
    setInfo(await api<McpInfo>('mcp'));
    setCps((await api<{ checkpoints: CheckpointDto[] }>('checkpoints')).checkpoints);
  };
  useEffect(() => {
    void load().catch((e) => setMsg(String(e.message)));
  }, []);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setMsg(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };
  const st = info?.status;
  const changed = info?.tools.filter((x) => x.changed) ?? [];
  return (
    <div class="overlay" onClick={onClose}>
      <div class="sheet" onClick={(e) => e.stopPropagation()}>
        <div class="drawer-head">
          <h2>{t('mcpTitle')}</h2>
          <button class="icon" onClick={onClose} aria-label={t('close')}>
            ✕
          </button>
        </div>
        {!info ? (
          <p class="help">…</p>
        ) : !info.configured ? (
          <p class="help">{t('mcpNotConfigured')}</p>
        ) : (
          <>
            <dl class="kv">
              <dt>HA-MCP</dt>
              <dd>
                {tk(`mcpState_${st?.state}`)}
                {st?.server ? ` · ${st.server.name} ${st.server.version}` : ''}
                {st?.transport ? ` · ${st.transport}` : ''}
              </dd>
              {st?.lastError && (
                <>
                  <dt />
                  <dd class="err small">{st.lastError}</dd>
                </>
              )}
              <dt>{t('permissionMode')}</dt>
              <dd>{tk(`pm_${state.permission_mode}`)}</dd>
              <dt>{t('configFolder')}</dt>
              <dd>{info.config_folder ? t('mounted') : t('notMounted')}</dd>
              <dt>{t('apparmor')}</dt>
              <dd>{state.apparmor.enforced ? `✓ ${t('enforced')}` : `⚠ ${t('notEnforced')}`}</dd>
              <dt>{t('resources')}</dt>
              <dd>
                <Resources />
              </dd>
              <dt>{t('configCheck')}</dt>
              <dd>
                {info.last_config_check ? `${tk(`check${info.last_config_check.result === 'valid' ? 'Valid' : info.last_config_check.result === 'invalid' ? 'Invalid' : 'Unknown'}`)} · ${fmtTime(info.last_config_check.at, state.timezone)}` : '—'}
              </dd>
            </dl>
            <div class="actions">
              <button disabled={busy} onClick={() => void run(() => api('mcp/reconnect', { method: 'POST' }))}>
                {t('reconnect')}
              </button>
              <button disabled={busy || st?.state !== 'connected'} onClick={() => void run(() => api('mcp/config-check', { method: 'POST' }))}>
                {t('runCheck')}
              </button>
            </div>
            {changed.length > 0 && (
              <div class="banner warn">
                {t('schemaChanged')}: {changed.map((c) => c.name).join(', ')}
                <button disabled={busy} onClick={() => void run(() => api('mcp/accept-schemas', { method: 'POST' }))}>
                  {t('acceptSchemas')}
                </button>
              </div>
            )}
            <h3>{t('capabilities')}</h3>
            <ul class="caps">
              {info.capabilities.map((c) => (
                <li key={c.key} class={c.ok ? 'ok' : 'bad'}>
                  {c.ok ? '✓' : '✕'} {tk(`cap_${c.key}`)}
                  {!c.ok && c.missing.length > 0 && <span class="small"> · {t('missing')}: {c.missing.join(', ')}</span>}
                </li>
              ))}
            </ul>
            <details>
              <summary>
                {t('tools')} ({info.tools.filter((x) => x.exposed).length}/{info.tools.length})
              </summary>
              <ul class="tools">
                {info.tools.map((x) => (
                  <li key={x.name} class={x.exposed ? '' : 'off'}>
                    <code>{x.name}</code> <TierBadge tier={x.tier} />
                    {!x.exposed && <span class="small"> {t('blocked')}</span>}
                  </li>
                ))}
              </ul>
            </details>
          </>
        )}
        <h3>{t('checkpoints')}</h3>
        {cps.length === 0 ? (
          <p class="help">{t('noCheckpoints')}</p>
        ) : (
          <ul class="cps">
            {cps.slice(0, 30).map((c) => (
              <li key={c.id}>
                <div class="small">
                  {fmtTime(c.created_at, state.timezone)} · {c.state} · {c.note}
                </div>
                {c.files.map((f) => (
                  <div key={f} class="row">
                    <code>{f}</code>
                    <button
                      class="small"
                      disabled={busy}
                      onClick={() => void run(async () => setDiff({ id: c.id, path: f, ...(await api<{ diff: string; conflict: boolean }>(`checkpoints/${c.id}/diff`, { method: 'POST', body: { path: f } })) }))}
                    >
                      {t('showDiff')}
                    </button>
                  </div>
                ))}
              </li>
            ))}
          </ul>
        )}
        {diff && (
          <div class="cp-diff">
            <div class="row">
              <code>{diff.path}</code>
              <button class="icon small" onClick={() => setDiff(null)} aria-label={t('close')}>
                ✕
              </button>
            </div>
            <DiffView diff={diff.diff} />
            {diff.conflict ? (
              <div class="err small">{t('conflict')}</div>
            ) : (
              <button
                class="primary"
                disabled={busy}
                onClick={() => {
                  if (!confirm(t('confirmRestore'))) return;
                  void run(async () => {
                    const r = await api<{ ok: boolean; message: string }>(`checkpoints/${diff.id}/restore`, { method: 'POST', body: { path: diff.path } });
                    setMsg(r.message);
                    setDiff(null);
                  });
                }}
              >
                {t('restore')}
              </button>
            )}
          </div>
        )}
        {msg && <pre class="mono small">{msg}</pre>}
      </div>
    </div>
  );
}

const EFFORTS = ['', 'minimal', 'low', 'medium', 'high', 'xhigh'];

/** Effort value → localized label ('' = official default). */
export function effortLabel(x: string | null | undefined): string {
  return x ? tk(`effort_${x}`) : t('effortDefault');
}

type Choice = { model: string | null; effort: string | null };

/**
 * Two targets, one list: "this chat" (from the next message) or "default for
 * new chats" (every new chat starts with it).
 */
export function ModelMenu(props: {
  chat: Choice;
  defaults: Choice;
  hasChat: boolean;
  onPickChat: (c: Choice) => Promise<void>;
  onPickDefault: (c: Choice) => Promise<void>;
  onClose: () => void;
}) {
  const [models, setModels] = useState<ModelDto[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [scope, setScope] = useState<'chat' | 'default'>(props.hasChat ? 'chat' : 'default');
  const cur = scope === 'chat' ? props.chat : props.defaults;
  const [effort, setEffort] = useState(cur.effort ?? '');
  useEffect(() => setEffort((scope === 'chat' ? props.chat : props.defaults).effort ?? ''), [scope]);
  useEffect(() => {
    api<{ models: ModelDto[] }>('models')
      .then((r) => setModels(r.models))
      .catch((e) => setErr(String(e.message)));
  }, []);
  const official = models?.find((m) => m.isDefault);
  const name = (v: string | null) => (v ? (models?.find((m) => m.value === v)?.displayName ?? v) : `${t('defaultModel')}${official ? `（${official.displayName}）` : ''}`);
  const pick = (model: string | null) => void (scope === 'chat' ? props.onPickChat : props.onPickDefault)({ model, effort: effort || null });
  return (
    <div class="overlay" onClick={props.onClose}>
      <div class="sheet" onClick={(e) => e.stopPropagation()}>
        <div class="drawer-head">
          <h2>{t('chooseModel')}</h2>
          <button class="icon" onClick={props.onClose} aria-label={t('close')}>
            ✕
          </button>
        </div>
        <div class="seg" role="tablist">
          <button role="tab" aria-selected={scope === 'chat'} class={scope === 'chat' ? 'on' : ''} disabled={!props.hasChat} onClick={() => setScope('chat')}>
            {t('scopeChat')}
          </button>
          <button role="tab" aria-selected={scope === 'default'} class={scope === 'default' ? 'on' : ''} onClick={() => setScope('default')}>
            {t('scopeDefault')}
          </button>
        </div>
        <p class="help">{scope === 'chat' ? t('modelHint') : t('defaultHint')}</p>
        <p class="small muted">
          {t('currentDefault')}：{name(props.defaults.model)} · {effortLabel(props.defaults.effort)}
        </p>
        <label class="field">
          {t('effort')}
          <select value={effort} onChange={(e) => setEffort((e.target as HTMLSelectElement).value)}>
            {EFFORTS.map((x) => (
              <option key={x} value={x}>
                {effortLabel(x)}
              </option>
            ))}
          </select>
        </label>
        {err && <div class="err small">{t('modelsUnavailable')}: {err}</div>}
        <ul class="models">
          <li>
            <button class={!cur.model ? 'active' : ''} onClick={() => pick(null)}>
              <strong>{name(null)}</strong>
              <span class="small">{t('officialHint')}</span>
            </button>
          </li>
          {(models ?? []).map((m) => (
            <li key={m.value}>
              <button class={cur.model === m.value ? 'active' : ''} onClick={() => pick(m.value)}>
                <strong>{m.displayName}</strong>
                <span class="small">{m.description}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export function ShortcutEditor(props: { items: ShortcutDto[]; onSave: (items: ShortcutDto[]) => Promise<void>; onClose: () => void }) {
  const [items, setItems] = useState<ShortcutDto[]>(props.items.map((x) => ({ ...x })));
  const [err, setErr] = useState<string | null>(null);
  const [models, setModels] = useState<ModelDto[]>([]);
  useEffect(() => {
    api<{ models: ModelDto[] }>('models')
      .then((r) => setModels(r.models))
      .catch(() => undefined);
  }, []);
  const upd = (i: number, patch: Partial<ShortcutDto>) => setItems((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const move = (i: number, d: number) =>
    setItems((xs) => {
      const j = i + d;
      if (j < 0 || j >= xs.length) return xs;
      const ys = xs.slice();
      [ys[i], ys[j]] = [ys[j]!, ys[i]!];
      return ys;
    });
  const exportJson = () => {
    const blob = new Blob([JSON.stringify({ version: 1, shortcuts: items }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'ha-chat-agent-shortcuts.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const importJson = (file: File) => {
    void file.text().then((txt) => {
      try {
        const j = JSON.parse(txt);
        const list = Array.isArray(j) ? j : j.shortcuts;
        if (!Array.isArray(list)) throw new Error();
        setItems(list.map((x: ShortcutDto) => ({ name: String(x.name ?? ''), icon: String(x.icon ?? ''), template: String(x.template ?? ''), action: x.action === 'send' ? 'send' : 'fill', new_session: !!x.new_session, model: x.model ?? null })));
      } catch {
        setErr(t('importFailed'));
      }
    });
  };
  return (
    <div class="overlay" onClick={props.onClose}>
      <div class="sheet" onClick={(e) => e.stopPropagation()}>
        <div class="drawer-head">
          <h2>{t('editShortcuts')}</h2>
          <button class="icon" onClick={props.onClose} aria-label={t('close')}>
            ✕
          </button>
        </div>
        {items.map((s, i) => (
          <fieldset key={i} class="sc">
            <div class="row">
              <input class="icon-in" value={s.icon} maxLength={8} aria-label={t('icon')} onInput={(e) => upd(i, { icon: (e.target as HTMLInputElement).value })} />
              <input class="grow" value={s.name} maxLength={40} placeholder={t('name')} onInput={(e) => upd(i, { name: (e.target as HTMLInputElement).value })} />
              <button class="icon small" aria-label={t('moveUp')} onClick={() => move(i, -1)}>
                ↑
              </button>
              <button class="icon small" aria-label={t('moveDown')} onClick={() => move(i, 1)}>
                ↓
              </button>
              <button class="icon small danger" aria-label={t('delete')} onClick={() => setItems((xs) => xs.filter((_, j) => j !== i))}>
                🗑
              </button>
            </div>
            <textarea rows={3} value={s.template} placeholder={t('template')} onInput={(e) => upd(i, { template: (e.target as HTMLTextAreaElement).value })} />
            <div class="row wrap">
              <select value={s.action} onChange={(e) => upd(i, { action: (e.target as HTMLSelectElement).value as 'send' | 'fill' })}>
                <option value="fill">{t('actionFill')}</option>
                <option value="send">{t('actionSend')}</option>
              </select>
              <label class="check">
                <input type="checkbox" checked={s.new_session} onChange={(e) => upd(i, { new_session: (e.target as HTMLInputElement).checked })} /> {t('newSession')}
              </label>
              <select value={s.model ?? ''} onChange={(e) => upd(i, { model: (e.target as HTMLSelectElement).value || null })}>
                <option value="">{t('sameModel')}</option>
                {s.model && !models.some((m) => m.value === s.model) && <option value={s.model}>{s.model}</option>}
                {models.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.displayName}
                  </option>
                ))}
              </select>
            </div>
          </fieldset>
        ))}
        <button onClick={() => setItems((xs) => [...xs, { name: '', icon: '⭐', template: '', action: 'fill', new_session: false, model: null }])}>＋ {t('addShortcut')}</button>
        <div class="row wrap">
          <button onClick={exportJson}>{t('exportJson')}</button>
          <label class="button file">
            {t('importJson')}
            <input type="file" accept="application/json,.json" hidden onChange={(e) => (e.target as HTMLInputElement).files?.[0] && importJson((e.target as HTMLInputElement).files![0]!)} />
          </label>
        </div>
        {err && <div class="err small">{err}</div>}
        <div class="actions">
          <button onClick={props.onClose}>{t('cancel')}</button>
          <button
            class="primary"
            onClick={() => {
              setErr(null);
              props.onSave(items).catch((e) => setErr(String(e.message)));
            }}
          >
            {t('save')}
          </button>
        </div>
      </div>
    </div>
  );
}
