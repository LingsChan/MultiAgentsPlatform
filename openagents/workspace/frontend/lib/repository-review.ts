import type { WorkspaceMessage } from './types';

export interface RepositoryTaskAccess {
  can_authorize: boolean;
  base_sha: string | null;
  task: {
    id: string;
    status: 'authorized' | 'running' | 'completed' | 'failed' | 'expired';
    claimed_at?: number;
    branch: string | null;
    commit_sha?: string | null;
    summary: string | null;
  } | null;
}

export interface RepositoryReview {
  request_id: string;
  url: string;
  kind: 'issue' | 'pr';
  version: string | null;
  executor: string;
  reviewers: string[];
  opinions: { reviewer: string; message_id: string; content: string; truncated?: boolean }[];
  status: 'analyzing' | 'awaiting_review' | 'reviewed' | 'unassigned' | 'failed' | 'unversioned';
  sequence: number;
}

function isRepositoryReview(value: unknown): value is RepositoryReview {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<RepositoryReview>;
  return typeof record.request_id === 'string' && typeof record.url === 'string'
    && (record.kind === 'issue' || record.kind === 'pr')
    && (record.version === null || typeof record.version === 'string')
    && typeof record.executor === 'string'
    && Array.isArray(record.reviewers) && record.reviewers.every(name => typeof name === 'string')
    && Array.isArray(record.opinions) && record.opinions.every(opinion => opinion
      && typeof opinion.reviewer === 'string' && typeof opinion.message_id === 'string'
      && typeof opinion.content === 'string')
    && ['analyzing', 'awaiting_review', 'reviewed', 'unassigned', 'failed', 'unversioned'].includes(record.status ?? '')
    && Number.isSafeInteger(record.sequence);
}

export function repositoryReviewFromRequest(message: WorkspaceMessage): RepositoryReview | null {
  const review = message.metadata?.repository_review;
  if (!isRepositoryReview(review) || review.request_id !== message.messageId || message.metadata.recalled) return null;
  return message.senderType === 'human' || message.senderType === 'user' ? review : null;
}

/** History carries the snapshot on the request. While that request is on screen,
 * later replies deliver newer snapshots via the existing message poll. */
export function applyRepositoryReviewUpdates(messages: WorkspaceMessage[]): WorkspaceMessage[] {
  const requests = new Map<string, { message: WorkspaceMessage; review: RepositoryReview }>();
  for (const message of messages) {
    const review = repositoryReviewFromRequest(message);
    if (review) requests.set(message.messageId, { message, review });
  }
  if (!requests.size) return messages;
  const latest = new Map<string, RepositoryReview>();
  for (const message of messages) {
    const review = message.metadata?.repository_review;
    if (message.senderType !== 'agent' || !isRepositoryReview(review)) continue;
    const root = requests.get(review.request_id);
    if (!root || root.message.sessionId !== message.sessionId) continue;
    const previous = latest.get(review.request_id) ?? root.review;
    if (review.sequence > previous.sequence) latest.set(review.request_id, review);
  }
  if (!latest.size) return messages;
  return messages.map(message => {
    const review = latest.get(message.messageId);
    return review && requests.get(message.messageId)?.message === message
      ? { ...message, metadata: { ...message.metadata, repository_review: review } }
      : message;
  });
}
