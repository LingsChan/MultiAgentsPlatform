// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RepositoryReviewRow } from './repository-review-row';
import type { RepositoryReview } from '@/lib/repository-review';
import { messages } from '@/lib/i18n/messages/zh-CN';
import { translate } from '@/lib/i18n/translate';

vi.stubGlobal('React', React);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
vi.mock('@/lib/i18n', () => ({ useT: () => (key: string, params?: Record<string, string>) =>
  translate(messages, messages, 'zh-CN', key, params) }));
vi.mock('./markdown-content', () => ({ MarkdownContent: ({ content }: { content: string }) => content }));

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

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
