'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { prepareRepositoryReview } = require('../src/pr-review');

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
  assert.ok((await prepareRepositoryReview(human, env, git)).includes(sha));
  assert.deepEqual(commands.map(args => args[0]), ['remote', 'ls-remote', 'fetch']);
  assert.equal(commands[2].at(-1), sha + ':refs/openagents/pull/19/' + sha);
});

test('ignores links in history, agent replies, and unconfigured repositories', async () => {
  const git = () => assert.fail('unexpected Git invocation');
  assert.equal(await prepareRepositoryReview({ ...human, originalContent: 'thanks' }, env, git), '');
  assert.equal(await prepareRepositoryReview({ ...human, senderType: 'agent' }, env, git), '');
  assert.equal(await prepareRepositoryReview(human, {}, git), '');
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
  assert.equal(duplicate, first);
  assert.ok(!first.includes(issue.body));
  const dir = path.join(gitDir, 'openagents', 'issues', '19');
  const [name] = await fs.readdir(dir);
  const file = path.join(dir, name);
  const bytes = await fs.readFile(file);
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal(name, digest + '.json');
  assert.ok(first.includes(digest));
  assert.ok(first.includes(file.split(path.sep).join('/')));
  assert.deepEqual(JSON.parse(bytes), {
    url, number: 19, state: issue.state, updated_at: issue.updated_at, title: issue.title, body: issue.body,
  });
  issue.body = 'Edited body';
  assert.notEqual(await prepare(), first);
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
