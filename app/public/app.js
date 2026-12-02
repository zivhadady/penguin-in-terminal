import { Terminal } from '/vendor/xterm/xterm.mjs';
import { FitAddon } from '/vendor/xterm-fit/addon-fit.mjs';
import { explainBlock, looksLikeCommand } from '/explain.js';
import { LivePanel } from '/live.js';

const view = document.getElementById('view');
let cleanup = () => {};
let glossary = { commands: {}, operators: {}, special: {} };
const glossaryReady = fetch('/api/glossary', { credentials: 'same-origin' })
  .then((r) => (r.ok ? r.json() : glossary))
  .then((g) => { glossary = g; })
  .catch(() => {});

// ---------- helpers ----------
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: method === 'GET' ? {} : { 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    // GitHub sign-in: show the sign-in page. ALB: a full reload sends the user through sign-in.
    if (data.signIn) throw Object.assign(new Error('Please sign in'), { status: 401, signIn: data.signIn });
    location.reload();
  }
  if (!res.ok) throw Object.assign(new Error(data.error ?? `Request failed (${res.status})`), { status: res.status });
  return data;
}

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v; // only used for server-rendered lesson markdown
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') el.style.cssText = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(String(c)));
  return el;
}

let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

/** Piece-by-piece breakdown of a command block, built from the glossary. */
function renderExplanation(text) {
  const lines = explainBlock(text, glossary);
  return h('div', { class: 'explain' },
    h('div', { class: 'explain-title' }, 'How this command works'),
    lines.map(({ line, parts }) => h('div', { class: 'explain-line' },
      lines.length > 1 ? h('code', { class: 'explain-src' }, line) : null,
      h('div', { class: 'explain-chips', 'aria-hidden': 'true' }, parts.map((p) => h('code', { class: `chip k-${p.kind}` }, p.text))),
      h('dl', {}, parts.filter((p) => p.desc).flatMap((p) => [h('dt', {}, h('code', { class: `chip k-${p.kind}` }, p.text)), h('dd', {}, p.desc)])))),
    h('div', { class: 'explain-legend' },
      [['cmd', 'program'], ['sub', 'subcommand'], ['flag', 'option'], ['value', 'value'], ['path', 'file / path'], ['op', 'operator']]
        .map(([k, label]) => h('span', {}, h('i', { class: `k-${k}` }), label))));
}

/** Add Explain / Paste / Copy buttons to code blocks inside rendered markdown. */
function enhanceCode(root, terminal) {
  root.querySelectorAll('pre').forEach((pre) => {
    const text = pre.textContent.replace(/\n$/, '');
    const bar = h('span', { class: 'copy' });
    if (looksLikeCommand(text, glossary)) {
      let panel;
      const btn = h('button', { class: 'btn small explain-btn', 'aria-expanded': 'false', title: 'Break this command down piece by piece' }, '? Explain');
      btn.addEventListener('click', () => {
        if (!panel) panel = pre.insertAdjacentElement('afterend', renderExplanation(text));
        else panel.hidden = !panel.hidden;
        btn.setAttribute('aria-expanded', String(!panel.hidden));
      });
      pre.parentElement.insertBefore(h('div', { class: 'code-tools' }, btn), pre.nextSibling);
    }
    if (terminal) {
      bar.append(h('button', { class: 'btn small', title: 'Type this into the terminal (you press Enter)', onclick: () => terminal.paste(text) }, '▶ Paste'), ' ');
    }
    bar.append(h('button', { class: 'btn small', onclick: async () => { await navigator.clipboard.writeText(text); toast('Copied'); } }, 'Copy'));
    pre.append(bar);
  });
}

// ---------- router ----------
const routes = [
  [/^#?\/?$/, renderCatalog],
  [/^#\/lesson\/([a-z0-9-]+)$/, (m) => renderLesson(m[1])],
  [/^#\/about$/, renderAbout],
];

async function route() {
  cleanup();
  cleanup = () => {};
  const hash = location.hash || '#/';
  for (const [re, fn] of routes) {
    const m = hash.match(re);
    if (m) {
      view.replaceChildren(h('div', { class: 'loading' }, 'Loading…'));
      try {
        await fn(m);
      } catch (err) {
        if (err.signIn) return renderSignIn(err.signIn);
        view.replaceChildren(h('div', { class: 'container' }, h('h2', {}, 'Something went wrong'), h('p', {}, err.message), h('a', { href: '#/' }, '← Back to tracks')));
      }
      view.focus({ preventScroll: true });
      return;
    }
  }
  view.replaceChildren(h('div', { class: 'container' }, h('h2', {}, 'Page not found'), h('a', { href: '#/' }, '← Back to tracks')));
}
window.addEventListener('hashchange', route);

// ---------- catalog ----------
async function renderCatalog() {
  const { tracks, progress } = await api('/api/tracks');
  const totalSteps = (t) => t.lessons.reduce((n, l) => n + l.steps, 0);
  const doneSteps = (t) => t.lessons.reduce((n, l) => n + (progress[l.id]?.completedSteps.length ?? 0), 0);

  const cards = tracks.map((t) => {
    const total = totalSteps(t);
    const pct = total ? Math.round((doneSteps(t) / total) * 100) : 0;
    const soon = t.status === 'coming-soon';
    return h('section', { class: `track${soon ? ' soon' : ''}`, style: `--track-color:${t.color ?? 'var(--accent)'}` },
      h('div', { style: 'display:flex;justify-content:space-between;align-items:baseline;gap:8px' },
        h('h2', {}, t.title),
        soon ? h('span', { class: 'pill' }, 'Coming soon') : h('span', { class: 'pill' }, `${pct}% complete`)),
      h('p', { class: 'tagline' }, t.tagline),
      h('div', { class: 'desc', html: t.description }),
      soon ? null : h('div', { class: 'bar', 'aria-hidden': 'true' }, h('i', { style: `width:${pct}%` })),
      h('ol', { class: 'lesson-list' }, t.lessons.map((l, i) => {
        const p = progress[l.id];
        return h('li', { class: p?.completedAt ? 'done' : '' },
          h('a', { href: `#/lesson/${l.id}` },
            h('span', { class: 'num' }, p?.completedAt ? '✓' : String(i + 1)),
            h('span', {}, l.title),
            h('span', { class: 'meta' }, `${p?.completedSteps.length ?? 0}/${l.steps} · ${l.minutes ?? 10} min`)));
      })));
  });

  view.replaceChildren(h('div', { class: 'container' },
    h('div', { class: 'hero' },
      h('h1', {}, 'Learn DevOps by doing it.'),
      h('p', {}, 'Every lesson comes with a real Linux terminal in your browser. Follow the steps, type real commands, and get instant feedback when you get it right.'),
      h('div', { class: 'facts' }, h('span', {}, 'Private sandbox per learner'), h('span', {}, 'Nothing to install'), h('span', {}, 'Safe to break'), h('span', {}, 'Progress saved automatically'))),
    h('div', { class: 'tracks' }, cards)));
}

// ---------- terminal ----------
class SandboxTerminal {
  constructor(container, overlay, statusEl, onReady) {
    this.container = container;
    this.overlay = overlay;
    this.statusEl = statusEl;
    this.onReady = onReady;
    this.term = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, "Cascadia Code", "JetBrains Mono", Menlo, Consolas, monospace',
      fontSize: 14,
      scrollback: 5000,
      theme: { background: '#0b1020', foreground: '#e2e8f0', cursor: '#22c55e', selectionBackground: '#334155' },
    });
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    this.term.open(container);
    this.term.onData((d) => {
      this.send({ t: 'i', d });
      if (d.includes('\r')) this.onEnter?.();
    });
    this.term.onResize(({ cols, rows }) => this.send({ t: 'r', c: cols, r: rows }));
    this.ro = new ResizeObserver(() => { try { this.fit.fit(); } catch { /* hidden */ } });
    this.ro.observe(container);
  }

  send(msg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  paste(text) {
    if (this.ws?.readyState !== WebSocket.OPEN) return toast('Terminal is not connected');
    this.send({ t: 'i', d: text });
    this.term.focus();
  }

  setStatus(on, text) {
    this.statusEl.replaceChildren(h('span', { class: `dot${on ? ' on' : ''}` }), ' ', text);
  }

  showOverlay(title, text, action) {
    this.overlay.replaceChildren(h('div', {}, h('h3', {}, title), text ? h('p', {}, text) : null, action ?? null));
    this.overlay.hidden = false;
  }

  connect() {
    this.ws?.close();
    this.fit.fit();
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/api/terminal?cols=${this.term.cols}&rows=${this.term.rows}`);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    ws.onopen = () => {
      this.overlay.hidden = true;
      this.setStatus(true, 'Connected');
      this.term.focus();
      this.onReady?.();
    };
    ws.onmessage = (e) => this.term.write(typeof e.data === 'string' ? e.data : new Uint8Array(e.data));
    ws.onclose = (e) => {
      if (this.ws !== ws || this.disposed) return;
      this.setStatus(false, 'Disconnected');
      const again = h('button', { class: 'btn primary', onclick: () => this.restart() }, 'Reconnect');
      if (e.code === 4000) this.showOverlay('Your sandbox has stopped', 'Sandboxes stop after a period of inactivity to free resources. Your progress is saved.', again);
      else if (e.code === 4001) this.showOverlay('Too many terminals open', 'Close other tabs running a lesson, then reconnect.', again);
      else this.showOverlay('Terminal closed', e.reason || 'The connection was lost.', again);
    };
  }

  async restart() {
    this.showOverlay('Starting your sandbox…', 'Creating a fresh, isolated Linux environment just for you.');
    this.setStatus(false, 'Starting');
    try {
      await this.start();
      this.connect();
    } catch (err) {
      this.showOverlay('Could not start the sandbox', err.message, h('button', { class: 'btn primary', onclick: () => this.restart() }, 'Try again'));
    }
  }

  dispose() {
    this.disposed = true;
    this.ro.disconnect();
    this.ws?.close();
    this.term.dispose();
  }
}

// ---------- lesson ----------
async function renderLesson(id) {
  const { lesson, progress } = await api(`/api/lessons/${id}`);
  const done = new Set(progress.completedSteps);
  let terminal;

  const status = h('span', {}, '');
  const overlay = h('div', { class: 'term-overlay' });
  const termEl = h('div', { id: 'terminal' });
  const resetBtn = h('button', {
    class: 'btn small',
    title: 'Delete this sandbox and start a clean one',
    onclick: async () => {
      if (!confirm('Reset your sandbox? All files in it will be deleted. Your lesson progress is kept.')) return;
      resetBtn.disabled = true;
      try {
        await api('/api/sandbox/reset', { method: 'POST' });
        await terminal.restart();
      } finally {
        resetBtn.disabled = false;
      }
    },
  }, '↺ Reset sandbox');

  const ENV_LABELS = { aws: 'Linux + simulated AWS account', k8s: 'Linux + simulated Kubernetes cluster' };
  const envLabel = ENV_LABELS[lesson.environment] ?? 'Linux · offline';
  const termPane = h('section', { class: 'term-pane', 'aria-label': 'Terminal' },
    h('div', { class: 'term-bar' }, status, h('span', { class: 'pill', style: 'background:#1f2937;color:#94a3b8' }, envLabel), h('span', { class: 'spacer' }), resetBtn),
    h('div', { class: 'term-wrap' }, termEl, overlay));
  const live = lesson.visual ? new LivePanel(lesson, api) : null;
  if (live) termPane.append(live.root);

  // ----- steps -----
  const stepEls = lesson.steps.map((s, i) => {
    const feedback = h('div', { hidden: true });
    const hint = s.hint ? h('div', { class: 'hint', hidden: true, html: `<strong>Hint</strong>${s.hint}` }) : null;
    const solution = s.solution ? h('div', { class: 'hint', hidden: true }, h('strong', {}, 'Solution'), h('pre', {}, h('code', {}, s.solution))) : null;
    const checkBtn = h('button', { class: 'btn primary' }, 'Check my work');
    const body = h('div', { class: 'body' },
      h('div', { html: s.body }),
      h('div', { class: 'actions' },
        checkBtn,
        hint ? h('button', { class: 'btn', onclick: () => { hint.hidden = !hint.hidden; } }, '💡 Hint') : null,
        solution ? h('button', { class: 'btn ghost', onclick: () => { solution.hidden = !solution.hidden; if (!solution.dataset.enhanced) { enhanceCode(solution, terminal); solution.dataset.enhanced = 1; } } }, 'Show solution') : null),
      hint, solution, feedback);
    const el = h('article', { class: `step${done.has(i) ? ' done' : ''}` },
      h('header', { onclick: () => el.classList.toggle('open'), role: 'button', tabindex: 0, 'aria-expanded': 'false', onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), el.classList.toggle('open')) },
        h('span', { class: 'num' }, done.has(i) ? '✓' : String(i + 1)),
        h('h3', {}, s.title)),
      body);

    checkBtn.addEventListener('click', async () => {
      checkBtn.disabled = true;
      checkBtn.textContent = 'Checking…';
      try {
        const res = await api(`/api/lessons/${lesson.id}/steps/${i}/check`, { method: 'POST' });
        feedback.hidden = false;
        feedback.className = `feedback ${res.passed ? 'ok' : 'bad'}`;
        feedback.textContent = `${res.passed ? '✅ ' : '❌ '}${res.message}`;
        live?.poke(0);
        if (res.passed) {
          done.add(i);
          el.classList.add('done');
          el.querySelector('.num').textContent = '✓';
          updateProgress();
        }
      } catch (err) {
        feedback.hidden = false;
        feedback.className = 'feedback bad';
        feedback.textContent = err.message;
      } finally {
        checkBtn.disabled = false;
        checkBtn.textContent = 'Check my work';
      }
    });
    return el;
  });

  const wrapup = h('section', { class: 'wrapup', hidden: true },
    h('h2', {}, '🎉 Lesson complete!'),
    h('div', { html: lesson.wrapup }));
  const bar = h('i', { style: 'width:0%' });
  const progressText = h('span', {});

  function updateProgress() {
    const pct = Math.round((done.size / lesson.steps.length) * 100);
    bar.style.width = `${pct}%`;
    progressText.textContent = `${done.size} of ${lesson.steps.length} steps complete`;
    const current = lesson.steps.findIndex((_, i) => !done.has(i));
    stepEls.forEach((el, i) => {
      el.classList.toggle('current', i === current);
      if (i === current) el.classList.add('open');
    });
    wrapup.hidden = current !== -1;
  }

  const guide = h('section', { class: 'guide', style: `--track-color:${lesson.track.color}` },
    h('div', { class: 'crumbs' }, h('a', { href: '#/' }, 'Tracks'), ' / ', lesson.track.title),
    h('h1', {}, lesson.title),
    h('p', { class: 'summary' }, lesson.summary),
    h('div', { class: 'concepts' }, lesson.concepts.map((c) => h('code', {}, c))),
    h('div', { style: 'font-size:13px;color:var(--muted)' }, progressText),
    h('div', { class: 'bar' }, bar),
    h('div', { class: 'intro', html: lesson.intro }),
    h('div', { class: 'steps' }, stepEls),
    wrapup,
    h('nav', { class: 'lesson-nav' },
      lesson.prev ? h('a', { class: 'btn', href: `#/lesson/${lesson.prev}` }, '← Previous lesson') : h('span'),
      lesson.next ? h('a', { class: 'btn', href: `#/lesson/${lesson.next}` }, 'Next lesson →') : h('a', { class: 'btn', href: '#/' }, 'All tracks')));

  view.replaceChildren(h('div', { class: 'player' }, guide, termPane));
  updateProgress();

  await glossaryReady;
  terminal = new SandboxTerminal(termEl, overlay, status, () => live?.refresh());
  terminal.onEnter = () => live?.poke();
  terminal.start = () => api(`/api/lessons/${lesson.id}/start`, { method: 'POST' });
  enhanceCode(guide.querySelector('.intro'), terminal);
  stepEls.forEach((el) => enhanceCode(el.querySelector('.body > div'), terminal));
  cleanup = () => {
    terminal.dispose();
    live?.dispose();
  };
  terminal.restart();
}

// ---------- sign in (AUTH_MODE=github) ----------
const SIGN_IN_PROBLEMS = {
  cancelled: 'Sign-in was cancelled.',
  expired: 'That sign-in link expired. Please try again.',
  'github-error': 'GitHub could not be reached. Please try again in a minute.',
  'new-account': 'To keep the platform free of abuse, GitHub accounts must be at least a month old to sign in.',
  blocked: 'This account can no longer sign in.',
};

function renderSignIn(loginUrl) {
  const problem = SIGN_IN_PROBLEMS[new URLSearchParams(location.search).get('signin')];
  document.getElementById('user').replaceChildren();
  view.replaceChildren(h('div', { class: 'container signin' },
    h('img', { src: '/icon.svg', alt: '', width: 72, height: 72 }),
    h('h1', {}, 'Learn Linux, Git, AWS and Kubernetes in a real terminal'),
    h('p', { class: 'lead' }, 'Every learner gets a private Linux sandbox in the browser: type real commands, press "Check my work", and get instant feedback. Free.'),
    problem ? h('p', { class: 'signin-problem', role: 'alert' }, problem) : null,
    h('a', { class: 'btn primary big', href: loginUrl }, 'Sign in with GitHub'),
    h('p', { class: 'muted small' }, 'We only read your public GitHub profile (username and display name) to keep your progress. No repository access, no emails, and we never post anything.')));
}

// ---------- about ----------
function renderAbout() {
  view.replaceChildren(h('div', { class: 'container prose' },
    h('h1', {}, 'How it works'),
    h('h2', {}, 'A real terminal, just for you'),
    h('p', {}, 'When you open a lesson, the platform starts a private Linux container for you. The terminal on the right of each lesson is a real shell in that container - every command really runs.'),
    h('h2', {}, 'Learn, try, check'),
    h('p', {}, 'Each lesson is split into small steps. Read the explanation, try the commands, then press "Check my work". The platform inspects your sandbox and tells you whether you got it right - and what to look at if not. Stuck? Use the hint, or reveal the solution.'),
    h('h2', {}, 'Safe by design'),
    h('ul', {},
      h('li', {}, 'Your sandbox has no internet access and cannot see other learners.'),
      h('li', {}, 'It runs as an unprivileged user with strict CPU, memory and process limits.'),
      h('li', {}, 'AWS lessons use a simulated AWS account inside your sandbox - no real cloud resources, no costs.'),
      h('li', {}, 'Sandboxes are deleted automatically after inactivity. Only your lesson progress is kept.')),
    h('h2', {}, 'Tips'),
    h('ul', {},
      h('li', {}, 'Use ▶ Paste on any code block to type it into the terminal, then press Enter yourself.'),
      h('li', {}, 'Press "? Explain" under a command to see what every part of it does.'),
      h('li', {}, 'In Git and Linux lessons, the live view under the terminal redraws your repository timeline or files as you work.'),
      h('li', {}, 'Tab completes file names; ↑ recalls previous commands; Ctrl+C cancels a running command.'),
      h('li', {}, 'Broke something? "Reset sandbox" gives you a clean environment.'))));
}

// ---------- boot ----------
api('/api/me').then(({ user, authMode }) => {
  const el = document.getElementById('user');
  el.replaceChildren(h('span', {}, user.name));
  if (authMode === 'alb') el.append(h('a', { class: 'btn small', href: '/logout' }, 'Sign out'));
  if (authMode === 'github') {
    el.append(h('form', { method: 'post', action: '/auth/logout' }, h('button', { class: 'btn small', type: 'submit' }, 'Sign out')));
  }
}).catch(() => {});
route();
