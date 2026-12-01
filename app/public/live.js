// Live view panel under the terminal: draws a snapshot of the learner's sandbox
// (Git commit timeline + file status, or a file tree with permissions).
const NS = 'http://www.w3.org/2000/svg';
const LANE_COLORS = ['var(--lane-0)', 'var(--lane-1)', 'var(--lane-2)', 'var(--lane-3)', 'var(--lane-4)'];

function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) k === 'class' ? (e.className = v) : e.setAttribute(k, v);
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}
function svg(tag, attrs = {}, ...kids) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) e.setAttribute(k, v);
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}

// ---------- Git ----------
/** Assign each commit a lane. The first-parent chain of main always stays on lane 0. */
export function layoutCommits(commits) {
  const byHash = new Map(commits.map((c) => [c.hash, c]));
  const tip = commits.find((c) => c.refs.some((r) => r === 'main' || r === 'HEAD -> main')) ?? null;
  const mainLine = new Set();
  for (let c = tip; c; c = byHash.get(c.parents[0])) mainLine.add(c.hash);

  const lanes = ['__main__'];
  const pos = new Map();
  commits.forEach((c, row) => {
    let lane;
    if (mainLine.has(c.hash)) lane = 0;
    else {
      lane = lanes.indexOf(c.hash);
      if (lane <= 0) {
        lane = lanes.findIndex((v, i) => i > 0 && v == null);
        if (lane === -1) lane = lanes.push(null) - 1;
      }
    }
    for (let k = 1; k < lanes.length; k++) if (lanes[k] === c.hash && k !== lane) lanes[k] = null;
    pos.set(c.hash, { row, lane });
    if (lane > 0) lanes[lane] = c.parents[0] && !mainLine.has(c.parents[0]) ? c.parents[0] : null;
    for (const p of c.parents.slice(1)) {
      if (mainLine.has(p) || lanes.includes(p)) continue;
      let free = lanes.findIndex((v, i) => i > 0 && v == null);
      if (free === -1) free = lanes.push(null) - 1;
      lanes[free] = p;
    }
  });
  return { pos, laneCount: Math.max(1, ...[...pos.values()].map((p) => p.lane + 1)) };
}

function renderTimeline(data) {
  const commits = data.commits;
  if (!commits.length) return el('p', { class: 'live-empty' }, 'No commits yet. Your first commit will appear here.');
  const { pos, laneCount } = layoutCommits(commits);
  const n = commits.length;
  const DX = 112;
  const DY = 46;
  const X0 = 50;
  const Y0 = 34;
  const x = (row) => X0 + (n - 1 - row) * DX; // oldest on the left, newest on the right
  const y = (lane) => Y0 + lane * DY;
  const width = X0 * 2 + (n - 1) * DX;
  const height = Y0 + (laneCount - 1) * DY + 44;
  const root = svg('svg', { class: 'timeline', width, height, viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `Commit timeline with ${n} commits` });

  const edges = svg('g', { class: 'edges' });
  const nodes = svg('g');
  for (const c of commits) {
    const a = pos.get(c.hash);
    for (const p of c.parents) {
      const b = pos.get(p);
      if (!b) continue;
      const lane = Math.max(a.lane, b.lane);
      const [x1, y1, x2, y2] = [x(b.row), y(b.lane), x(a.row), y(a.lane)];
      const mid = (x1 + x2) / 2;
      const d = y1 === y2 ? `M${x1} ${y1} H${x2}` : `M${x1} ${y1} C${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`;
      edges.append(svg('path', { d, stroke: LANE_COLORS[lane % LANE_COLORS.length] }));
    }
  }
  for (const c of commits) {
    const { row, lane } = pos.get(c.hash);
    const cx = x(row);
    const cy = y(lane);
    const isHead = c.hash === data.head;
    const g = svg('g', { class: `commit${isHead ? ' head' : ''}` });
    g.append(svg('title', {}, `${c.hash}  ${c.subject}\n${c.author}, ${c.when}${c.parents.length > 1 ? '\n(merge commit)' : ''}`));
    g.append(svg('circle', { cx, cy, r: isHead ? 9 : 7, fill: LANE_COLORS[lane % LANE_COLORS.length] }));
    const label = c.subject.length > 16 ? `${c.subject.slice(0, 15)}…` : c.subject;
    g.append(svg('text', { x: cx, y: cy + 22, class: 'subj', 'text-anchor': 'middle' }, label));
    g.append(svg('text', { x: cx, y: cy + 34, class: 'hash', 'text-anchor': 'middle' }, c.hash));
    // branch / tag labels
    const refs = c.refs.map((r) => r.replace(/^HEAD -> /, '➜ ')).filter((r) => r !== 'HEAD');
    if (refs.length) {
      const text = refs.join(', ');
      const w = Math.min(DX - 6, text.length * 6.6 + 12);
      g.append(svg('rect', { x: cx - w / 2, y: cy - 27, width: w, height: 16, rx: 4, class: 'ref' }));
      g.append(svg('text', { x: cx, y: cy - 15.5, class: 'ref-t', 'text-anchor': 'middle' }, text.length > 17 ? `${text.slice(0, 16)}…` : text));
    }
    nodes.append(g);
  }
  root.append(edges, nodes);
  return root;
}

function renderGitStatus(data) {
  const cols = { modified: [], staged: [], conflict: [], untracked: [] };
  for (const f of data.files) cols[f.area]?.push(f);
  const changeName = { M: 'modified', A: 'new', D: 'deleted', R: 'renamed' };
  const chip = (f) => el('span', { class: `file ${f.area}`, title: f.change ? changeName[f.change] ?? f.change : f.area }, f.name);
  const col = (title, hint, files) =>
    el('div', { class: 'area' }, el('div', { class: 'area-h' }, title, el('small', {}, hint)), files.length ? files.map(chip) : el('span', { class: 'none' }, 'clean'));
  return el('div', { class: 'areas' },
    col('Working directory', 'edited, not staged', [...cols.conflict, ...cols.modified, ...cols.untracked]),
    el('div', { class: 'area-arrow' }, 'git add →'),
    col('Staging area', 'in the next commit', cols.staged),
    el('div', { class: 'area-arrow' }, 'git commit →'),
    el('div', { class: 'area' }, el('div', { class: 'area-h' }, 'Repository', el('small', {}, 'history')), el('span', { class: 'none' }, `${data.commits.length}${data.commits.length >= 40 ? '+' : ''} commit${data.commits.length === 1 ? '' : 's'}`)));
}

function renderGit(data) {
  if (!data.exists) return el('p', { class: 'live-empty' }, `No Git repository at ${data.target} yet.`);
  const badges = [
    el('span', { class: 'badge' }, 'on branch ', el('b', {}, data.branch || '(detached)')),
    data.state === 'merging' ? el('span', { class: 'badge warn' }, 'merge in progress') : null,
    data.state === 'rebasing' ? el('span', { class: 'badge warn' }, 'rebase in progress') : null,
    data.files.some((f) => f.area === 'conflict') ? el('span', { class: 'badge bad' }, 'conflicts to resolve') : null,
  ];
  const scroller = el('div', { class: 'timeline-scroll' }, renderTimeline(data));
  requestAnimationFrame(() => { scroller.scrollLeft = scroller.scrollWidth; }); // newest in view
  return el('div', {}, el('div', { class: 'live-badges' }, badges), renderGitStatus(data), scroller);
}

// ---------- tree ----------
function modeString(type, mode) {
  const bits = mode.padStart(3, '0').slice(-3);
  const map = ['---', '--x', '-w-', '-wx', 'r--', 'r-x', 'rw-', 'rwx'];
  return (type === 'dir' ? 'd' : '-') + [...bits].map((b) => map[Number(b)] ?? '???').join('');
}

function renderTree(data) {
  if (!data.exists) return el('p', { class: 'live-empty' }, `${data.target} doesn't exist yet.`);
  if (!data.entries.length) return el('p', { class: 'live-empty' }, `${data.target} is empty.`);
  const rows = data.entries.map((e) => {
    const depth = e.path.split('/').length - 1;
    const name = e.path.split('/').pop();
    return el('div', { class: `tree-row t-${e.type}`, style: `--depth:${depth}` },
      el('span', { class: 'icon', 'aria-hidden': 'true' }, e.type === 'dir' ? '📁' : /x/.test(modeString(e.type, e.mode).slice(1, 4)) ? '⚙️' : '📄'),
      el('span', { class: 'name' }, name + (e.type === 'dir' ? '/' : '')),
      el('code', { class: 'mode', title: `octal ${e.mode}` }, modeString(e.type, e.mode), ' ', el('small', {}, e.mode)));
  });
  return el('div', { class: 'tree' }, el('div', { class: 'tree-root' }, `📂 ${data.target}`), rows);
}

// ---------- panel ----------
export class LivePanel {
  constructor(lesson, api) {
    this.lesson = lesson;
    this.api = api;
    this.body = el('div', { class: 'live-body' }, el('p', { class: 'live-empty' }, 'Waiting for your sandbox…'));
    const title = lesson.visual.type === 'git' ? 'Live repository view' : 'Live file view';
    this.toggle = el('button', { class: 'live-toggle', 'aria-expanded': 'true' }, `▾ ${title}`);
    this.updated = el('span', { class: 'live-updated' });
    this.root = el('section', { class: 'live', 'aria-label': title }, el('div', { class: 'live-bar' }, this.toggle, el('code', {}, lesson.visual.target), this.updated), this.body);
    this.toggle.addEventListener('click', () => {
      const open = this.root.classList.toggle('collapsed');
      this.toggle.setAttribute('aria-expanded', String(!open));
      this.toggle.textContent = `${open ? '▸' : '▾'} ${title}`;
    });
    this.timer = setInterval(() => document.visibilityState === 'visible' && this.refresh(), 15000);
  }

  /** Refresh soon (debounced), e.g. after the learner presses Enter. */
  poke(delay = 700) {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.refresh(), delay);
  }

  async refresh() {
    if (this.busy || this.root.classList.contains('collapsed')) return;
    this.busy = true;
    try {
      const data = await this.api(`/api/lessons/${this.lesson.id}/visual`);
      this.body.replaceChildren(data.type === 'git' ? renderGit(data) : renderTree(data));
      this.updated.textContent = `updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
    } catch {
      /* sandbox not ready yet; try again on the next poke */
    } finally {
      this.busy = false;
    }
  }

  dispose() {
    clearInterval(this.timer);
    clearTimeout(this.debounce);
  }
}
