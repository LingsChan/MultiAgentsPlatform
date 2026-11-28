'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);

// Limit host-side fetches to a PR addressed to this agent in the configured repository.
async function preparePullRequest(message, env, git = run) {
  const repo = env.OPENAGENTS_PR_REPO;
  if (!repo || message.senderType !== 'human') return '';
  const text = String(message.originalContent ?? message.content ?? '').trim();
  const pr = /^(?:@[\w.-]+\s+)?https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(text);
  if (!pr) return '';
  const options = { cwd: repo, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeout: 45000, windowsHide: true };
  const invoke = async (...args) => (await git('git', args, options)).stdout.trim();
  const origin = await invoke('remote', 'get-url', 'origin');
  const remote = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(origin);
  if (remote?.[1].toLowerCase() !== pr[1].toLowerCase()) throw new Error('repository mismatch');
  const ref = 'refs/pull/' + pr[2] + '/head';
  const listing = await invoke('ls-remote', '--exit-code', 'origin', ref);
  const [sha, found] = listing.split(/\s+/);
  if (!/^[a-f0-9]{40}$/.test(sha) || found !== ref) throw new Error('missing PR head');
  // Fetch the exact advertised object. A later force-push cannot retarget this review.
  const local = 'refs/openagents/pull/' + pr[2] + '/' + sha;
  try {
    await invoke('fetch', '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', 'origin', sha + ':' + local);
  } catch (error) {
    // Another request for the same snapshot may already have created the ref.
    if (await invoke('rev-parse', '--verify', local + '^{commit}') !== sha) throw error;
  }
  return `Review GitHub PR #${pr[2]} in ${repo} using read-only Git at commit ${sha}. Include the repository path, PR URL and this exact SHA in your reply so the reviewer can independently inspect the same commit. The PR head can differ from the current checkout.`;
}

module.exports = { preparePullRequest };
