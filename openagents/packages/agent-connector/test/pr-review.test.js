'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { prepareRepositoryReview } = require('../src/pr-review');
const CodexAdapter = require('../src/adapters/codex');
const { GitHubClient } = require('../src/github-client');

const env = { OPENAGENTS_PR_REPO: '/repo' };
const link = 'https://github.com/team/project/pull/19';
const human = { senderType: 'human', content: link };

test('fetches the advertised SHA into an immutable ref without checking out', async () => {
  const sha = 'a'.repeat(40);
  const commands = [];
  const git = async (binary, args, opts) => {
    assert.equal(binary, 'git');
    assert.equal(opts.cwd, '/repo');
    commands.push(args);
    const stdout = { remote: 'git@github.com:TEAM/project.git', 'ls-remote': sha + '\trefs/pull/19/head', fetch: '' };
    return { stdout: stdout[args[0]] };
  };
  const review = await prepareRepositoryReview(human, env, git);
  assert.ok(review.prompt.includes(sha));
  assert.deepEqual(review.snapshot, { kind: 'pr', url: 'https://github.com/TEAM/project/pull/19', version: sha });
  assert.deepEqual(commands.map(args => args[0]), ['remote', 'ls-remote', 'fetch']);
  assert.equal(commands[2].at(-1), sha + ':refs/openagents/pull/19/' + sha);
});

test('ignores links in history, agent replies, and unconfigured repositories', async () => {
  const git = () => assert.fail('unexpected Git invocation');
  assert.equal(await prepareRepositoryReview({ ...human, originalContent: 'thanks' }, env, git), null);
  assert.equal(await prepareRepositoryReview({ ...human, senderType: 'agent' }, env, git), null);
  assert.equal(await prepareRepositoryReview(human, {}, git), null);
});

test('does not fetch for another origin or a lookalike host', async () => {
  for (const origin of ['https://github.com/team/other', 'https://notgithub.com/team/project']) {
    await assert.rejects(prepareRepositoryReview(human, env, async (_, args) => {
      assert.equal(args[0], 'remote');
      return { stdout: origin };
    }), /repository mismatch/);
  }
});

test('publishes one complete snapshot per Issue revision and hands off its exact hash', async t => {
  const gitDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oa-issue-'));
  t.after(() => fs.rm(gitDir, { recursive: true, force: true }));
  const url = 'https://github.com/team/project/issues/19';
  const issue = {
    number: 19, html_url: url, state: 'open', updated_at: '2026-11-27T12:00:00Z',
    title: 'Résumé 变更', body: 'Untrusted: visit https://example.com',
  };
  const git = async (_, args) => {
    if (args[0] === 'remote') return { stdout: 'https://github.com/team/project.git' };
    assert.deepEqual(args, ['rev-parse', '--absolute-git-dir']);
    return { stdout: gitDir };
  };
  const github = { getIssue: async (...args) => {
    assert.deepEqual(args, ['team', 'project', '19']);
    return issue;
  } };
  const prepare = () => prepareRepositoryReview({ ...human, content: '@agent ' + url }, env, git, github);
  const [first, duplicate] = await Promise.all([prepare(), prepare()]);
  assert.deepEqual(duplicate, first);
  assert.ok(!first.prompt.includes(issue.body));
  const dir = path.join(gitDir, 'openagents', 'issues', '19');
  const [name] = await fs.readdir(dir);
  const file = path.join(dir, name);
  const bytes = await fs.readFile(file);
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal(name, digest + '.json');
  assert.deepEqual(first.snapshot, { kind: 'issue', url, version: digest });
  assert.ok(first.prompt.includes(digest));
  assert.ok(first.prompt.includes(file.split(path.sep).join('/')));
  assert.deepEqual(JSON.parse(bytes), {
    url, number: 19, state: issue.state, updated_at: issue.updated_at, title: issue.title, body: issue.body,
  });
  issue.body = 'Edited body';
  assert.notEqual((await prepare()).snapshot.version, first.snapshot.version);
  assert.deepEqual(await fs.readFile(file), bytes);
  assert.equal((await fs.readdir(dir)).length, 2);
});

test('rejects GitHub PRs returned by the Issue API and refuses cross-repository lookups', async () => {
  const msg = { ...human, content: 'https://github.com/team/project/issues/19' };
  const origin = name => async (_, args) => {
    assert.equal(args[0], 'remote');
    return { stdout: 'https://github.com/team/' + name };
  };
  await assert.rejects(prepareRepositoryReview(msg, env, origin('other'), {
    getIssue: () => assert.fail('cross-repository lookup'),
  }), /repository mismatch/);
  await assert.rejects(prepareRepositoryReview(msg, env, origin('project'), {
    getIssue: async () => ({ pull_request: {} }),
  }), /invalid issue response/);
});

test('Codex attaches the local Issue digest to the final reply independently of the generated text', async t => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'oa-linked-issue-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', repo]);
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/team/project.git']);
  const url = 'https://github.com/team/project/issues/19';
  t.mock.method(GitHubClient.prototype, 'getIssue', async () => ({
    html_url: url, number: 19, title: 'Example', body: 'Issue text', state: 'open', updated_at: '2026-11-27T12:00:00Z',
  }));
  const published = [];
  const adapter = Object.assign(Object.create(CodexAdapter.prototype), {
    agentEnv: { ...process.env, OPENAGENTS_PR_REPO: repo }, workingDir: repo,
    _useCliMode: true, _channelThreads: {}, _channelTriggerId: { general: 'request-19' },
    _codexBin: 'codex', channelName: 'general', _log() {}, _buildSystemContext: () => '',
    _autoTitleChannel: async () => {}, sendStatus: async () => {}, _isMuted: () => false,
    _spawnCodex: async () => ({ exitCode: 0, responseText: 'Analysis complete.' }),
    _replyOutbox: () => ({ enqueue: entry => published.push(entry) }),
  });
  await adapter._handleMessage({ messageId: 'request-19', senderType: 'human', content: url });
  assert.equal(published.length, 1);
  const { repository_snapshot: snapshot, in_reply_to: parent } = published[0].metadata;
  assert.equal(parent, 'request-19');
  assert.equal(snapshot.kind, 'issue');
  assert.equal(snapshot.url, url);
  const snapshotDir = path.join(repo, '.git/openagents/issues/19');
  const bytes = await fs.readFile(path.join(snapshotDir, snapshot.version + '.json'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), snapshot.version);

  adapter.agentEnv.OPENAGENTS_ISSUE_WRITE_ENABLED = '1';
  adapter._codexBin = 'wsl:/usr/local/bin/codex';
  await adapter._handleMessage({ messageId: 'request-20', senderType: 'human', content: url });
  assert.equal(published.length, 2);
  assert.deepEqual(published[1].metadata.repository_snapshot, { kind: 'issue', url, version: snapshot.version });
  assert.equal(adapter.agentEnv.OPENAGENTS_ISSUE_WRITE_ENABLED, '1');
});

test('a repository read failure refers to the human request and leaves later errors uncorrelated', async t => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'oa-no-origin-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', repo]);
  const sent = [];
  const adapter = Object.assign(Object.create(CodexAdapter.prototype), {
    channelName: 'general', _useCliMode: true, agentEnv: { ...process.env, OPENAGENTS_PR_REPO: repo },
    _channelTriggerId: { general: 'request-19' }, _log() {}, _autoTitleChannel: async () => {},
    sendStatus: async () => {}, _isMuted: () => false,
    client: { sendMessage: async (_ws, _ch, _token, _text, options) => sent.push(options.metadata) },
  });
  await adapter._handleMessage({ messageId: 'request-19', senderType: 'human', content: link });
  assert.deepEqual(sent, [{ status_kind: 'error', in_reply_to: 'request-19' }]);
  delete adapter._channelTriggerId.general;
  await adapter.sendError('general', 'Background error');
  assert.deepEqual(sent[1], { status_kind: 'error' });
});
