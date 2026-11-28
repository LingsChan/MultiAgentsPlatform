'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { preparePullRequest } = require('../src/pr-review');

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
  assert.ok((await preparePullRequest(human, env, git)).includes(sha));
  assert.deepEqual(commands.map(args => args[0]), ['remote', 'ls-remote', 'fetch']);
  assert.equal(commands[2].at(-1), sha + ':refs/openagents/pull/19/' + sha);
});

test('ignores links in history, agent replies, and unconfigured repositories', async () => {
  const git = () => assert.fail('unexpected Git invocation');
  assert.equal(await preparePullRequest({ ...human, originalContent: 'thanks' }, env, git), '');
  assert.equal(await preparePullRequest({ ...human, senderType: 'agent' }, env, git), '');
  assert.equal(await preparePullRequest(human, {}, git), '');
});

test('does not fetch for another origin or a lookalike host', async () => {
  for (const origin of ['https://github.com/team/other', 'https://notgithub.com/team/project']) {
    await assert.rejects(preparePullRequest(human, env, async (_, args) => {
      assert.equal(args[0], 'remote');
      return { stdout: origin };
    }), /repository mismatch/);
  }
});
