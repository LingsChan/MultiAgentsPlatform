'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { ResponseOutbox } = require('../src/adapters/response-outbox');
const { WorkspaceClient, SessionRevokedError } = require('../src/workspace-client');
const BaseAdapter = require('../src/adapters/base');

function fixture(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-replies-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const logs = [];
  const config = { directory, prepare: async entry => ({ safeRetry: true }), send: async () => {}, log: m => logs.push(m), onRevoked: () => {}, ...overrides };
  return { directory, config, logs, outbox: new ResponseOutbox(config) };
}
function makeDue(outbox) {
  for (const file of fs.readdirSync(outbox.directory)) {
    const entry = JSON.parse(fs.readFileSync(path.join(outbox.directory, file)));
    entry.nextAttemptAt = 0;
    outbox.save(entry);
  }
}

test('saved reply survives a 503 and restart with the same key, content and requester', async t => {
  const { outbox, config, directory } = fixture(t, { send: async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); } });
  await outbox.enqueue({ channel: 'issue-work-1', content: 'Full report', metadata: { in_reply_to: 'request-1' } });
  const file = path.join(directory, fs.readdirSync(directory)[0]);
  const saved = JSON.parse(fs.readFileSync(file));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(saved.blocked, false);
  let sent;
  const restarted = new ResponseOutbox({ ...config, send: async entry => { sent = entry; } });
  makeDue(restarted);
  await restarted.flush();
  assert.equal(sent.id, saved.id);
  assert.equal(sent.content, 'Full report');
  assert.equal(sent.metadata.in_reply_to, 'request-1');
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('a locked task ref keeps its finalization pending until Git releases it', async t => {
  let locked = true;
  const sent = [];
  const { outbox, logs } = fixture(t, {
    prepare: async () => {
      if (locked) throw Object.assign(new Error('ref is locked'), { code: 'ISSUE_REF_LOCKED' });
      return { safeRetry: true };
    },
    send: async entry => sent.push(entry.id),
  });
  await outbox.enqueue({ channel: 'repository-task:one', repositoryTask: { id: 'one', finalize: { summary: 'Ready' } } });
  const [pending] = outbox.readEntries();
  assert.equal(pending.blocked, false);
  assert.equal(pending.prepared, undefined);
  assert.match(logs[0], /Git ref lock/);
  locked = false;
  makeDue(outbox);
  await outbox.flush();
  assert.deepEqual(sent, [pending.id]);
  assert.deepEqual(outbox.readEntries(), []);
});

test('ambiguous HTTP delivery retries the same idempotency key', async t => {
  const received = new Map(); let calls = 0;
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', c => body += c);
    req.on('end', () => {
      const message = JSON.parse(body); calls++;
      received.set(message.idempotency_key, message.payload.content);
      if (calls === 1) req.socket.destroy();
      else { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: { id: message.idempotency_key } })); }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const client = new WorkspaceClient(`http://127.0.0.1:${server.address().port}`);
  const { outbox, directory } = fixture(t, { send: entry => client.sendMessage('ws', entry.channel, 'token', entry.content, { senderName: 'agent', idempotencyKey: entry.id }) });
  await outbox.enqueue({ channel: 'general', content: 'One answer' });
  makeDue(outbox); await Promise.all([outbox.flush(), outbox.flush()]);
  assert.equal(calls, 2); assert.equal(received.size, 1);
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('permanent rejection and legacy-server ambiguous failures are retained without repeated sends', async t => {
  for (const [status, safeRetry] of [[403, true], [503, false]]) {
    let sends = 0;
    const { outbox, directory } = fixture(t, { prepare: async () => ({ safeRetry }), send: async () => { sends++; throw Object.assign(new Error('failed'), { status }); } });
    await outbox.enqueue({ channel: 'general', content: 'Answer' });
    makeDue(outbox); await outbox.flush();
    assert.equal(sends, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]))).blocked, true);
  }
});

test('revocation stops delivery and keeps the reply for the next authenticated session', async t => {
  let revoked = 0;
  const { outbox, directory } = fixture(t, { send: async () => { throw new SessionRevokedError(); }, onRevoked: () => revoked++ });
  await outbox.enqueue({ channel: 'general', content: 'Answer' });
  assert.equal(revoked, 1); assert.equal(fs.readdirSync(directory).length, 1);
});

test('an outage in one channel preserves ordering without blocking another channel', async t => {
  let failing = true; const sent = [];
  const { outbox } = fixture(t, { send: async e => {
    if (e.channel === 'a' && failing) throw Object.assign(new Error('offline'), { status: 503 });
    sent.push(e.content);
  } });
  await outbox.enqueue({ channel: 'a', content: 'first' });
  await outbox.enqueue({ channel: 'a', content: 'second' });
  await outbox.enqueue({ channel: 'b', content: 'independent' });
  assert.deepEqual(sent, ['independent']);
  failing = false; makeDue(outbox); await outbox.flush();
  assert.deepEqual(sent, ['independent', 'first', 'second']);
});

test('adapter captures the original trigger and retries with its current session', async t => {
  const { directory } = fixture(t);
  const adapter = new BaseAdapter({ workspaceId: 'ws', agentName: 'agent', token: 'SECRET' });
  adapter._responseOutboxDirectory = directory; adapter._log = () => {};
  adapter._sessionId = 'old-session'; adapter._channelTriggerId = { general: 'first-request' };
  let failing = true; const sent = [];
  adapter.client = { supportsMessageDelivery: async () => true, sendMessage: async (...args) => {
    sent.push(args); if (failing) throw Object.assign(new Error('unavailable'), { status: 503 });
  } };
  const snapshot = { kind: 'pr', url: 'https://github.com/team/project/pull/1', version: 'a'.repeat(40) };
  await adapter.sendResponse('general', 'Answer', { repositorySnapshot: snapshot });
  const saved = fs.readFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'utf8');
  assert.ok(!saved.includes('SECRET') && !saved.includes('old-session'));
  adapter._channelTriggerId.general = 'new-request'; adapter._sessionId = 'new-session';
  failing = false; makeDue(adapter._replyOutbox()); await adapter._flushResponses();
  assert.equal(sent[1][4].metadata.in_reply_to, 'first-request');
  assert.deepEqual(sent[1][4].metadata.repository_snapshot, snapshot);
  assert.equal(sent[1][4].sessionId, 'new-session');
  assert.equal(sent[0][4].idempotencyKey, sent[1][4].idempotencyKey);
});

test('a failed turn or unsolicited reply does not publish a repository snapshot', async () => {
  const adapter = new BaseAdapter({ agentName: 'agent', workspaceId: 'ws', token: 'test' });
  const metadata = [];
  adapter._replyOutbox = () => ({ enqueue: entry => metadata.push(entry.metadata) });
  const snapshot = { kind: 'issue', url: 'https://github.com/team/project/issues/1', version: 'a'.repeat(64) };
  adapter._channelTriggerId.general = 'request';
  await adapter.sendResponse('general', 'Interrupted', { statusKind: 'error', repositorySnapshot: snapshot });
  await adapter.sendResponse('other', 'Background', { repositorySnapshot: snapshot });
  assert.equal(metadata[0].in_reply_to, 'request');
  assert.equal(metadata[0].repository_snapshot, undefined);
  assert.equal(metadata[1].in_reply_to, undefined);
  assert.equal(metadata[1].repository_snapshot, undefined);
});

test('a saved receipt waits through a startup join failure and uses the recovered session', async t => {
  const { directory } = fixture(t);
  const adapter = new BaseAdapter({ workspaceId: 'ws', agentName: 'agent', token: 'token' });
  adapter._responseOutboxDirectory = directory;
  adapter._log = () => {};
  let joins = 0;
  const sends = [];
  adapter.client = {
    joinNetwork: async () => {
      if (++joins === 1) throw Object.assign(new Error('offline'), { code: 'ECONNRESET' });
      return { session_id: 'joined' };
    },
    heartbeat: async () => {},
    finishRepositoryTask: async (id, token, binding) => { sends.push(binding.session_id); },
  };
  const outbox = adapter._replyOutbox();
  await outbox.enqueue({ channel: 'repository-task:one', repositoryTask: {
    id: 'one', channel: 'original', triggerId: 'trigger', proof: 'scoped', result: { status: 'failed', summary: 'Stopped' },
  } });
  assert.equal(await adapter._joinWorkspace(), false);
  await outbox.flush();
  const [entry] = outbox.readEntries();
  assert.ok(!entry.blocked && entry.attempts === 0);
  assert.deepEqual(sends, []);
  adapter._joinRetryAt = 1;
  await Promise.all([adapter._heartbeat(), adapter._heartbeat()]);
  await outbox.flush();
  assert.equal(joins, 2);
  assert.deepEqual(sends, ['joined']);
  assert.deepEqual(outbox.readEntries(), []);
});
