// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RepositoryReviewRow } from './repository-review-row';
import type { RepositoryReview, RepositoryTaskAccess } from '@/lib/repository-review';
import { messages } from '@/lib/i18n/messages/zh-CN';
import { translate } from '@/lib/i18n/translate';

vi.stubGlobal('React', React);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
const taskApi = vi.hoisted(() => ({
  getRepositoryTask: vi.fn<() => Promise<RepositoryTaskAccess>>(),
  authorizeRepositoryTask: vi.fn<() => Promise<RepositoryTaskAccess>>(),
}));
vi.mock('@/lib/api', () => ({ workspaceApi: taskApi }));
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string, params?: Record<string, string>) =>
  translate(messages, messages, 'zh-CN', key, params) }));
vi.mock('./markdown-content', () => ({ MarkdownContent: ({ content }: { content: string }) => content }));

let host: HTMLDivElement;
let root: Root;
const denied: RepositoryTaskAccess = { can_authorize: false, base_sha: null, task: null };
beforeEach(() => {
  taskApi.getRepositoryTask.mockReset().mockResolvedValue(denied);
  taskApi.authorizeRepositoryTask.mockReset();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });

const version = 'abc0123456789'.repeat(5).slice(0, 64);
const base: RepositoryReview = { kind: 'issue', url: 'https://github.com/team/repo/issues/19',
  request_id: 'original', version, executor: 'writer', reviewers: ['first', 'second'],
  opinions: [{ reviewer: 'first', content: '请补充错误输出的断言。', message_id: 'opinion' }],
  status: 'awaiting_review', sequence: 2 };

async function render(review: RepositoryReview) {
  await act(async () => root.render(React.createElement(RepositoryReviewRow, {
    review, workspaceId: 'workspace', threadId: 'thread', agentLabels: { second: '乙' },
  })));
}

it('starts compact, expands the actual version and opinions, and closes again', async () => {
  await render(base);
  const toggle = host.querySelector('button')!;
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(toggle.textContent).toContain(version.slice(0, 12));
  expect(toggle.textContent).toContain('下一位 乙');
  expect(toggle.textContent).not.toContain('first');
  expect(host.textContent).not.toContain(base.opinions[0].content);
  await act(async () => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(host.textContent).toContain(version);
  expect(host.textContent).toContain(base.opinions[0].content);
  await act(async () => toggle.click());
  expect(host.textContent).not.toContain(version);
});

it('opens the full reply when the stored text is truncated and leaves completed work without a next owner', async () => {
  await render({ ...base, status: 'reviewed', opinions: [{ ...base.opinions[0], truncated: true }] });
  expect(host.textContent).toContain('已复核');
  expect(host.textContent).not.toContain('下一位');
  await act(async () => host.querySelector('button')!.click());
  expect(host.querySelector('a')?.getAttribute('href')).toBe('/workspace/threads/thread/messages/opinion');
});

it('keeps the executing owner visible before a version is available and reports legacy replies truthfully', async () => {
  await render({ ...base, status: 'analyzing', version: null, opinions: [] });
  expect(host.textContent).toContain('分析中下一位 writer');
  expect(host.querySelector('button')).toBeNull();
  await render({ ...base, status: 'unversioned', version: null, opinions: [] });
  expect(host.textContent).toBe('版本未回传');
});

function button(text: string) {
  return Array.from(host.querySelectorAll('button')).find(b => b.textContent === text);
}

it('authorizes a local task for the reviewed version only after explicit confirmation', async () => {
  const allowed = { ...denied, can_authorize: true, base_sha: 'a'.repeat(40) };
  const finished: RepositoryTaskAccess = { ...denied, task: {
    id: 'task', status: 'completed', summary: '实现完成', branch: 'codex/issue-19', commit_sha: 'c'.repeat(40),
  } };
  taskApi.getRepositoryTask.mockResolvedValue(allowed);
  taskApi.authorizeRepositoryTask.mockResolvedValue(finished);
  await render({ ...base, status: 'reviewed' });
  expect(taskApi.getRepositoryTask).not.toHaveBeenCalled();
  await act(async () => host.querySelector('button')!.click());
  await act(async () => button('在独立分支实施')!.click());
  expect(host.textContent).toContain('writer');
  expect(host.textContent).toContain('team/repo');
  expect(host.textContent).toContain(allowed.base_sha);
  await act(async () => button('取消')!.click());
  expect(taskApi.authorizeRepositoryTask).not.toHaveBeenCalled();
  await act(async () => button('在独立分支实施')!.click());
  taskApi.getRepositoryTask.mockResolvedValue(finished);
  await act(async () => button('授权并开始')!.click());
  expect(taskApi.authorizeRepositoryTask).toHaveBeenCalledExactlyOnceWith('thread', 'original', version);
  expect(host.textContent).toContain('codex/issue-19');
  expect(host.textContent).toContain(finished.task!.commit_sha);
  expect(host.textContent).toContain('实现完成');
  expect(button('在独立分支实施')).toBeUndefined();
});

it('hides the action when access is denied and never offers it for PRs', async () => {
  await render({ ...base, status: 'reviewed' });
  await act(async () => host.querySelector('button')!.click());
  expect(taskApi.getRepositoryTask).toHaveBeenCalledTimes(1);
  expect(button('在独立分支实施')).toBeUndefined();
  await render({ ...base, status: 'reviewed', kind: 'pr' });
  expect(taskApi.getRepositoryTask).toHaveBeenCalledTimes(1);
  expect(button('在独立分支实施')).toBeUndefined();
});

it('recovers a lost authorization response and shows the existing task failure', async () => {
  taskApi.getRepositoryTask.mockResolvedValueOnce({ ...denied, can_authorize: true, base_sha: 'a'.repeat(40) })
    .mockResolvedValue({ ...denied, task: {
      id: 'task', status: 'failed', branch: 'codex/issue-19', summary: '工作目录已删除',
    } });
  taskApi.authorizeRepositoryTask.mockRejectedValue(new Error('connection reset'));
  await render({ ...base, status: 'reviewed' });
  await act(async () => host.querySelector('button')!.click());
  await act(async () => button('在独立分支实施')!.click());
  await act(async () => button('授权并开始')!.click());
  expect(taskApi.authorizeRepositoryTask).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('本地实施失败');
  expect(host.textContent).toContain('工作目录已删除');
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(button('在独立分支实施')).toBeUndefined();
});

it('updates an open record and stops polling when the user closes it', async () => {
  vi.useFakeTimers();
  taskApi.getRepositoryTask.mockResolvedValueOnce({ ...denied, task: {
    id: 'task', status: 'authorized', summary: null, branch: null,
  } }).mockResolvedValue({ ...denied, task: {
    id: 'task', status: 'running', summary: null, branch: 'codex/issue-19',
  } });
  await render({ ...base, status: 'reviewed' });
  const toggle = host.querySelector('button')!;
  await act(async () => toggle.click());
  expect(host.textContent).toContain('已授权，等待执行');
  await act(async () => vi.advanceTimersByTimeAsync(5000));
  expect(host.textContent).toContain('实施中');
  expect(host.textContent).toContain('codex/issue-19');
  await act(async () => toggle.click());
  await act(async () => vi.advanceTimersByTimeAsync(10000));
  expect(taskApi.getRepositoryTask).toHaveBeenCalledTimes(2);
});

it.each([true, false])('checks for a late receipt only when the expired grant was claimed (%s)', async claimed => {
  vi.useFakeTimers();
  taskApi.getRepositoryTask.mockResolvedValueOnce({ ...denied, task: {
    id: 'task', status: 'expired', summary: null, branch: null, claimed_at: claimed ? 1000 : undefined,
  } }).mockResolvedValue({ ...denied, task: {
    id: 'task', status: 'completed', summary: '延迟回报', branch: 'codex/issue-19',
  } });
  await render({ ...base, status: 'reviewed' });
  await act(async () => host.querySelector('button')!.click());
  expect(host.textContent).toContain(claimed ? '实施已超时，等待执行结果' : '实施授权已过期');
  await act(async () => vi.advanceTimersByTimeAsync(60000));
  expect(taskApi.getRepositoryTask).toHaveBeenCalledTimes(claimed ? 2 : 1);
  expect(host.textContent?.includes('延迟回报')).toBe(claimed);
});
