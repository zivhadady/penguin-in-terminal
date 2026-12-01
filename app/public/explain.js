// Command explainer: splits a shell command into pieces and describes each one
// using content/glossary.yaml. Pure functions; no DOM except render().

const OPERATORS = ['2>&1', '&&', '||', '>>', '2>', '|', '>', '<', ';'];

/** Tokenise one line of shell, keeping quotes, $(...) and operators intact. */
export function tokenize(line) {
  const tokens = [];
  let cur = '';
  let i = 0;
  const push = () => {
    if (cur) tokens.push({ text: cur });
    cur = '';
  };
  while (i < line.length) {
    const ch = line[i];
    if (ch === ' ' || ch === '\t') { push(); i++; continue; }
    if (ch === '#' && !cur) break; // comment
    if (ch === '\\' && i === line.length - 1) { i++; continue; } // line continuation
    // Operators start a new token; "2>" only counts at the start of a word.
    if (!cur || '|><;&'.includes(ch)) {
      const o = OPERATORS.find((x) => line.startsWith(x, i));
      if (o) { push(); tokens.push({ text: o, op: true }); i += o.length; continue; }
    }
    if (ch === '"' || ch === "'") {
      const end = line.indexOf(ch, i + 1);
      const stop = end === -1 ? line.length : end + 1;
      cur += line.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '$' && line[i + 1] === '(') {
      let depth = 0;
      let j = i + 1;
      for (; j < line.length; j++) {
        if (line[j] === '(') depth++;
        else if (line[j] === ')' && --depth === 0) break;
      }
      cur += line.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    cur += ch;
    i++;
  }
  push();
  return tokens;
}

const unquote = (t) => (/^(['"]).*\1$/s.test(t) ? t.slice(1, -1) : t);

const K8S_KINDS = {
  deploy: 'Deployment', deployment: 'Deployment', po: 'Pod', pod: 'Pod', rs: 'ReplicaSet', replicaset: 'ReplicaSet',
  svc: 'Service', service: 'Service', cm: 'ConfigMap', configmap: 'ConfigMap', secret: 'Secret', ns: 'Namespace',
  namespace: 'Namespace', node: 'Node', job: 'Job', sts: 'StatefulSet', statefulset: 'StatefulSet', ds: 'DaemonSet', daemonset: 'DaemonSet',
};

function describeArg(text, glossary) {
  const t = unquote(text);
  if (glossary.special?.[t]) return { kind: 'path', desc: glossary.special[t] };
  if (text.startsWith('$(')) return { kind: 'subst', desc: `Command substitution: runs ${text.slice(2, -1).split(' ')[0]} first and puts its output here.` };
  if (/^\$[A-Za-z_]/.test(t)) return { kind: 'var', desc: `The value of the shell variable ${t.replace(/^\$\{?|\}$/g, '')}.` };
  if (/^s3:\/\//.test(t)) return { kind: 'path', desc: 'An S3 location: s3://bucket/key.' };
  if (/^file:\/\//.test(t)) return { kind: 'path', desc: `Read the value from the local file ${t.slice(7)}.` };
  if (/^arn:aws:/.test(t)) return { kind: 'value', desc: 'An ARN: the unique name of an AWS resource.' };
  if (/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(t)) return { kind: 'value', desc: t === '0.0.0.0/0' ? 'CIDR range meaning every IPv4 address (the whole internet).' : `CIDR range of IP addresses.` };
  const k8s = /^(deploy|deployments?|po|pods?|rs|replicasets?|svc|services?|cm|configmaps?|secrets?|ns|namespaces?|nodes?|jobs?|sts|statefulsets?|ds|daemonsets?)\/([a-z0-9][-a-z0-9.]*)$/.exec(t);
  if (k8s) return { kind: 'value', desc: `A Kubernetes object written as type/name: the ${K8S_KINDS[k8s[1]] ?? K8S_KINDS[k8s[1].replace(/s$/, '')]} "${k8s[2]}".` };
  if (/^(~|\/|\.\.?\/)/.test(t)) return { kind: 'path', desc: t.startsWith('~') ? 'A path inside your home directory.' : 'A file or directory path.' };
  // Weaker hints (has a slash or a file extension): could be a path, or a branch like feature/cart.
  if (/\/|\.[A-Za-z0-9]{1,5}$/.test(t)) return { kind: 'path', desc: 'A file or directory path.', weak: true };
  if (/^['"]/.test(text)) return { kind: 'value', desc: 'Text in quotes, so spaces and special characters stay together as one argument.' };
  return { kind: 'arg', desc: null };
}

function lookupFlag(stack, flag) {
  for (let k = stack.length - 1; k >= 0; k--) {
    const f = stack[k].flags?.[flag];
    if (f) return typeof f === 'string' ? { desc: f } : f;
  }
  return null;
}

/** Explain one simple command (no operators). */
function explainCommand(tokens, glossary) {
  const out = [];
  let idx = 0;
  // VAR=value assignments in front of a command
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx].text)) {
    const name = tokens[idx].text.split('=')[0];
    out.push({ text: tokens[idx].text, kind: 'var', desc: `Store a value in the shell variable ${name} (use it later as $${name}).` });
    idx++;
  }
  if (idx >= tokens.length) return out;
  const name = tokens[idx].text;
  let node = glossary.commands?.[name];
  out.push({ text: name, kind: 'cmd', desc: node?.summary ?? `Runs the program "${name}".` });
  idx++;
  const stack = node ? [node] : [];
  let argPos = 0;
  let pendingValue = null;

  for (; idx < tokens.length; idx++) {
    const text = tokens[idx].text;
    if (pendingValue) {
      out.push({ text, kind: 'value', desc: `Value for ${pendingValue}.` + (describeArg(text, glossary).desc ? ' ' + describeArg(text, glossary).desc : '') });
      pendingValue = null;
      continue;
    }
    if (node?.subcommands?.[text] && !text.startsWith('-')) {
      node = node.subcommands[text];
      stack.push(node);
      argPos = 0;
      out.push({ text, kind: 'sub', desc: node.summary ?? '' });
      continue;
    }
    // Flags the glossary lists literally, including ones like -9 or +L1.
    const exact = /^[-+]/.test(text) ? lookupFlag(stack, text) : null;
    if (exact) {
      out.push({ text, kind: 'flag', desc: exact.desc });
      if (exact.value) pendingValue = text;
      continue;
    }
    if (/^--?[A-Za-z]/.test(text)) {
      const [flag, inlineValue] = text.split('=');
      let f = lookupFlag(stack, flag);
      if (!f && /^-[A-Za-z]{2,}$/.test(flag)) {
        // combined short flags: -rn = -r -n
        const parts = [...flag.slice(1)].map((c) => lookupFlag(stack, `-${c}`)?.desc).filter(Boolean);
        if (parts.length === flag.length - 1) f = { desc: `Several short options combined: ${parts.join(' + ')}` };
      }
      out.push({ text, kind: 'flag', desc: f?.desc ?? 'An option that changes how the command behaves.' });
      if (f?.value && inlineValue === undefined) pendingValue = flag;
      continue;
    }
    const a = describeArg(text, glossary);
    const role = node?.args?.[argPos] ?? node?.args?.at?.(-1);
    argPos++;
    // When the glossary says what this argument is, trust that over a weak guess.
    const kind = role && a.weak ? 'arg' : a.kind;
    const desc = role && a.weak ? null : a.desc;
    out.push({ text, kind, desc: [role && `Argument: ${role}.`, desc].filter(Boolean).join(' ') || 'An argument passed to the command.' });
  }
  return out;
}

/** Explain a whole line, which may contain pipes, redirects and && chains. */
export function explainLine(line, glossary) {
  const tokens = tokenize(line);
  const parts = [];
  let current = [];
  let redirect = null;
  const flush = () => {
    if (current.length) parts.push(...explainCommand(current, glossary));
    current = [];
  };
  for (const t of tokens) {
    if (redirect) {
      const special = glossary.special?.[t.text];
      parts.push({ text: t.text, kind: 'path', desc: special ?? `The file to ${redirect === '<' ? 'read from' : 'write to'}.` });
      redirect = null;
      continue;
    }
    if (t.op) {
      flush();
      parts.push({ text: t.text, kind: 'op', desc: glossary.operators?.[t.text] ?? '' });
      if (['>', '>>', '<', '2>'].includes(t.text)) redirect = t.text;
      continue;
    }
    current.push(t);
  }
  flush();
  return parts;
}

/** Explain a code block: joins "\" continuations and skips heredoc bodies and output lines. */
export function explainBlock(code, glossary) {
  const lines = [];
  let buf = '';
  let heredoc = null;
  // A block in "$ command / output" style: only the $ lines are commands.
  const prompted = code.split('\n').some((l) => l.startsWith('$ '));
  for (const raw of code.split('\n')) {
    if (prompted && !raw.startsWith('$ ') && !buf) continue;
    if (heredoc) {
      if (raw.trim() === heredoc) heredoc = null;
      continue;
    }
    const line = raw.replace(/^\$ /, '');
    if (/\\\s*$/.test(line)) { buf += line.replace(/\\\s*$/, ' '); continue; }
    const full = (buf + line).trim();
    buf = '';
    if (!full || full.startsWith('#')) continue;
    const m = full.match(/<<-?\s*'?"?([A-Za-z_]+)'?"?/);
    if (m) heredoc = m[1];
    lines.push({ line: full, parts: explainLine(full.replace(/<<-?\s*'?"?[A-Za-z_]+'?"?/, ''), glossary) });
  }
  return lines;
}

/** Does this look like a command (rather than file contents / output)? */
export function looksLikeCommand(code, glossary) {
  const first = code.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
  if (!first) return false;
  const word = first.replace(/^\$ /, '').split(/\s+/)[0].replace(/=.*/, '');
  return Boolean(glossary.commands?.[word]) || /^[A-Z_]+=/.test(first);
}
