import { describe, expect, it } from 'vitest';
import { applyRepositoryReviewUpdates, type RepositoryReview } from './repository-review';
import type { WorkspaceMessage } from './types';

const version = 'a'.repeat(40);
const opened: RepositoryReview = {
  request_id: 'request', url: 'https://github.com/team/repo/pull/1', kind: 'pr',
  version: null, executor: 'writer', reviewers: [], opinions: [], status: 'analyzing', sequence: 0,
};
const handedOff: RepositoryReview = { ...opened, version, reviewers: ['reader'], status: 'awaiting_review', sequence: 1 };
const finished: RepositoryReview = { ...handedOff, opinions: [
  { reviewer: 'reader', message_id: 'opinion', content: 'Please add a test.' },
], status: 'reviewed', sequence: 2 };

function message(messageId: string, senderType: string, review?: unknown, sessionId = 'thread'): WorkspaceMessage {
  return {
    messageId, sessionId, senderType, senderName: senderType, content: 'text', mentions: [],
    targetAgents: null, messageType: 'chat', metadata: { repository_review: review }, createdAt: null,
  };
}

describe('repository review message projection', () => {
  it('reads completed records when only the older history page is loaded', () => {
    const page = [message('request', 'human', finished)];
    expect(applyRepositoryReviewUpdates(page)).toBe(page);
  });

  it('uses the highest server sequence for a loaded request across reordered or duplicate polls', () => {
    const result = applyRepositoryReviewUpdates([
      message('opinion', 'agent', finished), message('request', 'user', opened),
      message('handoff', 'agent', handedOff), message('opinion', 'agent', finished),
    ]);
    expect(result[1].metadata.repository_review).toEqual(finished);
  });

  it('does not project records from another thread, malformed metadata, or missing requests', () => {
    const page = [
      message('request', 'human', opened), message('opinion', 'agent', finished, 'other-thread'),
      message('invalid', 'agent', { ...finished, opinions: [null] }),
      message('absent', 'agent', { ...finished, request_id: 'older-request' }),
    ];
    expect(applyRepositoryReviewUpdates(page)).toBe(page);
  });
});
