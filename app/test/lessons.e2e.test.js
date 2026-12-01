// End-to-end: solves every lesson inside a real sandbox and asserts that each
// check fails before the step is done and passes after. Needs a container engine:
//   E2E=1 CONTAINER_SOCKET=/run/user/$(id -u)/podman/podman.sock node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { loadCatalog } from '../src/lessons.js';
import { SandboxManager } from '../src/sandbox.js';

const SOLUTIONS = {
  'linux-navigation': [
    'mkdir ~/playground',
    'echo "penguins love linux" > ~/playground/notes.txt',
    'cd ~/playground && cp notes.txt notes.bak && mkdir archive && mv notes.bak archive/',
  ],
  'linux-pipes': [
    'wc -l < ~/logs/app.log > ~/answers/lines.txt',
    'grep ERROR ~/logs/app.log > ~/answers/errors.log',
    "grep ERROR ~/logs/app.log | grep -o 'user=[a-z]*' | sort | uniq -c | sort -rn > ~/answers/top-users.txt",
  ],
  'linux-permissions': [
    'chmod 600 ~/perms/secret.env',
    'chmod u+x ~/perms/hello.sh && ~/perms/hello.sh',
    `printf '#!/bin/bash\\nls -A "$1" | wc -l\\n' > ~/perms/count.sh && chmod +x ~/perms/count.sh`,
  ],
  'git-first-repo': [
    'git config --global user.name "Test Penguin" && git config --global user.email test@example.com',
    'mkdir ~/my-project && cd ~/my-project && git init',
    'cd ~/my-project && echo "# Hi" > README.md && git add README.md && git commit -m "Add README"',
    'cd ~/my-project && echo more >> README.md && git commit -am "More"',
  ],
  'git-config': [
    'git config --global alias.lg "log --oneline --graph --all --decorate"',
    'git config --global pull.rebase true && git config --global rebase.autoStash true',
    'git config --global user.email me@home.example && cd ~/work-project && git config user.email me@company.example',
    'git config --global core.editor nano',
  ],
  'git-rebase': [
    'cd ~/shop && git switch feature/cart && git rebase main',
    `cd ~/shop && GIT_SEQUENCE_EDITOR="sed -i '2s/^pick/fixup/'" git rebase -i main`,
    'cd ~/shop && git switch main && git merge --ff-only feature/cart',
  ],
  'git-branching': [
    'cd ~/website && git switch -c feature/footer',
    'cd ~/website && echo "<footer/>" > footer.html && git add footer.html && git commit -m "Add footer"',
    'cd ~/website && git switch main && git merge feature/footer',
    'cd ~/website && git branch -d feature/footer',
  ],
  'git-undo': [
    'cd ~/recipes && git restore pancakes.md',
    'cd ~/recipes && git restore --staged draft.md',
    'cd ~/recipes && git revert --no-edit $(git log --format=%h --grep="terrible recipe" | tail -1)',
  ],
  'git-conflicts': [
    'cd ~/team && git merge alice || true',
    "cd ~/team && printf 'app_name=penguin\\ngreeting=Hello, friends! Welcome aboard\\nport=8080\\n' > config.txt && git add config.txt && git commit --no-edit",
  ],
  'aws-s3-basics': [
    'aws s3 mb s3://penguin-notes',
    'echo hi > hello.txt && aws s3 cp hello.txt s3://penguin-notes/docs/hello.txt',
    'aws s3api put-bucket-versioning --bucket penguin-notes --versioning-configuration Status=Enabled',
    'aws s3api put-public-access-block --bucket penguin-notes --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true',
  ],
  'aws-iam-least-privilege': [
    'aws iam create-user --user-name deploy-bot',
    `echo '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:GetObject","Resource":"arn:aws:s3:::penguin-notes/*"}]}' > p.json && aws iam create-policy --policy-name ReadPenguinNotes --policy-document file://p.json`,
    `aws iam attach-user-policy --user-name deploy-bot --policy-arn $(aws iam list-policies --scope Local --query "Policies[?PolicyName=='ReadPenguinNotes'].Arn" --output text)`,
  ],
  'aws-security-groups': [
    'aws ec2 create-security-group --group-name web-sg --description web --vpc-id $(aws ec2 describe-vpcs --filters Name=is-default,Values=true --query "Vpcs[0].VpcId" --output text)',
    'aws ec2 authorize-security-group-ingress --group-id $(aws ec2 describe-security-groups --filters Name=group-name,Values=web-sg --query "SecurityGroups[0].GroupId" --output text) --protocol tcp --port 443 --cidr 0.0.0.0/0',
    'aws ec2 revoke-security-group-ingress --group-id $(aws ec2 describe-security-groups --filters Name=group-name,Values=legacy-sg --query "SecurityGroups[0].GroupId" --output text) --protocol tcp --port 22 --cidr 0.0.0.0/0',
  ],
};

const silent = { info() {}, warn() {}, error: console.error };

test('every lesson is solvable and every check is meaningful', { skip: !process.env.E2E, timeout: 600_000 }, async (t) => {
  const catalog = await loadCatalog(config.contentDir);
  const sandboxes = new SandboxManager(config.sandbox, silent);
  await sandboxes.init();
  try {
    for (const [id, lesson] of catalog.lessons) {
      await t.test(id, async () => {
        const steps = SOLUTIONS[id];
        assert.ok(steps, `add solutions for ${id} to this test`);
        assert.equal(steps.length, lesson.steps.length, `solution count for ${id}`);
        await sandboxes.destroy('e2e');
        const rec = await sandboxes.ensure('e2e', lesson.environment);
        if (lesson.setup) {
          const r = await sandboxes.run(rec, lesson.setup, { timeoutMs: 30_000 });
          assert.equal(r.exitCode, 0, `setup failed: ${r.stderr}`);
        }
        for (const [i, step] of lesson.steps.entries()) {
          const opts = { timeoutMs: lesson.environment === 'aws' ? 25_000 : 5_000 };
          const before = await sandboxes.run(rec, step.check.script, opts);
          assert.notEqual(before.exitCode, 0, `step ${i + 1} "${step.title}" passes before doing anything`);
          assert.ok(before.stdout.trim() || step.check.failure, `step ${i + 1} gives no failure guidance`);
          const solve = await sandboxes.run(rec, steps[i], { timeoutMs: 20_000 });
          const after = await sandboxes.run(rec, step.check.script, opts);
          assert.notEqual(after.exitCode, 124, `step ${i + 1} check timed out`);
          assert.equal(after.exitCode, 0, `step ${i + 1} "${step.title}" fails after solving:\n${after.stdout}${after.stderr}\nsolution output: ${solve.stdout}${solve.stderr}`);
        }
      });
    }
  } finally {
    await sandboxes.close();
  }
});
