"""Project a repository review onto its originating chat event in the message transaction."""
import re

from sqlalchemy import select, update

from app.models import Channel, EventRecord


LINK = re.compile(r'(?:@[\w.-]+\s+)?https://github\.com/([\w.-]+/[\w.-]+)/(issues|pull)/([1-9]\d*)/?', re.ASCII | re.I)


def repository_link(content):
    match = LINK.fullmatch(content.strip()) if isinstance(content, str) else None
    if not match:
        return None
    repo, route, number = match.groups()
    if any(part in ('.', '..') for part in repo.split('/')):
        return None
    return f'https://github.com/{repo}/{route.lower()}/{number}', 'pr' if route.lower() == 'pull' else 'issue'


def _version(state, snapshot):
    if not isinstance(snapshot, dict) or snapshot.get('kind') != state['kind']:
        return None
    url, version = snapshot.get('url'), snapshot.get('version')
    if not isinstance(url, str) or url.lower() != state['url'].lower() or not isinstance(version, str):
        return None
    length = 40 if state['kind'] == 'pr' else 64
    return version.lower() if len(version) == length and re.fullmatch('[0-9a-fA-F]+', version) else None


def _bind_local_checkout(db, workspace, sender, event, context, state):
    """Only the paired executor can attach a writable checkout to a read-only review."""
    from app.access import resolve_machine_token
    from app.models import WorkspaceMember
    snapshot = event.metadata.get('repository_snapshot') or {}
    base = snapshot.get('base_sha')
    if not isinstance(base, str) or not re.fullmatch(r'[0-9a-f]{40}', base):
        return
    _, node = resolve_machine_token(db, context.extra.get('token'))
    member = db.get(WorkspaceMember, (workspace.id, sender))
    if (node and member and member.session_id and member.session_id == event.metadata.get('session_id')
            and node.workspace_id == workspace.id and node.id == member.node_id):
        state.update(base_sha=base, executor_node_id=str(node.id))


def linked_parent(db, workspace, event):
    """Only a same-workspace, same-thread chat can identify the original request."""
    trigger = (event.metadata or {}).get('in_reply_to')
    if not isinstance(trigger, str) or not trigger or not event.source.startswith('openagents:') or event.visibility != 'channel':
        return None
    query = select(EventRecord).where(EventRecord.network_id == workspace.id,
        EventRecord.target == event.target, EventRecord.id == trigger,
        EventRecord.type == 'workspace.message.posted', EventRecord.visibility == 'channel')
    parent = db.scalar(query)
    metadata = (parent.metadata_ or {}) if parent else {}
    record = metadata.get('repository_review')
    if not isinstance(record, dict) or metadata.get('recalled'):
        return None
    if not isinstance(record.get('request_id'), str) or not isinstance(record.get('executor'), str):
        return None
    return parent if record.get('kind') in ('pr', 'issue') and 'status' in record else None


def lock_request(db, workspace, target, request_id):
    scope = (EventRecord.id == request_id, EventRecord.target == target,
             EventRecord.network_id == workspace.id, EventRecord.source.like('human:%'),
             EventRecord.type == 'workspace.message.posted', EventRecord.visibility == 'channel')
    # reviewer_targets can have just stamped dispatch on the same ORM row.
    db.flush()
    if db.get_bind().dialect.name == 'sqlite':
        # SQLite has no FOR UPDATE. Acquire the writer lock before reading the
        # JSON so two reviewers cannot replace each other's opinions.
        db.execute(update(EventRecord).where(*scope).values(timestamp=EventRecord.timestamp))
    else:
        # Match the handoff lock order; persistence updates the channel after
        # the event is stored, including for reviewer replies.
        db.scalar(select(Channel.id).where(Channel.workspace_id == workspace.id,
                  Channel.name == target[len('channel/'):]).with_for_update())
    return db.scalar(select(EventRecord).where(*scope).with_for_update().execution_options(populate_existing=True))


def project(event, context):
    """Called after authorization and routing. Only the server writes repository_review."""
    from app.config import config
    if (not config.THREAD_COLLABORATION_ENABLED or not config.AUTOMATIC_REVIEW_HANDOFF_ENABLED
            or event.type != 'workspace.message.posted' or event.visibility != 'channel'
            or not event.target.startswith('channel/') or event.metadata.get('session_error')):
        return
    db, ws = context.extra['db'], context.extra['workspace']
    payload, meta = event.payload or {}, event.metadata
    if event.source.startswith('human:'):
        link = repository_link(payload.get('content'))
        agents = meta.get('target_agents') or []
        if (not link or len(agents) != 1 or agents[0] == '__no_response__'
                or payload.get('message_type', 'chat') != 'chat'):
            return
        channel = db.scalar(select(Channel).where(Channel.workspace_id == ws.id,
                            Channel.name == event.target[len('channel/'):]))
        if not channel or channel.service_id or channel.orchestration_mode == 'workflow' or channel.response_mode == 'passive':
            return
        from app.services.thread_collaboration import settings
        participants = {member.agent_name for member in channel.participants}
        roles = settings(db, ws.id, channel.name)
        if not any(name in participants and role.get('review_after') == agents[0] for name, role in roles.items()):
            return
        meta['repository_review'] = dict(request_id=event.id, url=link[0], kind=link[1],
            version=None, executor=agents[0], execution_message_id=None, reviewers=[],
            opinions=[], status='analyzing', sequence=0)
        return

    from app.mods.workspace_mod import _is_failure_report
    failure = _is_failure_report(event)
    if not failure and (payload.get('message_type', 'chat') != 'chat' or not str(payload.get('content') or '').strip()):
        return
    parent = linked_parent(db, ws, event)
    if parent is None:
        return
    root = lock_request(db, ws, event.target, parent.metadata_['repository_review']['request_id'])
    if not root or (root.metadata_ or {}).get('recalled') or not (root.metadata_ or {}).get('repository_review'):
        return
    state = dict(root.metadata_['repository_review'])
    sender = event.source.removeprefix('openagents:')
    if parent.id == root.id and state['executor'] == sender and state['status'] == 'analyzing':
        version = _version(state, meta.get('repository_snapshot'))
        reviewers = [name for name in (meta.get('target_agents') or [])
                     if name != '__no_response__' and name != sender]
        status = 'awaiting_review' if reviewers else 'unassigned'
        if failure or not version:
            status = 'failed' if failure else 'unversioned'
        state.update(execution_message_id=event.id, version=version, reviewers=reviewers, status=status)
        if state['kind'] == 'issue' and version and not failure:
            _bind_local_checkout(db, ws, sender, event, context, state)
    elif (parent.id == state['execution_message_id'] and sender in state['reviewers']
          and state['version'] and state['status'] in ('awaiting_review', 'failed')
          and not any(item['reviewer'] == sender for item in state['opinions'])):
        if failure:
            if sender in state.get('failed_reviewers', []):
                return
            state['failed_reviewers'] = [*state.get('failed_reviewers', []), sender]
            state['status'] = 'failed'
        else:
            body = payload['content']
            if not isinstance(body, str):
                return
            excerpt = body if len(body) <= 2000 else body[:1999] + '…'
            state['opinions'] = [*state['opinions'], dict(reviewer=sender, message_id=event.id,
                                                         content=excerpt, truncated=len(body) > 2000)]
            if sender in state.get('failed_reviewers', []):
                state['failed_reviewers'] = [name for name in state['failed_reviewers'] if name != sender]
            if len(state['opinions']) == len(state['reviewers']):
                state['status'] = 'reviewed'
            elif not state.get('failed_reviewers'):
                state['status'] = 'awaiting_review'
    else:
        return
    state['sequence'] += 1
    root.metadata_ = {**root.metadata_, 'repository_review': state}
    meta['repository_review'] = state
