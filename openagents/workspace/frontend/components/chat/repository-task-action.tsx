'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { workspaceApi } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type { RepositoryTaskAccess } from '@/lib/repository-review';

// Mounted only inside an expanded, reviewed Issue.
export function RepositoryTaskAction({ channel, requestId, version, executor, url }: {
  channel: string; requestId: string; version: string; executor: string; url: string;
}) {
  const t = useT();
  const [access, setAccess] = useState<RepositoryTaskAccess | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [writeFailed, setWriteFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (submitting) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      let delay = 30000;
      if (document.visibilityState !== 'hidden') {
        try {
          const latest = await workspaceApi.getRepositoryTask(channel, requestId, controller.signal);
          if (controller.signal.aborted || submittingRef.current) return;
          setAccess(latest);
          setReadFailed(false);
          if (!latest.can_authorize || latest.task) setConfirming(false);
          if (latest.task) {
            const { status, claimed_at } = latest.task;
            if (status === 'authorized' || status === 'running') delay = 5000;
            // A claimed task can still report after its run window expires.
            else if (status !== 'expired' || claimed_at == null) return;
          }
        } catch {
          if (controller.signal.aborted || submittingRef.current) return;
          setReadFailed(true);
          setConfirming(false);
        }
      }
      timer = setTimeout(update, delay);
    }
    void update();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [channel, requestId, submitting, refresh]);

  async function authorize() {
    if (!access?.can_authorize || access.task || submittingRef.current || readFailed) return;
    submittingRef.current = true;
    setSubmitting(true);
    setWriteFailed(false);
    try {
      const latest = await workspaceApi.authorizeRepositoryTask(channel, requestId, version);
      setAccess(latest);
    } catch {
      setAccess(null);
      setWriteFailed(true);
    } finally {
      setConfirming(false);
      submittingRef.current = false;
      setSubmitting(false);
      setRefresh(value => value + 1);
    }
  }

  const task = access?.task;
  const canStart = access?.can_authorize && !task && !readFailed;
  if (!task && !canStart && !writeFailed && !readFailed) return null;
  return <div className="space-y-1.5">
    {task && <div role="status" className="space-y-1">
      <p>{t(task.status === 'expired' && task.claimed_at != null
        ? 'repositoryTask.awaitingReceipt' : `repositoryTask.${task.status}`)}</p>
      {task.branch && <p>{t('repositoryTask.branch')} <code className="select-all break-all">{task.branch}</code></p>}
      {task.commit_sha && <p>{t('repositoryTask.commit')} <code className="select-all break-all">{task.commit_sha}</code></p>}
      {task.summary && <p className="whitespace-pre-wrap break-words">{task.summary}</p>}
    </div>}
    {(readFailed || (writeFailed && !task)) && <p role="alert">
      {t(readFailed ? 'repositoryTask.readFailed' : 'repositoryTask.writeFailed')}
      {readFailed && <Button size="sm" variant="ghost" onClick={() => setRefresh(value => value + 1)}>{t('common.retry')}</Button>}
    </p>}
    {canStart && (confirming ? <>
      <p>{t('repositoryTask.scope', { agent: executor, repo: url.split('/').slice(3, 5).join('/') || url })}</p>
      {access.base_sha && <p>{t('repositoryTask.base')} <code className="select-all break-all">{access.base_sha}</code></p>}
      <div className="flex gap-2">
        <Button size="sm" variant="outline" disabled={submitting} onClick={authorize}>{t('repositoryTask.confirm')}</Button>
        <Button size="sm" variant="ghost" disabled={submitting} onClick={() => setConfirming(false)}>{t('common.cancel')}</Button>
      </div>
    </> : <Button size="sm" variant="outline" onClick={() => { setWriteFailed(false); setConfirming(true); }}>{t('repositoryTask.start')}</Button>)}
  </div>;
}
