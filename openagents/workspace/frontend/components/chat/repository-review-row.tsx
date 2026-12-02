'use client';

import { useId, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { RepositoryReview } from '@/lib/repository-review';
import { useT } from '@/lib/i18n';
import { messagePath } from '@/lib/thread-link';
import { MarkdownContent } from './markdown-content';
import { RepositoryTaskAction } from './repository-task-action';

export function RepositoryReviewRow({ review, workspaceId, threadId, agentLabels }: {
  review: RepositoryReview; workspaceId: string; threadId: string; agentLabels: Record<string, string>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const owners = review.status === 'analyzing' ? [review.executor]
    : review.status === 'awaiting_review' ? review.reviewers.filter(name => !review.opinions.some(o => o.reviewer === name)) : [];
  const label = (name: string) => agentLabels[name] || name;
  const canExpand = !!review.version || review.opinions.length > 0;
  const summary = <>
    {review.version && <code className="shrink-0 font-mono tabular-nums">{review.version.slice(0, 12)}</code>}
    <span className="shrink-0">{t(`repositoryReview.${review.status}`)}</span>
    {owners.length > 0 && <span className="truncate">{t('repositoryReview.next', { names: owners.map(label).join(', ') })}</span>}
  </>;
  return (
    <div data-repository-review={review.request_id} className="mt-1.5 min-w-0 text-xs text-muted-foreground">
      {canExpand ? (
        <button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}
          className="inline-flex max-w-full items-center gap-2 rounded-sm py-1 text-start hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
          <ChevronRight aria-hidden="true" className={`size-3 shrink-0 ${open ? 'rotate-90' : ''}`} />
          {summary}
        </button>
      ) : <div className="flex items-center gap-2 py-1">{summary}</div>}
      {canExpand && <div id={panelId} hidden={!open} className="mt-1.5 space-y-2 border-s border-border ps-3">
        {open && <>
          {review.version && <div>
            <span>{t(review.kind === 'pr' ? 'repositoryReview.commit' : 'repositoryReview.snapshot')} </span>
            <code className="select-all break-all font-mono text-foreground">{review.version}</code>
          </div>}
          {review.opinions.map(opinion => (
            <div key={opinion.message_id}>
              <span className="font-medium text-foreground">{label(opinion.reviewer)}</span>
              <MarkdownContent content={opinion.content} agentNames={review.reviewers} agentLabels={agentLabels} textOnlyImages />
              {opinion.truncated && <a href={messagePath(workspaceId, threadId, opinion.message_id)}
                className="underline underline-offset-2 hover:text-foreground">{t('repositoryReview.original')}</a>}
            </div>
          ))}
          {review.kind === 'issue' && review.status === 'reviewed' && review.version && (
            <RepositoryTaskAction key={JSON.stringify([workspaceId, threadId, review.request_id, review.version])}
              channel={threadId} requestId={review.request_id} version={review.version}
              executor={label(review.executor)} url={review.url} />
          )}
        </>}
      </div>}
    </div>
  );
}
