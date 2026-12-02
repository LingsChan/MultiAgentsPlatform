'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const CodexAdapter = require('../src/adapters/codex');
const { prepareRepositoryReview } = require('../src/pr-review');
const { prepareIssueWorktree } = require('../src/issue-worktree');
const run = promisify(execFile);
const git = async (cwd, ...args) => (await run('git', args, { cwd, windowsHide: true })).stdout.trim();

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'oa-task-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  await git(repo, 'init', '-q');
  await git(repo, 'remote', 'add', 'origin', 'https://github.com/team/project.git');
  await git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-qm', 'baseline');
  const url = 'https://github.com/team/project/issues/19';
  const env = { ...process.env, OPENAGENTS_PR_REPO: repo, OPENAGENTS_ISSUE_WRITE_ENABLED: '1',
    GIT_DIR: path.join(root, 'other.git'), GIT_INDEX_FILE: path.join(root, 'other.index') };
  const review = await prepareRepositoryReview({ content: url, senderType: 'human' }, env, run, {
    getIssue: async () => ({ html_url: url, number: 19, state: 'open', updated_at: '2026-12-01',
      title: 'Add a local example', body: 'Document the example.' }),
  });
  assert.equal(review.snapshot.base_sha, await git(repo, 'rev-parse', 'HEAD'));
  const task = { id: randomUUID(), network: 'workspace', trigger_id: randomUUID(), request_id: randomUUID(),
    channel: 'thread', agent_name: 'writer', issue_url: url, version: review.snapshot.version,
    base_sha: review.snapshot.base_sha, reviewed_plan: 'Create an example.', review_opinions: ['Verify it.'] };
  const msg = { senderType: 'human', messageId: task.trigger_id, sessionId: task.channel,
    metadata: { repository_task_id: task.id }, content: 'text from thread, excluded from task prompt' };
  let claimed = false;
  const outcomes = [];
  const adapter = Object.assign(Object.create(CodexAdapter.prototype), {
    workspaceId: task.network, agentName: task.agent_name, token: 'paired-device', _sessionId: 'active',
    _channelThreads: { thread: 'ordinary-chat-session' }, workingDir: repo, _useCliMode: true, _codexBin: 'codex',
    agentEnv: env, _responseOutboxDirectory: path.join(root, 'receipts'), _log() {}, _stoppedBeforeStart: () => false,
    _spawnCodex: () => assert.fail('unexpected Codex invocation'),
    client: {
      async claimRepositoryTask(id, token, binding) {
        assert.equal(id, task.id);
        assert.equal(token, 'paired-device');
        const { claim_nonce, ...context } = binding;
        assert.match(claim_nonce, /^[a-f0-9-]{36}$/);
        assert.deepEqual(context, { network: 'workspace', channel: 'thread', agent_name: 'writer',
          session_id: 'active', trigger_id: task.trigger_id });
        if (claimed) throw Object.assign(new Error('claimed'), { status: 409 });
        claimed = true;
        return task;
      },
      async finishRepositoryTask(id, token, binding, result) { outcomes.push(result); },
    },
  });
  return { repo, root, task, msg, adapter, outcomes };
}

test('a granted Issue runs once in a fresh worktree and reports the local commit', async t => {
  const { repo, task, msg, adapter, outcomes } = await fixture(t);
  adapter.agentEnv.CODEX_PERMISSION_PROFILE = ':danger-full-access';
  adapter.agentEnv.GIT_TRACE2_EVENT = path.join(repo, '.git', 'task-read-trace');
  await fs.writeFile(path.join(repo, 'private-draft'), 'leave this alone');
  let runs = 0;
  adapter._spawnCodex = async (cmd, env, channel, prompt, cwd) => {
    runs++;
    assert.equal(channel, task.channel);
    assert.equal(cmd[cmd.indexOf('-C') + 1], cwd);
    assert.notEqual(cwd, repo);
    assert.ok(cmd.includes('--ephemeral') && !cmd.includes('resume'));
    assert.ok(cmd.includes('--ignore-user-config') && cmd.includes('--ignore-rules'));
    assert.ok(cmd.includes('project_doc_max_bytes=0'));
    assert.deepEqual(cmd.filter((arg, i) => cmd[i - 1] === '--disable'),
      ['apps', 'plugins', 'hooks', 'skill_mcp_dependency_install']);
    assert.ok(cmd.includes(`projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`));
    assert.equal(cmd[cmd.indexOf('--sandbox') + 1], 'workspace-write');
    assert.equal(cmd.includes('windows.sandbox="elevated"'), process.platform === 'win32');
    assert.equal(env.CODEX_PERMISSION_PROFILE, undefined);
    assert.equal(env.GIT_DIR, undefined);
    assert.equal(env.GIT_INDEX_FILE, undefined);
    assert.ok(cmd.includes('sandbox_workspace_write.network_access=false') && cmd.includes('mcp_servers={}'));
    assert.ok(!prompt.includes(msg.content) && !prompt.includes(adapter.token));
    assert.ok(prompt.includes('Create an example.') && prompt.includes('Verify it.'));
    assert.ok(!prompt.includes('Document the example.'));
    assert.equal(await git(cwd, 'rev-parse', 'HEAD'), task.base_sha);
    await fs.writeFile(path.join(cwd, 'example.txt'), 'local example\n');
    assert.ok(cmd.includes('--output-schema'));
    return { responseText: JSON.stringify({ status: 'implemented', summary: 'Created example.txt.' }), exitCode: 0 };
  };
  await adapter._handleMessage(msg);
  await adapter._handleMessage(msg);
  assert.equal(runs, 1);
  assert.equal(outcomes.length, 1);
  const [result] = outcomes;
  assert.equal(result.status, 'completed', result.summary);
  assert.equal(result.branch, 'codex/issue-19-' + task.id);
  assert.equal(await git(repo, 'rev-parse', result.branch), result.commit_sha);
  assert.equal(await git(repo, 'show', result.commit_sha + ':example.txt'), 'local example');
  assert.equal(await git(repo, 'rev-parse', 'HEAD'), task.base_sha);
  assert.equal(await git(repo, 'status', '--porcelain'), '?? private-draft');
  assert.equal(adapter._channelThreads.thread, 'ordinary-chat-session');
  const events = (await fs.readFile(adapter.agentEnv.GIT_TRACE2_EVENT, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(event => event.event === 'start' && event.argv?.includes('--absolute-git-dir')));
});

test('a corrupted snapshot fails before the worktree or model starts', async t => {
  const { repo, task, msg, adapter, outcomes } = await fixture(t);
  await fs.writeFile(path.join(repo, '.git', 'openagents', 'issues', '19', task.version + '.json'), '{}');
  await adapter._handleMessage(msg);
  assert.equal(outcomes[0].status, 'failed');
  assert.match(outcomes[0].summary, /digest mismatch/);
  assert.equal(await git(repo, 'branch', '--list', 'codex/*'), '');
});

test('switching to a WSL-bridged Codex after a review fails before creating a worktree', async t => {
  const { repo, msg, adapter, outcomes } = await fixture(t);
  adapter._codexBin = 'wsl:/usr/local/bin/codex';
  await adapter._handleMessage(msg);
  assert.equal(outcomes[0].status, 'failed');
  assert.match(outcomes[0].summary, /同一 WSL 发行版/);
  assert.equal(await git(repo, 'branch', '--list', 'codex/*'), '');
});

test('a redirected Git worktree fails before the Codex CLI starts', async t => {
  const { repo, task, msg, adapter, outcomes } = await fixture(t);
  const { workingDir } = await prepareIssueWorktree({
    taskId: task.id, issueUrl: task.issue_url, baseSha: task.base_sha,
  }, adapter.agentEnv);
  await git(repo, 'config', 'extensions.worktreeConfig', 'true');
  await git(workingDir, 'config', '--worktree', 'core.worktree', repo);
  assert.equal(await fs.realpath(await git(workingDir, 'rev-parse', '--show-toplevel')), await fs.realpath(repo));
  await adapter._handleMessage(msg);
  assert.equal(outcomes[0].status, 'failed');
  assert.match(outcomes[0].summary, /core\.worktree/);
});

test('a model-reported blocker retains its reason and cannot report success', async t => {
  const { task, msg, adapter, outcomes, repo } = await fixture(t);
  adapter._spawnCodex = async () => ({ exitCode: 0,
    responseText: JSON.stringify({ status: 'blocked', summary: 'Unavailable local dependency.' }) });
  await adapter._handleMessage(msg);
  assert.equal(outcomes[0].status, 'failed');
  assert.match(outcomes[0].summary, /Unavailable local dependency/);
  assert.equal(await git(repo, 'rev-parse', outcomes[0].branch), task.base_sha);
});

test('a valid grant is recovered once despite a day of clock skew and a later client clock jump', async t => {
  const { task, msg, adapter, outcomes } = await fixture(t);
  const serverNow = Date.now();
  msg.createdAt = new Date(serverNow).toISOString();
  let elapsed = 0;
  t.mock.method(Date, 'now', () => serverNow + (elapsed < 30000 ? 1 : 2) * 86400000);
  t.mock.method(performance, 'now', () => elapsed);
  adapter._sleep = async ms => { elapsed += ms; };
  const nonces = [];
  adapter.client.claimRepositoryTask = async (id, token, binding) => {
    nonces.push(binding.claim_nonce);
    if (binding.claim_nonce !== nonces[0]) throw Object.assign(new Error('already claimed'), { status: 409 });
    if (elapsed < 60000) throw Object.assign(new Error('response lost'), { code: 'ECONNRESET' });
    return task;
  };
  adapter._spawnCodex = async () => ({ exitCode: 0,
    responseText: JSON.stringify({ status: 'no_changes_needed', summary: 'Verified at base.' }) });
  await adapter._handleMessage(msg);
  await adapter._handleMessage(msg);
  assert.ok(nonces.length > 3);
  assert.deepEqual(new Set(nonces.slice(0, -1)), new Set([nonces[0]]));
  assert.notEqual(nonces[0], nonces.at(-1));
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].status, 'completed');
});

test('claim backoff ends after a monotonic 17 minute budget even when the wall clock runs backwards', async t => {
  const started = Date.now();
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Date, 'now', () => started - now);
  const attempts = [];
  const adapter = Object.assign(Object.create(CodexAdapter.prototype), {
    _running: true, _sessionId: 'session', _stoppedBeforeStart: () => false, _log() {},
    _sleep: async ms => { now += ms; },
    client: { async claimRepositoryTask() { attempts.push(now); throw Object.assign(new Error(), { status: 503 }); } },
  });
  const task = await adapter._claimRepositoryTask('task', { channel: 'thread', session_id: 'session' });
  assert.equal(task, undefined);
  assert.deepEqual(attempts.slice(1, 7).map((at, i) => at - attempts[i]), [500, 1000, 2000, 4000, 8000, 10000]);
  assert.ok(attempts.at(-1) > 16 * 60000);
  assert.equal(now, 17 * 60000);
});

for (const interruption of ['channel stop', 'disconnect', 'session rotation']) {
  test('a claim waiting for retry lets other channels work and respects ' + interruption, async () => {
    let release, waiting;
    const asleep = new Promise(resolve => { waiting = resolve; });
    let stopped = false;
    const attempts = [];
    const adapter = Object.assign(Object.create(CodexAdapter.prototype), {
      _running: true, _sessionId: 'session', _stoppedBeforeStart: channel => stopped && channel === 'first', _log() {},
      _sleep: () => new Promise(resolve => { release = resolve; waiting(); }),
      client: { async claimRepositoryTask(id) {
        attempts.push(id);
        if (id === 'second') return { id };
        throw Object.assign(new Error(), { status: 503 });
      } },
    });
    const claim = channel => adapter._claimRepositoryTask(channel, { channel, session_id: 'session' });
    const first = claim('first');
    await asleep;
    assert.deepEqual(await claim('second'), { id: 'second' });
    if (interruption === 'channel stop') stopped = true;
    if (interruption === 'disconnect') adapter._running = false;
    if (interruption === 'session rotation') adapter._sessionId = 'renewed';
    release();
    assert.equal(await first, undefined);
    assert.deepEqual(attempts, ['first', 'second']);
  });
}

test('a disconnect during a successful claim records a failed receipt before any local work', async t => {
  const { task, msg, adapter, outcomes, repo } = await fixture(t);
  adapter.client.claimRepositoryTask = async () => { adapter._running = false; return task; };
  await adapter._handleMessage(msg);
  assert.equal(outcomes[0].status, 'failed');
  assert.equal(outcomes[0].branch, undefined);
  assert.equal(await git(repo, 'branch', '--list', 'codex/*'), '');
});

test('losing the executor session while reading the snapshot skips worktree creation', async t => {
  const { task, msg, adapter, outcomes, repo } = await fixture(t);
  const read = fs.readFile;
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    const value = await read(file, ...args);
    if (path.basename(file) === task.version + '.json') adapter._sessionId = 'rejoined';
    return value;
  });
  await adapter._handleMessage(msg);
  assert.equal(outcomes[0].status, 'failed');
  assert.equal(outcomes[0].summary, '任务已停止');
  assert.equal(await git(repo, 'branch', '--list', 'codex/*'), '');
});

test('a session rotation during worktree preparation leaves the task branch at its base and never starts Codex', async t => {
  const { task, msg, adapter, outcomes, repo } = await fixture(t);
  const mkdir = fs.mkdir;
  t.mock.method(fs, 'mkdir', async (dir, ...args) => {
    const value = await mkdir(dir, ...args);
    if (dir === repo + '.openagents-worktrees') adapter._sessionId = 'rejoined';
    return value;
  });
  await adapter._handleMessage(msg);
  assert.equal(outcomes[0].summary, '任务已停止');
  assert.equal(outcomes[0].status, 'failed');
  assert.equal(await git(repo, 'rev-parse', outcomes[0].branch), task.base_sha);
});

test('a disconnect immediately before spawn prevents the model process from starting', async t => {
  const { task, msg, adapter, outcomes, repo } = await fixture(t);
  delete adapter._spawnCodex;
  adapter._resolveExec = () => ({ file: path.join(repo, 'must-never-spawn'), shell: false });
  adapter._spawnArgv = () => { adapter._running = false; return { argv: [] }; };
  await adapter._handleMessage(msg);
  assert.equal(outcomes[0].summary, '任务已停止');
  assert.equal(await git(repo, 'rev-parse', outcomes[0].branch), task.base_sha);
});

test('a result returned after session rotation cannot authorize a local commit', async t => {
  const { task, msg, adapter, outcomes, repo } = await fixture(t);
  adapter._spawnCodex = async (cmd, env, channel, prompt, cwd) => {
    await fs.writeFile(path.join(cwd, 'unfinished.txt'), 'interrupted');
    adapter._sessionId = 'rejoined';
    return { exitCode: 0, responseText: JSON.stringify({ status: 'implemented', summary: 'Done' }) };
  };
  await adapter._handleMessage(msg);
  assert.equal(outcomes[0].status, 'failed');
  assert.equal(outcomes[0].summary, '任务已停止');
  assert.equal(await git(repo, 'rev-parse', outcomes[0].branch), task.base_sha);
});

test('a failed Codex run preserves edits for inspection without reporting a completed commit', async t => {
  const { repo, task, msg, adapter, outcomes } = await fixture(t);
  let tree;
  adapter._spawnCodex = async (cmd, env, channel, prompt, cwd) => {
    tree = cwd;
    await fs.writeFile(path.join(cwd, 'in-progress'), 'partial');
    return { responseText: 'Unfinished', exitCode: 1, turnFailed: true };
  };
  await adapter._handleMessage(msg);
  assert.equal(outcomes[0].status, 'failed');
  assert.equal(await git(repo, 'rev-parse', outcomes[0].branch), task.base_sha);
  assert.equal(await git(tree, 'status', '--porcelain'), '?? in-progress');
});

test('an agent-authored trigger or refused grant cannot create a task worktree', async t => {
  const { repo, msg, adapter, outcomes } = await fixture(t);
  let claims = 0;
  adapter.client.claimRepositoryTask = async () => { claims++; throw Object.assign(new Error('refused'), { status: 403 }); };
  await adapter._handleMessage({ ...msg, senderType: 'agent' });
  assert.equal(claims, 0);
  await adapter._handleMessage(msg);
  assert.equal(claims, 1);
  assert.equal(outcomes.length, 0);
  assert.equal(await git(repo, 'branch', '--list', 'codex/*'), '');
});

test('delivery reconnects with a scoped receipt and a fresh session without rerunning Codex', async t => {
  const { task, msg, adapter, outcomes } = await fixture(t);
  adapter._sessionId = 'original-session-private';
  adapter.client.claimRepositoryTask = async () => task;
  adapter._spawnCodex = async () => ({ exitCode: 0,
    responseText: JSON.stringify({ status: 'no_changes_needed', summary: 'Baseline verified.' }) });
  adapter.client.finishRepositoryTask = async () => { throw Object.assign(new Error('offline'), { code: 'ECONNRESET' }); };
  await adapter._handleMessage(msg);
  const outbox = adapter._replyOutbox();
  const [saved] = outbox.readEntries();
  assert.equal(saved.blocked, false);
  assert.ok(!JSON.stringify(saved).includes('original-session-private'));
  assert.ok(!JSON.stringify(saved).includes(adapter.token));
  saved.nextAttemptAt = 0;
  outbox.save(saved);
  delete adapter._responseOutbox;
  adapter._sessionId = 'new-session';
  adapter.client.finishRepositoryTask = async (id, token, binding, result) => {
    assert.equal(id, task.id);
    assert.equal(binding.session_id, 'new-session');
    assert.match(binding.receipt_proof, /^[a-f0-9]{64}$/);
    outcomes.push(result);
  };
  await adapter._replyOutbox().flush();
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].commit_sha, task.base_sha);
  assert.deepEqual(outbox.readEntries(), []);
});

test('model completion is durably queued before Git finalization, including a restart with no session', async t => {
  const { adapter, task, msg, outcomes, repo } = await fixture(t);
  const original = adapter._replyOutbox();
  original.flush = async () => {}; // Stop after persisting the intent.
  const apiKey = 'local-only-test-secret';
  adapter.agentEnv.OPENAI_API_KEY = apiKey;
  let runs = 0;
  adapter._spawnCodex = async (cmd, env, channel, prompt, cwd) => {
    runs++;
    await fs.writeFile(path.join(cwd, 'implemented.txt'), 'work');
    return { exitCode: 0, responseText: JSON.stringify({ status: 'implemented', summary: 'Created file. ' + apiKey }) };
  };
  await adapter._handleMessage(msg);
  const [intent] = original.readEntries();
  assert.equal(intent.repositoryTask.finalize.repo, await fs.realpath(repo));
  assert.equal(await git(repo, 'rev-parse', intent.repositoryTask.finalize.branch), task.base_sha);
  const stored = JSON.stringify(intent);
  for (const omitted of [apiKey, adapter.token, task.reviewed_plan, task.review_opinions[0]]) assert.ok(!stored.includes(omitted));
  delete adapter._responseOutbox;
  adapter._sessionId = null;
  await adapter._flushResponses();
  assert.deepEqual(original.readEntries(), [intent]);
  assert.equal(outcomes.length, 0);
  adapter._sessionId = 'rejoined';
  await adapter._flushResponses();
  assert.equal(runs, 1);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].status, 'completed', outcomes[0].summary);
  assert.equal(await git(repo, 'show', outcomes[0].commit_sha + ':implemented.txt'), 'work');
  assert.deepEqual(original.readEntries(), []);
});

async function verifyRecoveredCommit(t, change) {
  const { adapter, task, msg, outcomes, repo } = await fixture(t);
  let tree;
  adapter._spawnCodex = async (cmd, env, channel, prompt, cwd) => {
    tree = cwd;
    await fs.writeFile(path.join(cwd, 'first.txt'), 'first');
    return { exitCode: 0, responseText: JSON.stringify({ status: 'implemented', summary: 'Added first.txt.' }) };
  };
  const prior = adapter._replyOutbox();
  const save = prior.save.bind(prior);
  prior.save = entry => {
    if (entry.prepared) throw new Error('Simulated disk loss before receipt rename');
    return save(entry);
  };
  await adapter._handleMessage(msg);
  const [intent] = prior.readEntries();
  assert.ok(!intent.prepared && !intent.blocked && !intent.repositoryTask.result);
  const finalSha = await git(repo, 'rev-parse', intent.repositoryTask.finalize.branch);
  assert.notEqual(finalSha, task.base_sha);
  assert.equal(outcomes.length, 0);
  if (change === 'later edit') await fs.writeFile(path.join(tree, 'later.txt'), 'unrelated edit');
  if (change !== 'later edit') {
    adapter.agentEnv.OPENAGENTS_ISSUE_WRITE_ENABLED = '0';
    delete adapter.agentEnv.OPENAGENTS_PR_REPO;
  }
  if (change === 'published without receipt' || change === 'only prepared') {
    await git(repo, 'update-ref', '-d', 'refs/openagents/completed/' + task.id, finalSha);
  }
  if (['worktree removed', 'published without receipt', 'only prepared'].includes(change)) {
    await git(repo, 'worktree', 'remove', '--', tree);
    await fs.rmdir(path.dirname(tree));
  }
  if (change === 'only prepared') {
    await git(repo, 'update-ref', 'refs/heads/' + intent.repositoryTask.finalize.branch, task.base_sha, finalSha);
  }
  delete adapter._responseOutbox;
  adapter._spawnCodex = () => assert.fail('the model may not restart');
  await adapter._flushResponses();
  assert.equal(outcomes.length, 1);
  if (change === 'only prepared') {
    assert.equal(outcomes[0].status, 'failed');
    assert.equal(await git(repo, 'rev-parse', outcomes[0].branch), task.base_sha);
    return;
  }
  assert.equal(outcomes[0].commit_sha, finalSha, outcomes[0].summary);
  assert.equal(await git(repo, 'rev-parse', outcomes[0].branch), finalSha);
  if (change === 'later edit') assert.equal(await git(tree, 'status', '--porcelain'), '?? later.txt');
  if (['worktree removed', 'published without receipt'].includes(change)) await assert.rejects(fs.stat(path.dirname(tree)), { code: 'ENOENT' });
  if (change === 'published without receipt') assert.equal(await git(repo, 'for-each-ref', 'refs/openagents/completed/' + task.id), '');
}

for (const change of ['later edit', 'writes disabled', 'worktree removed', 'published without receipt', 'only prepared']) {
  test('a restart checks the original task result after ' + change, t => verifyRecoveredCommit(t, change));
}

test('disabling local writes before restarting leaves the task branch at its base', async t => {
  const { adapter, task, msg, outcomes, repo } = await fixture(t);
  adapter._replyOutbox().flush = async () => {};
  adapter._spawnCodex = async (cmd, env, channel, prompt, cwd) => {
    await fs.writeFile(path.join(cwd, 'partial.txt'), 'model edit');
    return { exitCode: 0, responseText: JSON.stringify({ status: 'implemented', summary: 'Edited file.' }) };
  };
  await adapter._handleMessage(msg);
  adapter.agentEnv.OPENAGENTS_ISSUE_WRITE_ENABLED = '0';
  delete adapter._responseOutbox;
  await adapter._flushResponses();
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].status, 'failed');
  assert.match(outcomes[0].summary, /本地写入权限已停用/);
  assert.equal(await git(repo, 'rev-parse', outcomes[0].branch), task.base_sha);
});
