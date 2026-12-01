// Live visual aids: small read-only snapshots of the learner's sandbox that the
// browser draws as diagrams (a Git commit timeline, a file tree). Lessons opt in with:
//
//   visual: { type: git, repo: ~/website }
//   visual: { type: tree, path: ~/playground }
//
// Paths come from lesson content (trusted) but are still validated so they can't
// be used to inject shell syntax.
const SAFE_PATH = /^~(\/[A-Za-z0-9._-]+)*$/;
const SEP = '\x1f'; // unit separator: never appears in commit subjects or ref names

export function validateVisual(visual, file) {
  if (!visual) return;
  const path = visual.repo ?? visual.path;
  if (!['git', 'tree'].includes(visual.type)) throw new Error(`${file}: unknown visual type ${visual.type}`);
  if (!SAFE_PATH.test(path ?? '')) throw new Error(`${file}: visual path must look like ~/dir`);
}

const scripts = {
  git: (repo) => `
cd ${repo} 2>/dev/null || { echo NOREPO; exit 0; }
git rev-parse --git-dir >/dev/null 2>&1 || { echo NOREPO; exit 0; }
echo "BRANCH${SEP}$(git branch --show-current)"
echo "HEAD${SEP}$(git rev-parse --short HEAD 2>/dev/null)"
[ -f "$(git rev-parse --git-dir)/MERGE_HEAD" ] && echo "STATE${SEP}merging"
[ -d "$(git rev-parse --git-dir)/rebase-merge" ] || [ -d "$(git rev-parse --git-dir)/rebase-apply" ] && echo "STATE${SEP}rebasing"
git status --porcelain=v1 2>/dev/null | head -40 | sed "s/^/STATUS${SEP}/"
git log --all --topo-order -n 40 --format="COMMIT${SEP}%h${SEP}%p${SEP}%an${SEP}%ar${SEP}%D${SEP}%s" 2>/dev/null
`,
  tree: (path) => `
cd ${path} 2>/dev/null || { echo NODIR; exit 0; }
find . -mindepth 1 -maxdepth 4 -not -path '*/.git/*' -not -name .git -printf '%y${SEP}%P${SEP}%m\\n' 2>/dev/null | sort -t'${SEP}' -k2 | head -200
`,
};

function parseGit(out) {
  if (out.startsWith('NOREPO')) return { exists: false };
  const res = { exists: true, branch: '', head: '', state: null, files: [], commits: [] };
  for (const line of out.split('\n')) {
    const [kind, ...f] = line.split(SEP);
    if (kind === 'BRANCH') res.branch = f[0];
    else if (kind === 'HEAD') res.head = f[0];
    else if (kind === 'STATE') res.state = f[0];
    else if (kind === 'STATUS') {
      const raw = f.join(SEP);
      const x = raw[0];
      const y = raw[1];
      const name = raw.slice(3);
      // Porcelain: X = staging area, Y = working directory, "??" = untracked
      if (raw.startsWith('??')) res.files.push({ name, area: 'untracked' });
      else {
        if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) res.files.push({ name, area: 'conflict' });
        else {
          if (x !== ' ') res.files.push({ name, area: 'staged', change: x });
          if (y !== ' ') res.files.push({ name, area: 'modified', change: y });
        }
      }
    } else if (kind === 'COMMIT') {
      const [hash, parents, author, when, refs, ...subject] = f;
      res.commits.push({
        hash,
        parents: parents ? parents.split(' ') : [],
        author,
        when,
        refs: refs ? refs.split(', ').filter(Boolean) : [],
        subject: subject.join(SEP),
      });
    }
  }
  return res;
}

function parseTree(out) {
  if (out.startsWith('NODIR')) return { exists: false };
  const entries = out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [type, path, mode] = l.split(SEP);
      return { type: type === 'd' ? 'dir' : type === 'l' ? 'link' : 'file', path, mode };
    });
  return { exists: true, entries };
}

export async function snapshot(sandboxes, rec, visual) {
  const target = visual.repo ?? visual.path;
  const res = await sandboxes.run(rec, scripts[visual.type](target), { timeoutMs: 4000, maxBytes: 64_000 });
  const data = visual.type === 'git' ? parseGit(res.stdout) : parseTree(res.stdout);
  return { type: visual.type, target, ...data };
}
