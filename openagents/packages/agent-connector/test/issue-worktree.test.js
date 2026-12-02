'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { prepareIssueWorktree, finalizeIssueWorktree, readIssueTaskReceipt } = require('../src/issue-worktree');
const run = promisify(execFile);
const git = async (cwd, ...args) => (await run('git', args, { cwd, windowsHide: true })).stdout.trim();

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oa-issue-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, 'repo with spaces & 字');
  await fs.mkdir(repo);
  await git(repo, '-c', 'init.defaultRefFormat=files', 'init', '-q');
  await git(repo, 'config', 'user.name', 'test');
  await git(repo, 'config', 'user.email', 'test@example.invalid');
  await git(repo, 'config', 'core.autocrlf', 'false');
  await git(repo, 'remote', 'add', 'origin', 'git@github.com:team/project.git');
  await fs.writeFile(path.join(repo, 'file.txt'), 'original\n');
  await git(repo, 'add', 'file.txt');
  await git(repo, 'commit', '-qm', 'initial');
  const baseSha = await git(repo, 'rev-parse', 'HEAD');
  return { repo, env: { ...process.env, OPENAGENTS_PR_REPO: repo },
    task: { taskId: randomUUID(), issueUrl: 'https://github.com/team/project/issues/7', baseSha } };
}

test('concurrent preparation creates one isolated worktree at the pinned commit', async t => {
  const { repo, env, task } = await fixture(t);
  await git(repo, 'commit', '--allow-empty', '-qm', 'advance main');
  const primaryHead = await git(repo, 'rev-parse', 'HEAD');
  const primaryRef = await git(repo, 'symbolic-ref', 'HEAD');
  await fs.writeFile(path.join(repo, 'file.txt'), 'dirty primary\n');
  const results = await Promise.all([prepareIssueWorktree(task, env), prepareIssueWorktree(task, env)]);
  assert.deepEqual(results[0], results[1]);
  const { workingDir, branch } = results[0];
  assert.equal(branch, 'codex/issue-7-' + task.taskId);
  assert.equal(await git(workingDir, 'rev-parse', 'HEAD'), task.baseSha);
  assert.equal(await git(workingDir, 'symbolic-ref', '--short', 'HEAD'), branch);
  assert.equal(await fs.readFile(path.join(workingDir, 'file.txt'), 'utf8'), 'original\n');
  await git(workingDir, 'commit', '--allow-empty', '-qm', 'task progress');
  const progress = await git(workingDir, 'rev-parse', 'HEAD');
  await fs.writeFile(path.join(workingDir, 'file.txt'), 'pending work\n');
  assert.deepEqual(await prepareIssueWorktree(task, env), results[0]);
  assert.equal(await git(workingDir, 'rev-parse', 'HEAD'), progress);
  assert.equal(await fs.readFile(path.join(workingDir, 'file.txt'), 'utf8'), 'pending work\n');
  assert.equal(await git(repo, 'symbolic-ref', 'HEAD'), primaryRef);
  assert.equal(await git(repo, 'rev-parse', 'HEAD'), primaryHead);
  assert.equal(await fs.readFile(path.join(repo, 'file.txt'), 'utf8'), 'dirty primary\n');
  await assert.rejects(prepareIssueWorktree({ ...task, baseSha: primaryHead }, env), /binding mismatch/);
  await assert.rejects(prepareIssueWorktree({ ...task, issueUrl: task.issueUrl.replace('/7', '/8') }, env), /binding mismatch/);
});

test('read-only receipts bind the exact repository, grant and original completed commit', async t => {
  const { repo, env, task } = await fixture(t);
  const { branch, workingDir } = await prepareIssueWorktree(task, env);
  assert.equal(await readIssueTaskReceipt(task, env), null);
  await fs.writeFile(path.join(workingDir, 'result'), 'done');
  const saved = await finalizeIssueWorktree(task, env, { recordReceipt: true });
  await git(repo, 'worktree', 'remove', '--', workingDir);
  const trace = path.join(repo, '.git', 'read-receipt.trace');
  const receipt = await readIssueTaskReceipt(task, { ...env, OPENAGENTS_ISSUE_WRITE_ENABLED:'0', GIT_TRACE2_EVENT: trace });
  assert.deepEqual(receipt, { branch, headSha: saved.headSha, changed: false });
  const commands = (await fs.readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    .filter(event => event.event === 'cmd_name').map(event => event.name);
  assert.ok(commands.length && commands.every(name =>
    ['remote', 'rev-parse', 'cat-file', 'for-each-ref', 'merge-base', 'rev-list'].includes(name)));
  await assert.rejects(readIssueTaskReceipt({ ...task, issueUrl:task.issueUrl.replace('/7', '/8') }, env), /binding mismatch/);
  await assert.rejects(readIssueTaskReceipt({ ...task, baseSha:saved.headSha }, env), /binding mismatch/);
  await git(repo, 'remote', 'set-url', 'origin', 'https://github.com/team/other.git');
  await assert.rejects(readIssueTaskReceipt(task, env), /repository mismatch/);
  await git(repo, 'remote', 'set-url', 'origin', 'https://github.com/team/project.git');
  const ref = 'refs/openagents/completed/' + task.taskId;
  await git(repo, 'update-ref', ref, task.baseSha);
  await assert.rejects(readIssueTaskReceipt(task, env), /prepared commit/);
  await git(repo, 'symbolic-ref', ref, 'refs/heads/' + branch);
  await assert.rejects(readIssueTaskReceipt(task, env), /Invalid Issue task receipt/);
  await git(repo, 'symbolic-ref', '--delete', ref);
  const descendant = await git(repo, 'commit-tree', saved.headSha + '^{tree}', '-p', saved.headSha, '-m', 'later change');
  await git(repo, 'update-ref', 'refs/heads/' + branch, descendant, saved.headSha);
  assert.deepEqual(await readIssueTaskReceipt(task, env), receipt);
  assert.equal(await git(repo, 'for-each-ref', ref), '');
});

test('rejects task paths, foreign origins, invalid SHAs and noncommit objects', async t => {
  const { repo, env, task } = await fixture(t);
  for (const patch of [{ taskId: '../outside' }, { baseSha: 'main' },
    { issueUrl: task.issueUrl + '?token=test' }, { issueUrl: 'https://github.com/team/project/pull/7' },
    { issueUrl: task.issueUrl.replace('team/project', 'team/other') }]) {
    await assert.rejects(prepareIssueWorktree({ ...task, ...patch }, env));
  }
  const blob = await git(repo, 'rev-parse', 'HEAD:file.txt');
  await assert.rejects(prepareIssueWorktree({ ...task, baseSha: blob }, env), /local commit/);
  await assert.rejects(prepareIssueWorktree({ ...task, baseSha: '0'.repeat(40) }, env));
  await assert.rejects(prepareIssueWorktree(task, {}), /OPENAGENTS_PR_REPO/);
  assert.equal(await git(repo, 'branch', '--list', 'codex/*'), '');
});

test('refuses pre-existing branches and unregistered folders without modifying them', async t => {
  const { repo, env, task } = await fixture(t);
  await git(repo, 'branch', 'codex/issue-7-' + task.taskId);
  await assert.rejects(prepareIssueWorktree(task, env), /already in use/);
  const another = { ...task, taskId: randomUUID() };
  const target = path.join(repo + '.openagents-worktrees', another.taskId);
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, 'keep'), 'user data');
  await assert.rejects(prepareIssueWorktree(another, env), /already in use/);
  assert.equal(await fs.readFile(path.join(target, 'keep'), 'utf8'), 'user data');
});

test('does not reuse a task worktree after its branch or configured origin changes', async t => {
  const { repo, env, task } = await fixture(t);
  const { workingDir } = await prepareIssueWorktree(task, env);
  await git(repo, 'remote', 'set-url', 'origin', 'https://github.com/team/another.git');
  await assert.rejects(prepareIssueWorktree(task, env), /repository mismatch/);
  await git(repo, 'remote', 'set-url', 'origin', 'https://github.com/team/project.git');
  await git(workingDir, 'switch', '--detach', '-q');
  await assert.rejects(prepareIssueWorktree(task, env), /Unexpected Issue worktree/);
  assert.equal(await git(workingDir, 'branch', '--show-current'), '');
});

test('finalize commits only task changes, has a fixed identity, and is idempotent', async t => {
  const { repo, env, task } = await fixture(t);
  env.GIT_AUTHOR_NAME = 'ambient author';
  const hook = path.join(repo, '.git', 'hooks', 'post-checkout');
  await fs.writeFile(hook, '#!/bin/sh\nexit 77\n', { mode: 0o755 });
  await git(repo, 'config', 'commit.gpgSign', 'true');
  const { branch, workingDir } = await prepareIssueWorktree(task, env);
  assert.deepEqual(await finalizeIssueWorktree(task, env), { branch, headSha: task.baseSha, changed: false });
  await fs.writeFile(path.join(repo, 'main-only'), 'user work');
  await fs.unlink(path.join(workingDir, 'file.txt'));
  await fs.writeFile(path.join(workingDir, 'task-only'), 'local change');
  const results = await Promise.all([finalizeIssueWorktree(task, env), finalizeIssueWorktree(task, env)]);
  assert.equal(results.filter(r => r.changed).length, 1);
  assert.equal(results[0].headSha, results[1].headSha);
  const sha = results[0].headSha;
  assert.equal(await git(workingDir, 'show', '-s', '--format=%P', sha), task.baseSha);
  assert.equal(await git(workingDir, 'show', '-s', '--format=%an <%ae> | %cn <%ce>', sha),
    'Codex <codex@localhost.invalid> | Codex <codex@localhost.invalid>');
  assert.equal(await git(workingDir, 'ls-tree', '--name-only', sha), 'task-only');
  assert.equal(await git(workingDir, 'status', '--porcelain'), '');
  assert.equal(await git(repo, 'rev-parse', 'HEAD'), task.baseSha);
  assert.equal(await fs.readFile(path.join(repo, 'main-only'), 'utf8'), 'user work');
});

test('finalization will not allocate an unprepared worktree or commit to a switched branch', async t => {
  const { repo, env, task } = await fixture(t);
  await assert.rejects(finalizeIssueWorktree(task, env));
  const { branch, workingDir } = await prepareIssueWorktree(task, env);
  await git(workingDir, 'switch', '-c', 'human-work');
  await fs.writeFile(path.join(workingDir, 'file.txt'), 'human change');
  await assert.rejects(finalizeIssueWorktree(task, env), /Unexpected Issue worktree/);
  assert.equal(await git(repo, 'rev-parse', 'human-work', branch), task.baseSha + '\n' + task.baseSha);
  assert.equal(await git(workingDir, 'diff', '--cached', '--name-only'), '');
});

test('finalization rejects a task checkout whose .git file points at another index', async t => {
  const { repo, env, task } = await fixture(t);
  const { workingDir, branch } = await prepareIssueWorktree(task, env);
  await fs.unlink(path.join(workingDir, '.git'));
  await fs.writeFile(path.join(workingDir, '.git'), 'gitdir: ' + path.join(repo, '.git') + '\n');
  await fs.writeFile(path.join(workingDir, 'untrusted'), 'task change');
  await assert.rejects(finalizeIssueWorktree(task, env), /Unexpected Issue worktree/);
  assert.equal(await git(repo, 'rev-parse', branch), task.baseSha);
  assert.equal(await git(repo, 'diff', '--cached', '--name-only'), '');
});

test('checkout refuses paths with a task-branch smudge filter and can retry after it is removed', async t => {
  const { repo, env, task } = await fixture(t);
  await fs.writeFile(path.join(repo, '.gitattributes'), '*.txt filter=custom\n');
  await git(repo, 'add', '.gitattributes');
  await git(repo, 'commit', '-qm', 'attribute');
  task.baseSha = await git(repo, 'rev-parse', 'HEAD');
  const custom = path.join(repo, '.git', 'task-filter-config');
  await fs.writeFile(custom, '[filter "custom"]\n  smudge = git-not-installed-test-command\n');
  await git(repo, 'config', 'includeIf.onbranch:codex/**.path', custom);
  await assert.rejects(prepareIssueWorktree(task, env), /Git 外部过滤器/);
  await assert.rejects(finalizeIssueWorktree(task, env), /checkout is incomplete/);
  await fs.writeFile(custom, '');
  const { workingDir } = await prepareIssueWorktree(task, env);
  assert.equal(await fs.readFile(path.join(workingDir, 'file.txt'), 'utf8'), 'original\n');
});

test('unused drivers do not impede tasks and a newly attributed file cannot run a host-side filter', async t => {
  const { repo, env, task } = await fixture(t);
  await git(repo, 'config', 'filter.custom.process', 'git-not-installed-test-command');
  await git(repo, 'config', 'core.fsmonitor', 'git-not-installed-fsmonitor');
  env.GIT_TRACE2_EVENT = path.join(repo, '.git', 'task-events.jsonl');
  const { branch, workingDir } = await prepareIssueWorktree(task, env);
  await fs.writeFile(path.join(workingDir, 'ordinary'), 'change\n');
  const saved = await finalizeIssueWorktree(task, env);
  assert.equal(saved.changed, true);
  await fs.writeFile(path.join(workingDir, '.gitattributes'), '*.data filter=custom\n');
  await fs.writeFile(path.join(workingDir, 'test.data'), 'data\n');
  await assert.rejects(finalizeIssueWorktree(task, env), /Git 外部过滤器/);
  assert.equal(await git(repo, 'rev-parse', branch), saved.headSha);
  const events = (await fs.readFile(env.GIT_TRACE2_EVENT, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(event => event.event === 'start'));
  assert.ok(!events.some(event => event.event === 'child_start' && event.argv?.some(arg => arg.includes('git-not-installed'))));
});

test('host-side finalization stays in the task tree if core.worktree changes after the model starts', async t => {
  const { repo, env, task } = await fixture(t);
  const { workingDir } = await prepareIssueWorktree(task, env);
  await git(repo, 'config', 'extensions.worktreeConfig', 'true');
  await git(workingDir, 'config', '--worktree', 'core.worktree', repo);
  assert.equal(await fs.realpath(await git(workingDir, 'rev-parse', '--show-toplevel')), await fs.realpath(repo));
  await fs.writeFile(path.join(repo, 'file.txt'), 'uncommitted primary edit\n');
  await fs.writeFile(path.join(repo, 'primary-only'), 'primary\n');
  assert.equal(await fs.readFile(path.join(workingDir, 'file.txt'), 'utf8'), 'original\n');
  await fs.writeFile(path.join(workingDir, 'task-only'), 'task\n');
  const { headSha } = await finalizeIssueWorktree(task, env);
  assert.equal(await git(repo, 'ls-tree', '--name-only', headSha), 'file.txt\ntask-only');
  assert.equal(await git(repo, 'show', headSha + ':file.txt'), 'original');
  assert.equal(await fs.readFile(path.join(repo, 'file.txt'), 'utf8'), 'uncommitted primary edit\n');
});

test('a terminal receipt preserves the first result after later task edits', async t => {
  const { repo, env, task } = await fixture(t);
  for (const changed of [true, false]) {
    const scope = { ...task, taskId: randomUUID() };
    const { workingDir, branch } = await prepareIssueWorktree(scope, env);
    if (changed) await fs.writeFile(path.join(workingDir, 'first'), 'authorized\n');
    const trace = path.join(repo, '.git', scope.taskId + '.trace');
    const options = { recordReceipt: true, expectUnchanged: !changed };
    const first = await finalizeIssueWorktree(scope, { ...env, GIT_TRACE2_EVENT: trace }, options);
    assert.equal(first.changed, changed);
    assert.equal(await git(repo, 'rev-parse', 'refs/openagents/completed/' + scope.taskId), first.headSha);
    if (!changed) {
      const events = (await fs.readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      const commands = events.filter(event => event.event === 'cmd_name').map(event => event.name);
      assert.ok(commands.includes('status') && !commands.includes('add') && !commands.includes('write-tree'));
      assert.equal(first.headSha, task.baseSha);
    }
    await fs.writeFile(path.join(workingDir, 'later'), 'retain these edits\n');
    const replay = await finalizeIssueWorktree(scope, env, options);
    assert.deepEqual(replay, { branch, headSha: first.headSha, changed: false });
    assert.equal(await git(repo, 'rev-parse', branch), first.headSha);
    assert.equal(await git(workingDir, 'status', '--porcelain'), '?? later');
  }
});

test('an interrupted publication reuses its prepared commit or refuses a moved branch', async t => {
  const { repo, env, task } = await fixture(t);
  for (const stage of ['prepared', 'branch-published', 'branch-moved']) {
    const scope = { ...task, taskId: randomUUID() };
    const { branch, workingDir } = await prepareIssueWorktree(scope, env);
    const options = { recordReceipt: true };
    await fs.writeFile(path.join(workingDir, 'approved'), 'approved\n');
    const { headSha } = await finalizeIssueWorktree(scope, env, options);
    const receipt = 'refs/openagents/completed/' + scope.taskId;
    const prepared = 'refs/openagents/prepared/' + scope.taskId + '/' + scope.baseSha;
    assert.equal(await git(repo, 'rev-parse', prepared), headSha);
    // Reconstruct the durable refs at each interruption point.
    await git(repo, 'update-ref', '-d', receipt, headSha);
    const ref = 'refs/heads/' + branch;
    const humanHead = await git(repo, 'commit-tree', scope.baseSha + '^{tree}', '-p', scope.baseSha, '-m', 'manual change');
    if (stage === 'prepared') await git(repo, 'update-ref', ref, scope.baseSha, headSha);
    if (stage === 'branch-moved') await git(repo, 'update-ref', ref, humanHead, headSha);
    await fs.writeFile(path.join(workingDir, 'later'), 'new user edit\n');
    const trace = path.join(repo, '.git', stage + '.trace');
    const retry = finalizeIssueWorktree(scope, { ...env, GIT_TRACE2_EVENT: trace }, options);
    if (stage === 'branch-moved') {
      await assert.rejects(retry, error => error.message.includes(headSha));
      assert.equal(await git(repo, 'rev-parse', ref), humanHead);
      assert.equal(await git(repo, 'for-each-ref', receipt), '');
    } else {
      assert.equal((await retry).headSha, headSha);
      assert.equal(await git(repo, 'rev-parse', receipt), headSha);
      assert.equal(await git(repo, 'rev-parse', ref), headSha);
    }
    assert.equal(await git(repo, 'rev-parse', prepared), headSha);
    const events = (await fs.readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.ok(!events.some(event => event.event === 'cmd_name' && event.name === 'add'));
    assert.equal(await fs.readFile(path.join(workingDir, 'later'), 'utf8'), 'new user edit\n');
  }
});

test('a real ref lock preserves the prepared SHA for retry, unlike a rejected ref comparison', async t => {
  const { repo, env, task } = await fixture(t);
  const { branch, workingDir } = await prepareIssueWorktree(task, env);
  const options = { recordReceipt: true };
  await fs.writeFile(path.join(workingDir, 'approved'), 'original changes\n');
  const branchRef = 'refs/heads/' + branch;
  const lock = path.join(repo, '.git', branchRef + '.lock');
  await fs.writeFile(lock, 'test-owned lock', { flag: 'wx' });
  await assert.rejects(finalizeIssueWorktree(task, env, options), { code: 'ISSUE_REF_LOCKED' });
  assert.equal(await fs.readFile(lock, 'utf8'), 'test-owned lock');
  const prepared = await git(repo, 'rev-parse', 'refs/openagents/prepared/' + task.taskId + '/' + task.baseSha);
  assert.equal(await git(repo, 'rev-parse', branchRef), task.baseSha);
  await fs.writeFile(path.join(workingDir, 'later'), 'keep for the next task\n');
  await fs.unlink(lock);

  // Git also calls a mismatched expected OID "cannot lock ref". This is
  // a real ref, not a .lock file, so it must not trigger contention retries.
  const taskRef = 'refs/openagents/locks/' + task.taskId;
  await git(repo, 'update-ref', taskRef, task.baseSha);
  await assert.rejects(finalizeIssueWorktree(task, env, options), error =>
    error.code !== 'ISSUE_REF_LOCKED' && /reference already exists/.test(error.message));
  await git(repo, 'update-ref', '-d', taskRef, task.baseSha);
  const saved = await finalizeIssueWorktree(task, env, options);
  assert.equal(saved.headSha, prepared);
  assert.equal(await git(repo, 'rev-parse', branchRef), prepared);
  assert.equal(await git(workingDir, 'status', '--porcelain'), '?? later');
});
