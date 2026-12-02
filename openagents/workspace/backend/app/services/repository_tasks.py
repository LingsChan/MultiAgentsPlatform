"""Local Issue work is authorized once on the original server-projected review."""
import hashlib
import hmac
import json
import time
import uuid

from sqlalchemy import select

from app import cache
from app.access import role_at_least
from app.config import config
from app.models import ChannelMember, EventRecord, Node, WorkspaceMember
from app.services.approvals import evaluate_policy, role_can_resolve
from app.services.repository_review import repository_link
from app.services.thread_agent_requests import request_access
from app.services.visibility import can_view_channel, channel_participant_emails


CLAIM_WINDOW_MS = 15 * 60 * 1000
CLAIM_RESPONSE_RETRY_MS = 2 * 60 * 1000
RUN_WINDOW_MS = 60 * 60 * 1000
MESSAGE = 'workspace.message.posted'


def now_ms():
    return time.time_ns() // 1_000_000


def credential_digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def receipt_digest(session_id, task_id):
    proof = hmac.new(session_id.encode(), task_id.encode(), hashlib.sha256).hexdigest()
    return credential_digest(proof)


def review_digest(feedback):
    return credential_digest(json.dumps(feedback, sort_keys=True, separators=(',', ':')))


def claim_available(task, nonce_digest):
    now = now_ms()
    if now >= task['expires_at']:
        return False
    if task['status'] == 'authorized':
        return True
    return (task['status'] == 'running' and nonce_digest is not None
            and hmac.compare_digest(task.get('claim_nonce_digest', ''), nonce_digest)
            and now < task['claimed_at'] + CLAIM_RESPONSE_RETRY_MS)


def original_review(root):
    if root is None:
        return None
    meta = root.metadata_ or {}
    review = meta.get('repository_review') or {}
    link = repository_link((root.payload or {}).get('content'))
    if (meta.get('recalled') or not root.source.startswith('human:')
            or root.source != f"human:{meta.get('acting_for')}"
            or root.id != review.get('request_id') or review.get('kind') != 'issue'
            or not link or link != (review.get('url'), 'issue')):
        return None
    return review


def reviewed_text(db, root, review):
    """Resolve only the stored reply chain, including any subsequent recalls."""
    if review.get('status') != 'reviewed' or not review.get('version'):
        return None
    opinions = review.get('opinions') or []
    if not opinions or {op['reviewer'] for op in opinions} != set(review.get('reviewers') or []):
        return None
    rows = db.scalars(select(EventRecord).where(
        EventRecord.id.in_([review['execution_message_id'], *(op['message_id'] for op in opinions)]),
        EventRecord.network_id == root.network_id, EventRecord.target == root.target,
        EventRecord.type == MESSAGE, EventRecord.visibility == 'channel')).all()
    by_id = {row.id: row for row in rows}

    def content(message_id, agent, parent):
        row = by_id.get(message_id)
        if not row or row.source != 'openagents:' + agent:
            return None
        meta = row.metadata_ or {}
        value = (row.payload or {}).get('content')
        if meta.get('recalled') or meta.get('in_reply_to') != parent or not isinstance(value, str):
            return None
        return value if value.strip() else None

    execution_id = review['execution_message_id']
    plan = content(execution_id, review['executor'], root.id)
    feedback = [content(op['message_id'], op['reviewer'], execution_id) for op in opinions]
    if not plan or not all(feedback):
        return None
    return {'reviewed_plan': plan, 'review_opinions': feedback}


def authorization_problem(db, workspace, channel, viewer, review):
    if not config.THREAD_COLLABORATION_ENABLED or not config.AUTOMATIC_REVIEW_HANDOFF_ENABLED:
        return 'Thread collaboration is disabled'
    if not review.get('base_sha') or not review.get('executor_node_id'):
        return 'The executor did not bind a paired checkout to this review'
    wid = str(workspace.id)
    member = db.get(WorkspaceMember, (wid, review['executor']))
    node = db.get(Node, review['executor_node_id'])
    if (not role_at_least(viewer.role, 'member') or not can_view_channel(db, wid, viewer, channel)
            or viewer.email not in channel_participant_emails(db, channel)
            or not member or member.status == 'removed' or not member.session_id
            or (member.owner_email or '').strip().lower() != viewer.email
            or not node or (node.owner_email or '').strip().lower() != viewer.email
            or str(member.node_id) != review['executor_node_id']
            or not db.get(ChannelMember, (channel.id, member.agent_name))
            or request_access(db, wid, channel, member, viewer.email) != 'yes'):
        return 'The executor owner needs write access and participation in this thread'
    if (channel.status != 'active' or channel.service_id or channel.orchestration_mode == 'workflow'
            or channel.response_mode == 'passive'):
        return 'This thread does not accept local repository work'
    return None


def policy_problem(rules, viewer, review, feedback, *, classify):
    baseline = next((r for r in rules if r['kind'] == 'repo_write'),
                    next((r for r in rules if r['kind'] == 'other'), None))
    applicable = []
    if baseline:
        if baseline['policy'] == 'member':
            if (baseline.get('approver_email') or '').strip().lower() != viewer.email:
                return 'This repository write requires another named approver'
            # This person satisfies the named baseline. Additional conditions
            # still apply, including a block or a second named approver.
            baseline = {**baseline, 'policy': 'any'}
        applicable.append(baseline)
    if classify:
        for rule in rules:
            if rule['kind'].startswith('custom:'):
                # A malformed historical named rule has no person who can satisfy it.
                if rule['policy'] == 'member' and not (rule.get('approver_email') or '').strip():
                    rule = {**rule, 'policy': 'block'}
                applicable.append(rule)
    requirements = {}
    action = f"Implement only the reviewed plan and review opinions for {review['url']} on a new local Git branch and record a local commit"
    details = json.dumps({'executor': review['executor'], 'base_sha': review['base_sha'],
                          'issue_version': review['version'], **feedback}, ensure_ascii=False)
    policy, _ = evaluate_policy(applicable, 'repo_write', action, details, requirements=requirements)
    if policy == 'block':
        return 'Repository writes are blocked by approval policy'
    if any(email != viewer.email for email in requirements.get('members', [])):
        return 'This repository write requires additional named approvers'
    if not role_can_resolve(viewer.role, policy) or not role_can_resolve(viewer.role, requirements.get('role_required')):
        return 'The repository write policy requires a higher workspace role'
    return None


def save_task(root, task):
    review = root.metadata_['repository_review']
    root.metadata_ = {**root.metadata_, 'repository_review': {
        **review, 'sequence': review['sequence'] + 1, 'write_task': task}}


def public_task(task):
    if not task:
        return None
    private = ('session_binding', 'receipt_digest', 'claim_nonce_digest', 'review_digest')
    result = {key: value for key, value in task.items() if key not in private}
    if result['status'] in ('authorized', 'running') and now_ms() >= result['expires_at']:
        pending = result['status'] == 'authorized'
        result.update(status='expired', summary='等待执行者领取超时。' if pending else '执行者未按时回报，实际结果未知。')
    return result


def chat_message(db, root, channel, source, content, metadata, event_id=None):
    event = EventRecord(id=event_id or str(uuid.uuid4()), network_id=root.network_id,
        type=MESSAGE, target=root.target, visibility='channel', timestamp=now_ms(), source=source,
        payload={'message_type': 'chat', 'content': content}, metadata_=metadata)
    db.add(event)
    channel.last_event_at = max(channel.last_event_at or 0, event.timestamp)
    return event


def commit_message(db, event):
    from app.routers.events import _invalidate_poll_cache
    wid = str(event.network_id)
    snapshot = dict(id=event.id, type=event.type, target=event.target, source=event.source, network=wid,
                    timestamp=event.timestamp, visibility=event.visibility, payload=event.payload, metadata=event.metadata_)
    db.commit()
    _invalidate_poll_cache(wid, MESSAGE)
    cache.publish_event(f'ws:{wid}:events', json.dumps(snapshot, ensure_ascii=False).encode())


def finish(db, root, channel, task, status, summary, branch=None, commit_sha=None):
    result = {**task, 'status': status, 'summary': summary, 'branch': branch,
              'commit_sha': commit_sha, 'finished_at': now_ms()}
    save_task(root, result)
    text = ('本地实现已完成。' if status == 'completed' else '本地实现失败。') + summary
    if branch:
        text += f'\n{branch}' + (f' · {commit_sha[:12]}' if commit_sha else '')
    event = chat_message(db, root, channel, 'system:repository-task', text,
                         {'target_agents': ['__no_response__'], 'in_reply_to': root.id})
    commit_message(db, event)
    return result
