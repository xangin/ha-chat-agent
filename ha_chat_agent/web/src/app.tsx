import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api, ApiError, type AuthView, type EventDto, type SessionDto, type StateDto, type ShortcutDto } from './api';
import { Live, type LiveStatus } from './live';
import { t, tk, setLocale } from './i18n';
import { renderMarkdown } from './markdown';
import { applyEvent, buildView, emptyView, type ChatView, type TurnView } from './view';
import { ApprovalCardView, SummaryCard, ToolCard } from './cards';
import { McpPanel, ModelMenu, ShortcutEditor, UsageBars, effortLabel } from './panels';
import { compressImage, deleteUpload, uploadFile, type Pending } from './attachments';
import type { ChatMode, McpStatus } from './types';

const isTouch = matchMedia('(pointer: coarse)').matches;
const MODE_ICON: Record<string, string> = { auto: '⚡', bypass: '⏩', ask: '✋', plan: '📝' };

const Svg = (props: { d: string; size?: number }) => (
  <svg width={props.size ?? 20} height={props.size ?? 20} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d={props.d} />
  </svg>
);
const ICON = {
  sparkle: 'M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9z',
  image: 'M4 5h16v14H4zM4 15l4-4 5 5M14 14l2-2 4 4M15.5 8.5h.01',
  send: 'M12 19V5M5 12l7-7 7 7',
  stop: 'M7 7h10v10H7z',
  menu: 'M4 6h16M4 12h16M4 18h16',
};
const draftKey = (sid: string) => `hca.draft.${sid}`;

// HA is often opened over plain http (http://homeassistant.local:8123), which
// is not a secure context: crypto.randomUUID and navigator.clipboard are then
// missing. getRandomValues works everywhere.
function uuid(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Shortcut variables, same rules as the server: plain replacement, no evaluation. */
function renderTemplate(template: string, input: string, tz: string | null): string {
  const now = new Date();
  const fmt = (o: Intl.DateTimeFormatOptions) => {
    try {
      return new Intl.DateTimeFormat('sv-SE', { ...o, timeZone: tz || undefined }).format(now);
    } catch {
      return new Intl.DateTimeFormat('sv-SE', o).format(now);
    }
  };
  const map: Record<string, string> = { input, date: fmt({ year: 'numeric', month: '2-digit', day: '2-digit' }), time: fmt({ hour: '2-digit', minute: '2-digit', hour12: false }) };
  return template.replace(/\{\{\s*(input|date|time)\s*\}\}/g, (_m, k: string) => map[k]!);
}

function copyText(text: string): void {
  if (navigator.clipboard && window.isSecureContext) {
    void navigator.clipboard.writeText(text).catch(() => legacyCopy(text));
    return;
  }
  legacyCopy(text);
}

function legacyCopy(text: string): void {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
  } finally {
    ta.remove();
  }
}

export function App() {
  const [state, setState] = useState<StateDto | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [auth, setAuth] = useState<AuthView | null>(null);
  const [sessions, setSessions] = useState<SessionDto[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const [view, setView] = useState<ChatView>(emptyView());
  const [live, setLive] = useState<LiveStatus>('connecting');
  const [drawer, setDrawer] = useState(false);
  const [panel, setPanel] = useState(false);
  const [login, setLogin] = useState<{ id: string; url: string; code: string; done: boolean | null; error?: string } | null>(null);
  const [mcpPanel, setMcpPanel] = useState(false);
  const [modelMenu, setModelMenu] = useState(false);
  const [mcp, setMcp] = useState<McpStatus | null>(null);
  const [shortcuts, setShortcuts] = useState<ShortcutDto[]>([]);
  const [editShortcuts, setEditShortcuts] = useState(false);
  const [shortcutReq, setShortcutReq] = useState<{ sc: ShortcutDto; n: number } | null>(null);
  const currentRef = useRef<string | null>(null);
  const liveRef = useRef<Live | null>(null);
  // Auto-scroll: follow new content while the user is at (or near) the bottom;
  // stop following when they scroll up to read, resume when they come back or send.
  const chatRef = useRef<HTMLElement>(null);
  const stick = useRef(true);
  const scrollToBottom = (smooth = false) =>
    requestAnimationFrame(() => {
      const el = chatRef.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    });
  currentRef.current = current;

  const loadSessions = async () => setSessions((await api<{ sessions: SessionDto[] }>('sessions')).sessions);
  const loadShortcuts = async () => setShortcuts((await api<{ shortcuts: ShortcutDto[] }>('shortcuts')).shortcuts);
  const refreshState = async () => {
    const s = await api<StateDto>('state');
    setState(s);
    setMcp(s.mcp);
  };
  const loadView = async (sid: string) => {
    const { events } = await api<{ events: EventDto[] }>(`sessions/${sid}/events?after=0&limit=5000`);
    if (currentRef.current === sid) setView(buildView(events));
  };

  useEffect(() => {
    (async () => {
      try {
        const s = await api<StateDto>('state');
        setLocale(s.locale);
        setState(s);
        setAuth(s.auth);
        setMcp(s.mcp);
        void loadShortcuts().catch(() => undefined);
        const list = (await api<{ sessions: SessionDto[] }>('sessions')).sessions;
        setSessions(list);
        const remembered = localStorage.getItem('hca.current');
        const pick = list.find((x) => x.id === remembered)?.id ?? list[0]?.id ?? null;
        setCurrent(pick);
        const l = new Live(s.max_seq, {
          onEvent: (e) => {
            if (e.session_id === currentRef.current) setView((v) => applyEvent(v, e));
            if (e.type === 'session_created' || e.type === 'session_updated' || e.type === 'model_changed' || e.type === 'turn_started' || e.type === 'turn_result') void loadSessions();
            if (e.type === 'turn_result') void refreshState().catch(() => undefined);
          },
          onOther: (m) => {
            if (m.type === 'mcp') setMcp(m.status as McpStatus);
            if (m.type === 'shortcuts_changed') void loadShortcuts().catch(() => undefined);
          },
          onReset: async () => {
            const st = await api<StateDto>('state');
            await loadSessions();
            if (currentRef.current) await loadView(currentRef.current);
            return st.max_seq;
          },
          onAuth: setAuth,
          onLogin: (m) =>
            setLogin((cur) => (cur && m.kind === 'exit' ? { ...cur, done: !!m.success, error: m.error } : cur)),
          onSessionDeleted: (id) => {
            setSessions((xs) => xs.filter((x) => x.id !== id));
            if (currentRef.current === id) setCurrent(null);
          },
          onStatus: setLive,
        });
        liveRef.current = l;
        l.setViewing(pick);
        l.start();
      } catch (err) {
        setFatal(err instanceof ApiError ? `${err.status} ${err.message}` : String(err));
      }
    })();
  }, []);

  useEffect(() => {
    liveRef.current?.setViewing(current);
    if (current) {
      localStorage.setItem('hca.current', current);
      setView(emptyView());
      void loadView(current);
    } else setView(emptyView());
  }, [current]);

  useEffect(() => {
    if (stick.current) scrollToBottom();
  }, [view]);

  useEffect(() => {
    stick.current = true;
    scrollToBottom();
  }, [current]);

  // Keyboard opening on phones shrinks the viewport: keep the latest message visible.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const onResize = () => stick.current && scrollToBottom();
    vv.addEventListener('resize', onResize);
    return () => vv.removeEventListener('resize', onResize);
  }, []);

  const session = sessions.find((s) => s.id === current) ?? null;
  const running = view.turns.some((tv) => tv.state === 'running' || tv.state === 'queued');

  const newChat = async (model?: string | null) => {
    const { session: s } = await api<{ session: SessionDto }>('sessions', { method: 'POST', body: model ? { model } : {} });
    await loadSessions();
    setCurrent(s.id);
    currentRef.current = s.id;
    setDrawer(false);
    return s.id;
  };

  if (fatal) return <div class="fatal">HA Chat Agent: {fatal}</div>;
  if (!state || !auth) return <div class="splash">…</div>;

  const authOk = auth.mode !== 'none' && !!auth.status?.loggedIn && !auth.status?.mismatch;

  return (
    <div class="app">
      <header class="top">
        <button class="icon" aria-label={t('sessions')} onClick={() => setDrawer(true)}>
          <Svg d={ICON.menu} size={22} />
        </button>
        <div class="title">
          <div class="name">{session?.title && session.title !== 'New chat' ? session.title : 'HA Chat Agent'}</div>
        </div>
        <div class="status">
          <button class={`st ${authOk ? 'ok' : 'bad'}`} title={authOk ? t('stAiOk') : t('stAiBad')} onClick={() => setPanel(true)}>
            {t('stAi')} {authOk ? '✓' : '✕'}
          </button>
          <button
            class={`st ${!state.mcp_configured ? 'off' : mcp?.state === 'connected' ? 'ok' : mcp?.state === 'connecting' ? 'warn' : 'bad'}`}
            title={!state.mcp_configured ? t('stHaOff') : mcp?.state === 'connected' ? t('stHaOk') : mcp?.state === 'connecting' ? t('stHaWait') : t('stHaBad')}
            onClick={() => setMcpPanel(true)}
          >
            {t('stHa')} {!state.mcp_configured ? '—' : mcp?.state === 'connected' ? '✓' : mcp?.state === 'connecting' ? '…' : '✕'}
          </button>
          {live !== 'online' && (
            <span class={`st ${live === 'connecting' ? 'warn' : 'bad'}`} title={t('stLive')}>
              {t(live)}
            </span>
          )}
        </div>
      </header>
      <div class="toolbar">
        <button class="tchip model" onClick={() => setModelMenu(true)} aria-label={t('chooseModel')}>
          <Svg d={ICON.sparkle} size={16} />
          <span>
            {session?.model || state.default_model || t('defaultModel')}
            {(session?.effort ?? state.default_effort) ? ` · ${effortLabel(session?.effort ?? state.default_effort)}` : ''}
          </span>
        </button>
        <QuotaChip state={state} onClick={() => setPanel(true)} />
        {running && <span class="tchip run">{t('running')}</span>}
      </div>

      {state.runtime && !state.runtime.ok ? (
        <div class="banner warn">
          <strong>{t('binaryBad')}</strong>
          <p>{t('binaryBadHelp')}</p>
          <p class="small">
            {state.runtime.error} · {state.runtime.cpu_model ?? state.runtime.arch}
            {state.runtime.missing_cpu_flags.length > 0 && ` · ${t('missingFlags')}: ${state.runtime.missing_cpu_flags.join(' ')}`}
          </p>
        </div>
      ) : (
        auth.status?.mismatch ? (
          <button class="banner warn clickable" onClick={() => setPanel(true)}>
            {t('authMismatch')}
          </button>
        ) : (
          !authOk && <AuthBanner auth={auth} onOpen={() => setPanel(true)} />
        )
      )}

      <main
        class="chat"
        ref={chatRef}
        onScroll={(e) => {
          const el = e.currentTarget as HTMLElement;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        }}
      >
        {!current || view.turns.length === 0 ? (
          <Welcome shortcuts={shortcuts} disabled={!authOk} onPick={(sc) => setShortcutReq({ sc, n: Date.now() })} />
        ) : (
          view.turns.map((tv) => <Turn key={tv.turnId} turn={tv} sessionId={current} />)
        )}
      </main>

      <Composer
        sessionId={current}
        disabled={!authOk}
        running={running}
        state={state}
        mode={(session?.mode ?? state.default_chat_mode) as ChatMode}
        onMode={async (mode) => {
          const sid = current ?? (await newChat());
          await api(`sessions/${sid}`, { method: 'PATCH', body: { mode } });
          await loadSessions();
        }}
        shortcuts={shortcuts}
        shortcutReq={shortcutReq}
        onEditShortcuts={() => setEditShortcuts(true)}
        ensureSession={async (opts) => {
          if (current && !opts?.fresh) {
            if (opts?.model && opts.model !== session?.model) {
              await api(`sessions/${current}`, { method: 'PATCH', body: { model: opts.model } });
              await loadSessions();
            }
            return current;
          }
          return newChat(opts?.model ?? null);
        }}
        onStop={() => current && api(`sessions/${current}/interrupt`, { method: 'POST' })}
        onSent={() => {
          stick.current = true;
          scrollToBottom(true);
        }}
      />
      {modelMenu && (
        <ModelMenu
          hasChat={!!current}
          chat={{ model: session?.model ?? null, effort: session?.effort ?? null }}
          defaults={{ model: state.default_model, effort: state.default_effort }}
          onClose={() => setModelMenu(false)}
          onPickChat={async ({ model, effort }) => {
            if (!current) return;
            await api(`sessions/${current}`, { method: 'PATCH', body: { model, effort } });
            await loadSessions();
            setModelMenu(false);
          }}
          onPickDefault={async ({ model, effort }) => {
            await api('settings', { method: 'PUT', body: { default_model: model, default_effort: effort } });
            await refreshState();
            setModelMenu(false);
          }}
        />
      )}
      {mcpPanel && <McpPanel state={state} onClose={() => setMcpPanel(false)} />}
      {editShortcuts && (
        <ShortcutEditor
          items={shortcuts}
          onClose={() => setEditShortcuts(false)}
          onSave={async (items) => {
            const r = await api<{ shortcuts: ShortcutDto[] }>('shortcuts', { method: 'PUT', body: { shortcuts: items } });
            setShortcuts(r.shortcuts);
            setEditShortcuts(false);
          }}
        />
      )}

      {drawer && (
        <Drawer
          sessions={sessions}
          current={current}
          onClose={() => setDrawer(false)}
          onPick={(id) => {
            setCurrent(id);
            setDrawer(false);
          }}
          onNew={() => void newChat()}
          onChanged={loadSessions}
        />
      )}
      {panel && (
        <AuthPanel
          auth={auth}
          state={state}
          login={login}
          onClose={() => setPanel(false)}
          onStartLogin={async () => {
            const r = await api<{ login_id: string; url: string; code: string }>('auth/login/start', { method: 'POST' });
            setLogin({ id: r.login_id, url: r.url, code: r.code, done: null });
          }}
          onCancelLogin={async () => {
            if (login) await api('auth/login/cancel', { method: 'POST', body: { login_id: login.id } }).catch(() => undefined);
            setLogin(null);
          }}
          onLogout={async () => {
            await api('auth/logout', { method: 'POST' });
            setAuth(await api<AuthView>('auth/status'));
          }}
        />
      )}
    </div>
  );
}

function AuthBanner({ auth, onOpen }: { auth: AuthView; onOpen: () => void }) {
  if (auth.mode === 'none') {
    return (
      <div class="banner warn">
        <strong>{t('authNone')}</strong>
        <p>{t('authNoneHelp')}</p>
      </div>
    );
  }
  return (
    <button class="banner warn clickable" onClick={onOpen}>
      {t('notLoggedInMsg')} → {t('loginTitle')}
    </button>
  );
}

function QuotaChip({ state, onClick }: { state: StateDto; onClick: () => void }) {
  const rl = state.rate_limits;
  const wins = [rl?.primary, rl?.secondary].filter((w): w is NonNullable<typeof w> => !!w && typeof w.usedPercent === 'number');
  if (!wins.length) return null;
  // Show what is LEFT, for the window closest to running out.
  const left = (w: { usedPercent: number }) => Math.max(0, Math.round(100 - w.usedPercent));
  const minLeft = Math.min(...wins.map(left));
  const cls = minLeft > 40 ? 'good' : minLeft > 15 ? 'mid' : 'bad';
  const tip = wins.map((w) => `${w.windowDurationMins === 300 ? '5h' : w.windowDurationMins === 10080 ? '7d' : `${w.windowDurationMins}m`} ${t('left')} ${left(w)}%`).join(' · ');
  return (
    <button class={`tchip quota ${cls}`} onClick={onClick} title={tip} aria-label={`${t('usage')} ${tip}`}>
      <span class="qdot" /> {t('left')} {minLeft}%
    </button>
  );
}

function Welcome({ shortcuts, disabled, onPick }: { shortcuts: ShortcutDto[]; disabled: boolean; onPick: (sc: ShortcutDto) => void }) {
  return (
    <div class="welcome">
      <div class="hero">
        <Svg d={ICON.sparkle} size={40} />
      </div>
      <h1>{t('welcomeTitle')}</h1>
      <p>{t('welcomeSub')}</p>
      <div class="suggest">
        {shortcuts.slice(0, 4).map((sc) => (
          <button key={sc.id} class="scard" disabled={disabled} onClick={() => onPick(sc)}>
            <span class="sicon">{sc.icon || '✦'}</span>
            <span class="stext">
              <strong>{sc.name}</strong>
              <span>{sc.template.replace(/\{\{\s*\w+\s*\}\}/g, '…').split('\n')[0]!.slice(0, 60)}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Turn({ turn, sessionId }: { turn: TurnView; sessionId: string }) {
  const errLabel: Record<string, string> = { auth: t('errAuth'), ai: t('errAi'), network: t('errNetwork'), backend: t('errBackend'), mcp: t('errMcp') };
  const errMsg = turn.error?.message === 'not_logged_in' ? t('notLoggedInMsg') : turn.error?.message === 'auth_mode_none' ? t('authNoneMsg') : turn.error?.message === 'binary_unavailable' ? t('binaryBad') : turn.error?.message === 'auth_mismatch' ? t('authMismatch') : turn.error?.message;
  const denied = turn.items.filter((i) => i.kind === 'denied');
  const shown = turn.items.filter((i) => i.kind !== 'tool' || i.inDoubt);
  const last = shown[shown.length - 1];
  return (
    <section class="turn">
      <div class="msg user">
        {turn.user}
        {turn.attachments && turn.attachments.length > 0 && (
          <div class="att-list">
            {turn.attachments.map((a) => (
              <span key={a.id} class="att">
                {a.kind === 'video' ? '🎬' : '🖼'} {a.name}
                {a.kind === 'video' && a.frames ? ` · ${a.frames} ${t('videoFrames')}` : ''}
              </span>
            ))}
          </div>
        )}
      </div>
      {turn.items.map((it, i) => {
        switch (it.kind) {
          case 'text':
            return <Markdown key={i} text={it.text} streaming={it.streaming} />;
          case 'tool':
            // Tool calls stay hidden; only a call whose result is unknown is shown (safety).
            return it.inDoubt ? <ToolCard key={it.callId} item={it} /> : null;
          case 'approval':
            return <ApprovalCardView key={it.id} item={it} sessionId={sessionId} />;
          case 'summary':
            return <SummaryCard key={i} data={it.data} />;
          case 'notice':
            return (
              <div key={i} class={`meta notice${it.text.startsWith('in_doubt') ? ' err' : ''}`}>
                {it.text.startsWith('in_doubt:')
                  ? `${t('inDoubtRestart')} ${it.text.slice(9)}`
                  : it.text.startsWith('model:')
                    ? `${t('modelChanged')} ${it.text.slice(6) || t('defaultModel')}`
                    : it.text.startsWith('mode:')
                      ? `${t('modeNow')} ${MODE_ICON[it.text.slice(5)] ?? ''} ${tk(`mode_${it.text.slice(5)}`)}`
                      : it.text}
              </div>
            );
          default:
            return null;
        }
      })}
      {denied.length > 0 && (
        <details class="denied">
          <summary>
            {t('denied')} ({denied.length})
          </summary>
          <ul>
            {denied.map((d, i) => (
              <li key={i}>{d.kind === 'denied' ? d.summary : ''}</li>
            ))}
          </ul>
        </details>
      )}
      {turn.state === 'queued' && <div class="meta">{t('queued')}</div>}
      {turn.state === 'running' && !(last?.kind === 'text' && last.streaming) && <Thinking turn={turn} />}
      {turn.state === 'interrupted' && <div class="meta">{t('interrupted')}</div>}
      {turn.error && (
        <div class="err">
          <strong>{errLabel[turn.error.category] ?? turn.error.category}</strong> {errMsg}
        </div>
      )}
      {turn.state === 'done' && turn.meta && (
        <div class="meta">
          {turn.model && <span>{turn.model}</span>}
          {turn.meta.duration_ms != null && <span>{(turn.meta.duration_ms / 1000).toFixed(1)}s</span>}
          {turn.meta.usage && (
            <span title="this turn">
              {Number(turn.meta.usage.inputTokens ?? 0).toLocaleString()} in · {Number(turn.meta.usage.outputTokens ?? 0).toLocaleString()} out
            </span>
          )}
        </div>
      )}
    </section>
  );
}

/** Animated "working" line: what the agent is doing now and how long it has been at it. */
function Thinking({ turn }: { turn: TurnView }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const waiting = turn.items.some((i) => i.kind === 'approval' && i.state === 'pending');
  const tool = turn.items.some((i) => i.kind === 'tool' && i.state === 'running');
  const label = waiting ? t('waitingApproval') : tool ? t('working') : turn.items.some((i) => i.kind === 'text') ? t('thinkingMore') : t('thinking');
  const secs = turn.startedAt ? Math.max(0, Math.floor((now - turn.startedAt) / 1000)) : null;
  return (
    <div class={`thinking${waiting ? ' paused' : ''}`} role="status" aria-live="polite">
      <span class="orb" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span class="tlabel">{label}</span>
      {secs !== null && secs >= 1 && <span class="tsecs">{secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${secs % 60}s`}</span>}
    </div>
  );
}

function Markdown({ text, streaming }: { text: string; streaming: boolean }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  const onClick = (e: MouseEvent) => {
    const btn = (e.target as HTMLElement).closest('button[data-copy]');
    const code = (btn?.parentElement?.querySelector('code') as HTMLElement | null)?.innerText;
    if (btn && code != null) {
      copyText(code);
      btn.textContent = '✓';
      setTimeout(() => (btn.textContent = '⧉'), 1200);
    }
  };
  return <div class={`msg assistant${streaming ? ' streaming' : ''}`} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}

type ComposerProps = {
  sessionId: string | null;
  disabled: boolean;
  running: boolean;
  state: StateDto;
  mode: ChatMode;
  onMode: (m: ChatMode) => Promise<void>;
  shortcuts: ShortcutDto[];
  shortcutReq: { sc: ShortcutDto; n: number } | null;
  onEditShortcuts: () => void;
  ensureSession: (opts?: { fresh?: boolean; model?: string | null }) => Promise<string>;
  onStop: () => void;
  onSent?: () => void;
};

function Composer(props: ComposerProps) {
  const key = props.sessionId ? draftKey(props.sessionId) : 'hca.draft.new';
  const [text, setText] = useState('');
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [files, setFiles] = useState<Pending[]>([]);
  const [modeMenu, setModeMenu] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setText(localStorage.getItem(key) ?? '');
    setPendingId(null);
    setFailed(null);
  }, [key]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  const patchFile = (k: string, p: Partial<Pending>) => setFiles((xs) => xs.map((x) => (x.key === k ? { ...x, ...p } : x)));

  const addFiles = async (list: FileList | File[]) => {
    const sid = await props.ensureSession();
    for (const f of [...list].slice(0, 10)) {
      const isVideo = f.type.startsWith('video/');
      const isImage = f.type.startsWith('image/') || /\.(heic|heif)$/i.test(f.name);
      if (!isVideo && !isImage) continue;
      const k = uuid();
      const abort = new AbortController();
      const preview = isImage ? URL.createObjectURL(f) : undefined;
      setFiles((xs) => [...xs, { key: k, name: f.name, kind: isVideo ? 'video' : 'image', preview, progress: 0, state: 'preparing', abort }]);
      void (async () => {
        try {
          let blob: Blob = f;
          let mime = f.type || 'video/mp4';
          let name = f.name;
          if (isImage) {
            blob = await compressImage(f, props.state.limits.image_max_edge);
            mime = 'image/jpeg';
            name = name.replace(/\.[^.]+$/, '') + '.jpg';
          }
          if (blob.size > props.state.limits.upload_max_mb * 1024 * 1024) throw new Error(`> ${props.state.limits.upload_max_mb} MB`);
          patchFile(k, { state: 'uploading' });
          const up = await uploadFile(sid, blob, name, mime, (p) => patchFile(k, { progress: p, ...(p >= 1 && isVideo ? { state: 'processing' } : {}) }), abort.signal);
          patchFile(k, { state: 'ready', upload: up, progress: 1 });
        } catch (e) {
          if (!abort.signal.aborted) patchFile(k, { state: 'error', error: String((e as Error).message) });
        }
      })();
    }
  };

  const removeFile = (p: Pending) => {
    p.abort?.abort();
    if (p.upload) void deleteUpload(p.upload.id);
    if (p.preview) URL.revokeObjectURL(p.preview);
    setFiles((xs) => xs.filter((x) => x.key !== p.key));
  };

  const busyFiles = files.some((f) => f.state === 'preparing' || f.state === 'uploading' || f.state === 'processing');

  const submitText = async (body: string, opts: { fresh?: boolean; model?: string | null; keepDraft?: boolean } = {}) => {
    if (!body || sending || props.disabled || busyFiles) return;
    setSending(true);
    try {
      // The id survives retries, so a double tap or a resend after a dropped
      // connection is recognised by the server and never creates a second turn.
      const id = pendingId ?? uuid();
      setPendingId(id);
      const sid = await props.ensureSession(opts);
      const ready = opts.fresh ? [] : files.filter((f) => f.state === 'ready' && f.upload && f.upload.session_id === sid);
      await api(`sessions/${sid}/messages`, { method: 'POST', body: { client_msg_id: id, text: body, ...(ready.length ? { attachments: ready.map((f) => f.upload!.id) } : {}) } });
      props.onSent?.();
      if (!opts.keepDraft) {
        setText('');
        localStorage.removeItem(draftKey(sid));
        localStorage.removeItem('hca.draft.new');
      }
      if (ready.length) {
        ready.forEach((f) => f.preview && URL.revokeObjectURL(f.preview));
        setFiles((xs) => xs.filter((x) => !ready.includes(x)));
      }
      setPendingId(null);
      setFailed(null);
    } catch (e) {
      setFailed(e instanceof ApiError && e.status < 500 && e.status !== 409 ? e.message : t('sendFailed'));
    } finally {
      setSending(false);
    }
  };

  const runShortcut = (sc: ShortcutDto) => {
    let input = '';
    if (/\{\{\s*input\s*\}\}/.test(sc.template)) {
      const v = prompt(`${sc.name}: ${t('inputPrompt')}`, '');
      if (v === null) return;
      input = v;
    }
    const body = renderTemplate(sc.template, input, props.state.timezone);
    if (sc.action === 'send') {
      setPendingId(null);
      void submitText(body, { fresh: sc.new_session, model: sc.model ?? null, keepDraft: true });
    } else {
      setText(body);
      localStorage.setItem(key, body);
      ref.current?.focus();
    }
  };

  useEffect(() => {
    if (props.shortcutReq) runShortcut(props.shortcutReq.sc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.shortcutReq?.n]);

  return (
    <footer
      class="composer"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (e.dataTransfer?.files?.length) void addFiles(e.dataTransfer.files);
      }}
    >
      {files.length > 0 && (
        <div class="pending-files">
          {files.map((f) => (
            <div key={f.key} class={`pf ${f.state}`}>
              {f.preview ? <img src={f.preview} alt="" /> : <span class="vid">🎬</span>}
              <div class="pf-info">
                <span class="small">{f.name}</span>
                <span class="small">
                  {f.state === 'uploading'
                    ? `${t('uploading')} ${Math.round(f.progress * 100)}%`
                    : f.state === 'processing'
                      ? t('processing')
                      : f.state === 'ready'
                        ? f.upload?.frames
                          ? `${f.upload.frames.length} ${t('videoFrames')}: ${f.upload.frames.map((x) => x.label).join(' ')}`
                          : t('ready')
                        : f.state === 'error'
                          ? `${t('uploadFailed')}: ${f.error ?? ''}`
                          : '…'}
                </span>
              </div>
              <button class="icon small" aria-label={t('remove')} onClick={() => removeFile(f)}>
                ✕
              </button>
            </div>
          ))}
          <div class="small muted">{t('attachNote')}</div>
        </div>
      )}
      {failed && <div class="err small">{failed}</div>}
      {modeMenu && (
        <div class="mode-menu" role="menu">
          {(['auto', 'bypass', 'ask', 'plan'] as ChatMode[]).map((m) => (
            <button
              key={m}
              role="menuitemradio"
              aria-checked={props.mode === m}
              class={`mode-opt m-${m}${props.mode === m ? ' active' : ''}`}
              onClick={() => {
                setModeMenu(false);
                void props.onMode(m);
              }}
            >
              <strong>
                {MODE_ICON[m]} {tk(`mode_${m}`)}
              </strong>
              <span class="small">{tk(`modeDesc_${m}`)}</span>
            </button>
          ))}
          <div class="small muted">{t('modeHint')}</div>
        </div>
      )}
      <div class="inputbox">
        <button class="icon attach" aria-label={t('attach')} disabled={props.disabled} onClick={() => fileRef.current?.click()}>
          <Svg d={ICON.image} size={22} />
        </button>
        <input
          ref={fileRef}
          type="file"
          accept="image/*,video/*"
          multiple
          hidden
          onChange={(e) => {
            const el = e.target as HTMLInputElement;
            if (el.files?.length) void addFiles(el.files);
            el.value = '';
          }}
        />
        <textarea
          ref={ref}
          rows={1}
          value={text}
          disabled={props.disabled}
          placeholder={isTouch ? t('placeholder') : t('placeholderDesktop')}
          onPaste={(e) => {
            const imgs = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
            if (imgs.length) {
              e.preventDefault();
              void addFiles(imgs);
            }
          }}
          onInput={(e) => {
            const v = (e.target as HTMLTextAreaElement).value;
            setText(v);
            setPendingId(null);
            localStorage.setItem(key, v);
          }}
          onKeyDown={(e) => {
            // Desktop: Enter sends, Shift+Enter newline. Touch: Enter is a newline.
            // Never send while an IME (e.g. Zhuyin/Cangjie) is composing.
            if (e.key === 'Enter' && !e.shiftKey && !isTouch && !e.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              void submitText(text.trim());
            }
          }}
        />
        {props.running ? (
          <button class="send stop" onClick={props.onStop} aria-label={t('stop')}>
            <Svg d={ICON.stop} />
          </button>
        ) : (
          <button class="send" onClick={() => void submitText(text.trim())} disabled={sending || props.disabled || !text.trim() || busyFiles} aria-label={t('send')}>
            <Svg d={ICON.send} />
          </button>
        )}
      </div>
      <div class="below">
        <button class={`mode-pill m-${props.mode}`} onClick={() => setModeMenu((x) => !x)} aria-label={t('chatMode')} aria-expanded={modeMenu}>
          {MODE_ICON[props.mode]} {tk(`mode_${props.mode}`)} ▾
        </button>
        <div class="chips" role="toolbar" aria-label={t('shortcuts')}>
          {props.shortcuts.map((sc) => (
            <button key={sc.id} class="chip" disabled={props.disabled} onClick={() => runShortcut(sc)}>
              {sc.icon} {sc.name}
            </button>
          ))}
          <button class="chip edit" onClick={props.onEditShortcuts} aria-label={t('editShortcuts')}>
            ✎
          </button>
        </div>
      </div>
    </footer>
  );
}

function Drawer(props: { sessions: SessionDto[]; current: string | null; onClose: () => void; onPick: (id: string) => void; onNew: () => void; onChanged: () => Promise<void> }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<SessionDto[] | null>(null);
  useEffect(() => {
    if (!q.trim()) return setFound(null);
    const h = setTimeout(async () => setFound((await api<{ sessions: SessionDto[] }>(`sessions?q=${encodeURIComponent(q.trim())}`)).sessions), 250);
    return () => clearTimeout(h);
  }, [q]);
  const list = found ?? props.sessions;
  return (
    <div class="overlay" onClick={props.onClose}>
      <nav class="drawer" onClick={(e) => e.stopPropagation()}>
        <div class="drawer-head">
          <button class="primary" onClick={props.onNew}>＋ {t('newChat')}</button>
          <button class="icon" onClick={props.onClose} aria-label={t('close')}>✕</button>
        </div>
        <input class="search" type="search" placeholder={t('search')} value={q} onInput={(e) => setQ((e.target as HTMLInputElement).value)} />
        <ul>
          {list.map((s) => (
            <li key={s.id} class={s.id === props.current ? 'active' : ''}>
              <button class="pick" onClick={() => props.onPick(s.id)}>
                <span class="t">{s.title}</span>
                {s.state === 'running' && <span class="pill run">{t('running')}</span>}
              </button>
              <button
                class="icon small"
                aria-label={t('rename')}
                onClick={async () => {
                  const title = prompt(t('rename'), s.title)?.trim();
                  if (title) {
                    await api(`sessions/${s.id}`, { method: 'PATCH', body: { title } });
                    await props.onChanged();
                  }
                }}
              >
                ✎
              </button>
              <button
                class="icon small danger"
                aria-label={t('delete')}
                onClick={async () => {
                  if (confirm(t('confirmDelete'))) {
                    await api(`sessions/${s.id}`, { method: 'DELETE' });
                    await props.onChanged();
                  }
                }}
              >
                🗑
              </button>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}

function AuthPanel(props: {
  auth: AuthView;
  state: StateDto;
  login: { id: string; url: string; code: string; done: boolean | null; error?: string } | null;
  onClose: () => void;
  onStartLogin: () => Promise<void>;
  onCancelLogin: () => Promise<void>;
  onLogout: () => Promise<void>;
}) {
  const { auth, login } = props;
  const st = auth.status;
  const email = st?.fields.email as string | undefined;
  const plan = st?.fields.planType as string | undefined;
  const [err, setErr] = useState<string | null>(null);
  return (
    <div class="overlay" onClick={props.onClose}>
      <div class="sheet" onClick={(e) => e.stopPropagation()}>
        <div class="drawer-head">
          <h2>{t('settings')}</h2>
          <button class="icon" onClick={props.onClose} aria-label={t('close')}>✕</button>
        </div>
        <dl class="kv">
          <dt>{t('authMode')}</dt>
          <dd>{auth.mode === 'chatgpt' ? t('modeSubscription') : auth.mode === 'api_key' ? t('modeApiKey') : '—'}</dd>
          <dt>{t('account')}</dt>
          <dd>{st?.loggedIn ? `${t('loggedIn')} (${st.authMethod})` : t('notLoggedIn')}</dd>
          {email && (
            <>
              <dt>Email</dt>
              <dd>{email}</dd>
            </>
          )}
          {plan && (
            <>
              <dt>{t('plan')}</dt>
              <dd>{plan}</dd>
            </>
          )}
          <dt>Codex</dt>
          <dd>{props.state.engine_version}</dd>
        </dl>
        {st?.mismatch && <div class="err small">{t('authMismatch')}</div>}
        {st?.loggedIn && (
          <>
            <h3>{t('usage')}</h3>
            <UsageBars state={props.state} />
          </>
        )}

        {auth.mode === 'chatgpt' && !st?.loggedIn && (
          <section class="login">
            <h3>{t('loginTitle')}</h3>
            <p class="help">{t('loginHelp')}</p>
            {!login && (
              <button
                class="primary"
                onClick={() => {
                  setErr(null);
                  props.onStartLogin().catch((e) => setErr(String(e?.message ?? e)));
                }}
              >
                {t('loginStart')}
              </button>
            )}
            {err && <div class="err small">{err}</div>}
            {login && (
              <>
                <a class="primary button" href={login.url} target="_blank" rel="noopener noreferrer">
                  {t('loginOpen')}
                </a>
                <div class="device-code">
                  <span class="label">{t('loginCode')}</span>
                  <code>{login.code}</code>
                  <button class="icon small" aria-label={t('copy')} onClick={() => copyText(login.code)}>
                    ⧉
                  </button>
                </div>
                {login.done === null && <p class="help">{t('loginWaiting')}</p>}
                {login.done === true && <div class="ok">{t('loginDone')}</div>}
                {login.done === false && <div class="err small">{t('loginFailed')}{login.error ? `: ${login.error}` : ''}</div>}
                <button onClick={() => void props.onCancelLogin()}>{t('loginCancel')}</button>
              </>
            )}
          </section>
        )}
        {st?.loggedIn && auth.mode !== 'none' && <button onClick={() => void props.onLogout()}>{t('logout')}</button>}
      </div>
    </div>
  );
}
