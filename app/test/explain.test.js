import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadCatalog } from '../src/lessons.js';
import { config } from '../src/config.js';
import { tokenize, explainLine, explainBlock, looksLikeCommand } from '../public/explain.js';

const { glossary } = await loadCatalog(config.contentDir);
const kinds = (line) => explainLine(line, glossary).map((p) => `${p.text}:${p.kind}`);

test('tokenizer keeps quotes, substitutions and operators', () => {
  assert.deepEqual(tokenize('echo "a b" > f.txt').map((t) => t.text), ['echo', '"a b"', '>', 'f.txt']);
  assert.deepEqual(tokenize('wc -l < x 2>/dev/null').map((t) => t.text), ['wc', '-l', '<', 'x', '2>', '/dev/null']);
  assert.deepEqual(tokenize('a|b&&c').map((t) => t.text), ['a', '|', 'b', '&&', 'c']);
  assert.deepEqual(tokenize('git revert $(git log --format=%h | tail -1)').map((t) => t.text), ['git', 'revert', '$(git log --format=%h | tail -1)']);
});

test('explains git subcommands, flags and values', () => {
  assert.deepEqual(kinds('git commit -m "Add README"'), ['git:cmd', 'commit:sub', '-m:flag', '"Add README":value']);
  const parts = explainLine('git config --global alias.lg "log --graph"', glossary);
  assert.match(parts[2].desc, /every repository/);
  assert.match(parts[3].desc, /setting name/);
});

test('explains pipelines, combined flags and redirects', () => {
  const parts = explainLine("grep ERROR app.log | sort | uniq -c | sort -rn > top.txt", glossary);
  assert.deepEqual(parts.map((p) => p.kind), ['cmd', 'arg', 'arg', 'op', 'cmd', 'op', 'cmd', 'flag', 'op', 'cmd', 'flag', 'op', 'path']);
  assert.match(parts[10].desc, /Reverse.*numerically/);
  assert.match(parts[12].desc, /write to/);
});

test('explains nested aws subcommands', () => {
  assert.deepEqual(kinds('aws ec2 authorize-security-group-ingress --group-id $SG --port 443 --cidr 0.0.0.0/0'),
    ['aws:cmd', 'ec2:sub', 'authorize-security-group-ingress:sub', '--group-id:flag', '$SG:value', '--port:flag', '443:value', '--cidr:flag', '0.0.0.0/0:value']);
});

test('blocks: continuations, heredocs, comments, and output detection', () => {
  const lines = explainBlock('aws s3api put-bucket-versioning --bucket b \\\n  --versioning-configuration Status=Enabled\n# comment\ncat > f <<EOF\nhello\nEOF', glossary);
  assert.equal(lines.length, 2);
  assert.ok(lines[0].parts.some((p) => p.text === '--versioning-configuration'));
  assert.ok(looksLikeCommand('git status', glossary));
  assert.ok(!looksLikeCommand('<<<<<<< HEAD\ngreeting=Welcome', glossary));
  assert.ok(!looksLikeCommand('penguins love linux', glossary));
});

test('prompt-style blocks only explain the $ lines', () => {
  const lines = explainBlock('$ ls -l ~/perms\n-rw-r--r-- 1 learner learner 20 secret.env', glossary);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].parts[0].text, 'ls');
});

test('branch names with slashes are not called paths', () => {
  const [, , branch] = explainLine('git switch feature/cart', glossary);
  assert.equal(branch.kind, 'arg');
  assert.equal(branch.desc, 'Argument: branch to switch to.');
  assert.equal(explainLine('cat ~/notes.txt', glossary)[1].kind, 'path');
});

test('kubectl object references and literal flags like -9 and +L1', () => {
  const [, , , ref] = explainLine('kubectl rollout undo deployment/shop-api', glossary);
  assert.equal(ref.kind, 'value');
  assert.match(ref.desc, /Deployment "shop-api"/);
  assert.match(explainLine('kubectl get rs/web-1', glossary)[2].desc, /ReplicaSet "web-1"/);
  assert.match(explainLine('kubectl describe ns/orders', glossary)[2].desc, /Namespace "orders"/);
  assert.equal(explainLine('kubectl logs deploy/orders --previous', glossary)[3].kind, 'flag');
  const [, sig] = explainLine('kill -9 1234', glossary);
  assert.equal(sig.kind, 'flag');
  assert.match(sig.desc, /SIGKILL/);
  assert.match(explainLine('lsof +L1', glossary)[1].desc, /deleted but still open/);
  assert.match(explainLine('kubectl set resources deployment/reports --limits=memory=256Mi', glossary)[4].desc, /OOMKilled/);
});
