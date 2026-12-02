'use strict';

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const { repositoryGitEnv } = require('./repository-git');
const run = promisify(execFile);

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const issueLink = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9]\d*)$/;
const githubOrigin = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i;
const localGitOptions = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'submodule.recurse=false', '-c', 'diff.ignoreSubmodules=all', '-c', 'maintenance.auto=false',
  '-c', 'gc.auto=0', '-c', 'commit.gpgSign=false'];

// A failed CAS also says "cannot lock ref". Only a contended lock file or
// an explicit wait-for-lock timeout should keep the publication pending.
function refUpdateError(error, diagnostic) {
  const fileBusy = /\.lock['"]:\s*(?:file exists|(?:operation|connection) timed out)\.?\r?$/im;
  const waitTimedOut = /\b(?:timed out|timeout) (?:while )?(?:waiting (?:for|to acquire)|acquiring) [^\r\n]*\block(?:file)?\b/i;
  if (fileBusy.test(diagnostic) || waitTimedOut.test(diagnostic)) error.code = 'ISSUE_REF_LOCKED';
  return error;
}

// A prepared Git transaction holds this task's ref lock across connector
// processes. EOF aborts the transaction if the connector exits unexpectedly.
async function withTaskLock(taskId, options, action) {
  const lock = spawn('git', [...localGitOptions, '-c', 'core.filesRefLockTimeout=30000', 'update-ref', '--stdin'], options);
  const result = new Promise((resolve) => {
    lock.once('error', error => resolve({ error }));
    lock.once('close', code => resolve({ code }));
  });
  const output = createInterface({ input: lock.stdout });
  let diagnostic = '';
  lock.stderr.setEncoding('utf8').on('data', chunk => { diagnostic += chunk; });
  lock.stdin.on('error', () => {}); // Early exit reports through result and stderr.
  lock.stdin.write(`start\nverify refs/openagents/locks/${taskId} ${'0'.repeat(40)}\nprepare\n`);
  try {
    for await (const line of output) {
      if (line === 'prepare: ok') return await action();
    }
    const { error } = await result;
    throw error || refUpdateError(new Error('Could not lock Issue task: ' + diagnostic.trim()), diagnostic);
  } finally {
    lock.stdin.end();
    await result;
  }
}

async function exists(file) {
  try { await fs.lstat(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

// Query the linked worktree itself: includeIf.onbranch and config.worktree
// can select different drivers than the primary checkout. Empty commands and
// required=true let Git refuse only paths that actually use those drivers.
async function worktreeGit(workingDir, options) {
  const cwdOptions = { ...options, cwd: workingDir, timeout: 120000 };
  const scopedOptions = [...localGitOptions, '--work-tree=' + workingDir];
  const keys = (await run('git', [...scopedOptions, 'config', '--null', '--name-only', '--list'], cwdOptions)).stdout;
  const filters = new Set();
  for (const key of keys.split('\0')) {
    const match = /^(filter\..+)\.(?:clean|smudge|process)$/.exec(key);
    if (match) filters.add(match[1]);
  }
  const env = { ...options.env };
  let count = 0;
  for (const filter of filters) {
    for (const [key, value] of [['clean', ''], ['smudge', ''], ['process', ''], ['required', 'true']]) {
      env['GIT_CONFIG_KEY_' + count] = filter + '.' + key;
      env['GIT_CONFIG_VALUE_' + count++] = value;
    }
  }
  env.GIT_CONFIG_COUNT = String(count);
  async function invoke(args, input) {
    try {
      const result = run('git', [...scopedOptions, ...args], { ...cwdOptions, env });
      if (input) {
        result.child.stdin.on('error', () => {}); // Git's exit reports a rejected transaction.
        result.child.stdin.end(input);
      }
      return (await result).stdout.trim();
    } catch (error) {
      if (args[0] === 'update-ref') throw refUpdateError(error, error.stderr || '');
      if (/(?:clean|smudge) filter .* failed/i.test(error.stderr || '')) {
        throw new Error('任务文件使用了 Git 外部过滤器。请使用不依赖该过滤器的仓库快照，或手动处理这些文件。');
      }
      throw error;
    }
  }
  const git = (...args) => invoke(args);
  git.updateRefs = commands => invoke(['update-ref', '--no-deref', '--stdin', '-m', 'Finalize authorized Issue task'],
    ['start', ...commands, 'prepare', 'commit', ''].join('\n'));
  return git;
}

async function issueRepositoryContext({ taskId, issueUrl, baseSha }, env) {
  const match = typeof issueUrl === 'string' && issueLink.exec(issueUrl);
  if (typeof taskId !== 'string' || !uuid.test(taskId) ||
      typeof baseSha !== 'string' || !/^[0-9a-f]{40}$/.test(baseSha) ||
      !match || match[1].split('/').some(part => part === '.' || part === '..')) {
    throw new Error('Invalid Issue worktree task');
  }
  if (!path.isAbsolute(env.OPENAGENTS_PR_REPO || '')) throw new Error('Configure an absolute OPENAGENTS_PR_REPO');
  const repo = await fs.realpath(env.OPENAGENTS_PR_REPO);
  const gitEnv = {
    ...repositoryGitEnv(env), LC_ALL: 'C', LANG: 'C', GIT_ALLOW_PROTOCOL: '', GIT_LFS_SKIP_SMUDGE: '1',
    GIT_AUTHOR_NAME: 'Codex', GIT_AUTHOR_EMAIL: 'codex@localhost.invalid',
    GIT_COMMITTER_NAME: 'Codex', GIT_COMMITTER_EMAIL: 'codex@localhost.invalid',
  };
  const options = { cwd: repo, env: gitEnv, windowsHide: true };
  const git = async (...args) => (await run('git', [...localGitOptions, ...args],
    { ...options, timeout: 120000 })).stdout.trim();
  const origin = githubOrigin.exec(await git('remote', 'get-url', 'origin'));
  if (origin?.[1].toLowerCase() !== match[1].toLowerCase()) throw new Error('Issue repository mismatch');
  if (path.relative(repo, await fs.realpath(await git('rev-parse', '--show-toplevel'))) !== '') {
    throw new Error('Configured repository must be a checkout root');
  }
  if (await git('cat-file', '-t', baseSha) !== 'commit') throw new Error('Task base must be a local commit');
  const common = await fs.realpath(await git('rev-parse', '--path-format=absolute', '--git-common-dir'));
  if (path.dirname(repo) === repo) throw new Error('Task worktree must be outside the configured checkout');
  const root = repo + '.openagents-worktrees';
  const workingDir = path.join(root, taskId);
  const branch = `codex/issue-${match[2]}-${taskId}`;
  const file = path.join(common, 'openagents', 'write-tasks', taskId + '.json');
  const binding = JSON.stringify({ issueUrl, baseSha, branch, workingDir });
  return { git, options, common, root, workingDir, branch, file, binding };
}

// Call only after validating the grant and its assignee in the workspace.
async function useIssueWorktree(task, env, { create, visit }) {
  const { taskId, baseSha } = task;
  const { git, options, common, root, workingDir, branch, file, binding } = await issueRepositoryContext(task, env);
  if (create) await fs.mkdir(root, { recursive: true, mode: 0o700 });
  if (path.relative(root, await fs.realpath(root)) !== '') throw new Error('Unexpected worktree root');
  const ref = 'refs/heads/' + branch;
  const records = path.dirname(file);
  const pendingCheckout = file + '.pending-checkout';
  return withTaskLock(taskId, options, async () => {
    const bound = await exists(file);
    if (bound && (path.relative(file, await fs.realpath(file)) !== '' || await fs.readFile(file, 'utf8') !== binding)) {
      throw new Error('Issue task binding mismatch');
    }
    const trees = (await git('worktree', 'list', '--porcelain', '-z')).split('\0\0');
    const registered = trees.map(tree => tree.split('\0')).find(fields =>
      fields[0].startsWith('worktree ') && path.relative(workingDir, fields[0].slice(9)) === '');
    if (registered) {
      // The agent can edit files in its checkout. Verify the .git pointer
      // against Git's private registration before invoking Git in that cwd.
      const dotGit = path.join(workingDir, '.git');
      const pointer = (await fs.lstat(dotGit)).isFile() && /^gitdir: (.+)$/.exec((await fs.readFile(dotGit, 'utf8')).trimEnd());
      if (!pointer) throw new Error('Unexpected Issue worktree registration');
      const admin = await fs.realpath(path.resolve(workingDir, pointer[1]));
      if (path.relative(path.join(common, 'worktrees'), path.dirname(admin)) !== '' ||
          path.relative(dotGit, path.resolve(admin, (await fs.readFile(path.join(admin, 'gitdir'), 'utf8')).trimEnd())) !== '') {
        throw new Error('Unexpected Issue worktree registration');
      }
      if (!bound || !registered.includes('branch ' + ref) ||
          path.relative(workingDir, await fs.realpath(workingDir)) !== '' ||
          path.relative(common, await fs.realpath(await git('-C', workingDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'))) !== '' ||
          await git('-C', workingDir, 'symbolic-ref', 'HEAD') !== ref) {
        throw new Error('Unexpected Issue worktree registration');
      }
      await git('merge-base', '--is-ancestor', baseSha, ref);
    } else {
      if (!create) throw new Error('Issue task has no prepared worktree');
      if (await exists(workingDir) || await git('branch', '--list', branch)) throw new Error('Issue worktree or branch already in use');
      if (!bound) {
        await fs.mkdir(records, { recursive: true, mode: 0o700 });
        if (path.relative(records, await fs.realpath(records)) !== '') throw new Error('Unexpected task records directory');
        const temp = path.join(records, randomUUID() + '.tmp');
        await fs.writeFile(temp, binding, { flag: 'wx', mode: 0o600 });
        try { await fs.rename(temp, file); }
        finally { await fs.rm(temp, { force: true }); }
      }
      if (!await exists(pendingCheckout)) await fs.writeFile(pendingCheckout, '', { flag: 'wx', mode: 0o600 });
      await git('worktree', 'add', '--no-checkout', '-b', branch, '--', workingDir, baseSha);
    }
    const scopedGit = await worktreeGit(workingDir, options);
    if (await exists(pendingCheckout)) {
      if (!create || await scopedGit('rev-parse', 'HEAD') !== baseSha) throw new Error('Issue checkout is incomplete');
      await scopedGit('read-tree', baseSha);
      try {
        // Without --force existing files are never overwritten. On a retry
        // checkout-index can skip files it populated before the interruption.
        await scopedGit('checkout-index', '--all', '--quiet', '--index');
      } catch (error) {
        if (error.code !== 1 || error.stderr?.trim()) throw error;
        // Skipping existing files is safe only if every path matches the base.
        await scopedGit('update-index', '--refresh');
      }
      await fs.unlink(pendingCheckout);
    }
    if (create) {
      // The model runs ordinary Git after checkout, without --work-tree.
      const top = await git('-C', workingDir, 'rev-parse', '--show-toplevel').then(dir => fs.realpath(dir)).catch(() => null);
      if (!top || path.relative(workingDir, top) !== '') {
        throw new Error('Git 未定位到任务的独立工作目录。请核对 core.worktree 配置后重试。');
      }
    }
    return visit({ workingDir, branch, baseSha }, scopedGit);
  });
}

function prepareIssueWorktree(task, env = process.env) {
  return useIssueWorktree(task, env, { create: true, visit: workspace => workspace });
}

// One immutable ref records both OIDs: its name encodes the expected old
// branch tip and its target keeps the chosen commit reachable across restarts.
async function preparedIssueCommit(git, task) {
  const prefix = 'refs/openagents/prepared/' + task.taskId;
  const rows = await git('for-each-ref', '--format=%(refname) %(objecttype) %(objectname) %(symref)', prefix);
  if (!rows) return null;
  const [name, type, headSha, symbolic] = rows.split(' ');
  const parent = name.slice(prefix.length + 1);
  if (rows.includes('\n') || !name.startsWith(prefix + '/') || type !== 'commit' || symbolic ||
      !/^[a-f0-9]{40}$/.test(parent) || !/^[a-f0-9]{40}$/.test(headSha)) throw new Error('Invalid prepared Issue commit');
  await git('merge-base', '--is-ancestor', task.baseSha, parent);
  if (headSha !== parent && await git('rev-list', '--parents', '-n', '1', headSha) !== headSha + ' ' + parent) {
    throw new Error('Invalid prepared Issue commit parent');
  }
  return { parent, headSha };
}

async function checkedReceiptHead(git, task) {
  const ref = 'refs/openagents/completed/' + task.taskId;
  const stored = await git('for-each-ref', '--format=%(refname) %(objecttype) %(objectname) %(symref)', ref);
  if (!stored) return null;
  const [name, type, headSha, indirect] = stored.split(' ');
  if (stored.includes('\n') || name !== ref || type !== 'commit' || !/^[a-f0-9]{40}$/.test(headSha) || indirect) {
    throw new Error('Invalid Issue task receipt');
  }
  await git('merge-base', '--is-ancestor', task.baseSha, headSha);
  const prepared = await preparedIssueCommit(git, task);
  if (prepared && prepared.headSha !== headSha) throw new Error('Issue task receipt does not match the prepared commit');
  return headSha;
}

function finalizeIssueWorktree(task, env = process.env, { expectUnchanged = false, recordReceipt = false } = {}) {
  return useIssueWorktree(task, env, { create: false, visit: async ({ branch }, git) => {
    const ref = 'refs/heads/' + branch;
    const receipt = 'refs/openagents/completed/' + task.taskId;
    async function publish(parent, headSha) {
      const current = await git('rev-parse', '--verify', ref);
      if (current !== parent && current !== headSha) {
        throw new Error('任务分支已移动。保留的本地提交为 ' + headSha + '。');
      }
      if (current !== headSha) await git('update-ref', '--no-deref', '-m', 'Publish authorized Issue commit', ref, headSha, parent);
      // Only one ref is modified per transaction, including on the files
      // backend. A crash before this receipt can replay from the prepared ref.
      await git.updateRefs([`verify ${ref} ${headSha}`, `create ${receipt} ${headSha}`]);
      return { branch, headSha, changed: current !== headSha };
    }
    if (recordReceipt) {
      const headSha = await checkedReceiptHead(git, task);
      if (headSha) return { branch, headSha, changed: false };
      const prepared = await preparedIssueCommit(git, task);
      if (prepared) return publish(prepared.parent, prepared.headSha);
    }
    const parent = await git('rev-parse', '--verify', ref);
    async function finish(headSha, changed) {
      if (recordReceipt) {
        const preparedRef = `refs/openagents/prepared/${task.taskId}/${parent}`;
        await git.updateRefs([`create ${preparedRef} ${headSha}`]);
        return publish(parent, headSha);
      } else if (changed) {
        await git('update-ref', '--no-deref', '-m', 'Finalize authorized Issue task', ref, headSha, parent);
      }
      return { branch, headSha, changed };
    }
    if (expectUnchanged) {
      if (parent !== task.baseSha || await git('--no-optional-locks', 'status', '--porcelain', '--untracked-files=all')) {
        throw new Error('Codex 报告无需修改，但任务工作目录存在改动。');
      }
      return finish(parent, false);
    }
    if (await git('ls-files', '--unmerged')) throw new Error('Resolve conflicts before finalizing this task');
    await git('add', '--all', '--', '.');
    const tree = await git('write-tree');
    if (await git('symbolic-ref', 'HEAD') !== ref) throw new Error('Task branch changed during finalization');
    if (tree === await git('rev-parse', parent + '^{tree}')) return finish(parent, false);
    const headSha = await git('commit-tree', tree, '-p', parent, '-m', 'Implement ' + task.issueUrl);
    return finish(headSha, true);
  } });
}

async function publishedPreparedHead(git, task, branch) {
  const prepared = await preparedIssueCommit(git, task);
  if (!prepared) return null;
  const ref = 'refs/heads/' + branch;
  const row = await git('for-each-ref', '--format=%(refname) %(objecttype) %(objectname) %(symref)', ref);
  if (!row) return null;
  const [name, type, tip, symbolic] = row.split(' ');
  if (name !== ref || type !== 'commit' || symbolic || !/^[a-f0-9]{40}$/.test(tip)) {
    throw new Error('Invalid Issue task branch');
  }
  if (tip === prepared.headSha) return tip;
  try {
    await git('merge-base', '--is-ancestor', prepared.headSha, tip);
    return prepared.headSha;
  } catch (error) {
    // A different valid tip that does not contain the prepared commit does
    // not prove publication; only the normal authorized write path may act.
    if (error.code === 1) return null;
    throw error;
  }
}

// Delivery of an existing commit does not need a writable checkout or a ref
// lock. Read the original common gitdir; the linked worktree may be gone.
async function readIssueTaskReceipt(task, env = process.env) {
  const { git, branch, file, binding } = await issueRepositoryContext(task, env);
  if (!await exists(file) || !(await fs.lstat(file)).isFile() || path.relative(file, await fs.realpath(file)) !== ''
      || await fs.readFile(file, 'utf8') !== binding) throw new Error('Issue task binding mismatch');
  const headSha = await checkedReceiptHead(git, task) || await publishedPreparedHead(git, task, branch);
  return headSha ? { branch, headSha, changed: false } : null;
}

module.exports = { prepareIssueWorktree, finalizeIssueWorktree, readIssueTaskReceipt };
