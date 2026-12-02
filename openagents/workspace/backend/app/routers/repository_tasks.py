"""Human consent and single-use connector grants for local Issue implementations."""
from typing import Literal, Optional
import hmac
import uuid

from fastapi import APIRouter, Depends, Header
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.access import _role_for_email, resolve_machine_token
from app.database import get_db
from app.models import Channel, EventRecord, WorkspaceMember
from app.response import ResponseCode, json_response, success_response
from app.routers.network import _resolve_workspace
from app.routers.sharing import _get_channel, _load
from app.services import repository_tasks as tasks
from app.services.approvals import effective_rules
from app.services.repository_review import lock_request
from app.services.visibility import Principal, can_view_channel


router = APIRouter(prefix='/v1/repository-tasks', tags=['repository tasks'])


class Authorize(BaseModel):
    network: str
    channel: str
    request_id: str
    version: str = Field(pattern='^[a-f0-9]{64}$')


class Binding(BaseModel):
    network: str
    channel: str
    agent_name: str
    session_id: str = Field(min_length=1)
    trigger_id: str


class Claim(Binding):
    claim_nonce: Optional[uuid.UUID] = None


class Outcome(Binding):
    receipt_proof: Optional[str] = Field(default=None, pattern='^[a-f0-9]{64}$')
    status: Literal['completed', 'failed']
    summary: str = Field(min_length=1, max_length=2000)
    branch: Optional[str] = Field(default=None, max_length=255)
    commit_sha: Optional[str] = Field(default=None, pattern='^[a-f0-9]{40}$')


def review_permission(db, workspace, ch, viewer, root, *, classify, decision=None):
    review = tasks.original_review(root)
    feedback = tasks.reviewed_text(db, root, review) if review else None
    if not feedback:
        return 'A completed Issue review with its original messages is required', None, None
    viewer.role = _role_for_email(db, workspace, viewer.email)
    problem = tasks.authorization_problem(db, workspace, ch, viewer, review)
    if problem:
        return problem, None, None
    rules = effective_rules(db, str(workspace.id), ch.name)
    # The potentially remote classifier runs before the write lock. Once
    # locked, its decision is usable only for precisely the same inputs.
    inputs = (rules, viewer.email, viewer.role, review['executor'], review['url'],
              review['base_sha'], review['version'], feedback)
    if decision is not None:
        original_inputs, verdict = decision
        if inputs != original_inputs:
            return 'Review or approval conditions changed during authorization', None, None
    else:
        verdict = tasks.policy_problem(rules, viewer, review, feedback, classify=classify)
    return verdict, feedback, (inputs, verdict)


def review_access(db, network, channel, request_id, bearer, *, version=None):
    if not bearer or not bearer.lower().startswith('bearer '):
        return json_response(ResponseCode.UNAUTHORIZED, 'Sign in to access a repository task')
    ctx, error = _load(db, network, None, bearer)
    if error:
        return error
    if ctx.viewer.kind != 'human' or not ctx.viewer.email or not ctx.role:
        return json_response(ResponseCode.FORBIDDEN, 'A workspace membership is required')
    ch = _get_channel(db, ctx, channel)
    if not ch or not can_view_channel(db, ctx.wid, ctx.viewer, ch):
        return json_response(ResponseCode.NOT_FOUND, 'Thread not found')
    target = 'channel/' + channel
    creating = version is not None
    root = db.scalar(select(EventRecord).where(EventRecord.network_id == ctx.wid,
        EventRecord.target == target, EventRecord.id == request_id,
        EventRecord.type == tasks.MESSAGE, EventRecord.visibility == 'channel'))
    review = tasks.original_review(root)
    if not review:
        return json_response(ResponseCode.NOT_FOUND, 'Original Issue review not found')
    if creating and version != review.get('version'):
        return json_response(ResponseCode.CONFLICT, 'The reviewed Issue version does not match')
    task = review.get('write_task')
    if task and not creating:
        return success_response(dict(can_authorize=False, base_sha=task['base_sha'], task=tasks.public_task(task)))
    problem, _, decision = review_permission(db, ctx.workspace, ch, ctx.viewer, root, classify=creating)
    if creating:
        if problem:
            return json_response(ResponseCode.FORBIDDEN, problem)
        db.expire_all()
        root = lock_request(db, ctx.workspace, target, request_id)
        problem, feedback, _ = review_permission(db, ctx.workspace, ch, ctx.viewer, root, classify=False, decision=decision)
        if problem:
            return json_response(ResponseCode.FORBIDDEN, problem)
        review = tasks.original_review(root)
        task = review.get('write_task')
        if not task:
            member = db.get(WorkspaceMember, (ctx.wid, review['executor']))
            timestamp = tasks.now_ms()
            task = dict(id=str(uuid.uuid4()), request_id=root.id, trigger_id=str(uuid.uuid4()),
                network=ctx.wid, channel=channel, agent_name=member.agent_name, issue_url=review['url'],
                version=version, base_sha=review['base_sha'], authorized_by=ctx.viewer.email,
                session_binding=tasks.credential_digest(member.session_id), review_digest=tasks.review_digest(feedback),
                status='authorized',
                authorized_at=timestamp, expires_at=timestamp + tasks.CLAIM_WINDOW_MS,
                branch=None, commit_sha=None, summary=None)
            tasks.save_task(root, task)
            event = tasks.chat_message(db, root, ch, 'human:' + ctx.viewer.email,
                f"已授权 {member.agent_name} 本地实现 {review['url']}。",
                {'target_agents': [member.agent_name], 'repository_task_id': task['id'],
                 'repository_request_id': root.id}, task['trigger_id'])
            tasks.commit_message(db, event)
    return success_response(dict(can_authorize=not task and not problem, base_sha=review.get('base_sha'),
                                 task=tasks.public_task(task)))


@router.get('/from-review')
def get_task(network: str, channel: str, request_id: str, authorization: Optional[str] = Header(None),
             db: Session = Depends(get_db, scope='function')):
    return review_access(db, network, channel, request_id, authorization)


@router.post('/from-review')
def authorize(body: Authorize, authorization: Optional[str] = Header(None),
              db: Session = Depends(get_db, scope='function')):
    return review_access(db, body.network, body.channel, body.request_id, authorization, version=body.version)


def connector_action(db, task_id, body, token, *, finishing):
    workspace, node = resolve_machine_token(db, token)
    if not node or workspace != _resolve_workspace(db, body.network):
        return json_response(ResponseCode.FORBIDDEN, 'A paired device credential for this workspace is required')
    node_id = node.id
    target = 'channel/' + body.channel
    command = db.get(EventRecord, body.trigger_id)
    if (not command or command.network_id != workspace.id or command.target != target
            or command.type != tasks.MESSAGE or command.visibility != 'channel'
            or (command.metadata_ or {}).get('repository_task_id') != task_id
            or not isinstance((command.metadata_ or {}).get('repository_request_id'), str)):
        return json_response(ResponseCode.NOT_FOUND, 'Repository task not found')
    request_id = command.metadata_['repository_request_id']
    root = lock_request(db, workspace, target, request_id) if finishing else db.get(EventRecord, request_id)
    member = db.get(WorkspaceMember, (workspace.id, body.agent_name))
    if (not member or member.status == 'removed' or node.id != member.node_id
            or not member.session_id or (not finishing and member.session_id != body.session_id)):
        return json_response(ResponseCode.FORBIDDEN, 'The device or executor session has changed')
    ch = db.scalar(select(Channel).where(Channel.workspace_id == workspace.id, Channel.name == body.channel))
    review = (root.metadata_ or {}).get('repository_review') if root else None
    task = (review or {}).get('write_task')
    if (not ch or not root or root.network_id != workspace.id or root.target != target or not task
            or task['id'] != task_id or task['trigger_id'] != body.trigger_id
            or task['agent_name'] != body.agent_name or review.get('executor_node_id') != str(node.id)):
        return json_response(ResponseCode.FORBIDDEN, 'This grant does not belong to this executor')
    if finishing and body.receipt_proof is not None:
        credential, expected = body.receipt_proof, task.get('receipt_digest', '')
    else:
        credential, expected = body.session_id, task['session_binding']
    if not hmac.compare_digest(tasks.credential_digest(credential), expected):
        return json_response(ResponseCode.FORBIDDEN, 'The grant credential does not match')

    if finishing:
        # Reconnects can settle with a task-scoped proof and a new live session.
        if ((member.owner_email or '').strip().lower() != task['authorized_by']
                or (node.owner_email or '').strip().lower() != task['authorized_by']):
            return json_response(ResponseCode.FORBIDDEN, 'The executor or device owner has changed')
        if not task.get('claimed_at'):
            return json_response(ResponseCode.CONFLICT, 'The task has not been claimed')
        if member.session_id != body.session_id:
            return json_response(ResponseCode.UNAUTHORIZED, 'session_revoked: another client is now running as this agent')
        if not body.summary.strip() or (body.status == 'completed' and not (body.branch and body.commit_sha)):
            return json_response(ResponseCode.BAD_REQUEST, 'Include a summary and the completed branch and commit')
        expected_branch = f"codex/issue-{task['issue_url'].rsplit('/', 1)[1]}-{task_id}"
        if (body.branch is not None and body.branch != expected_branch) or (body.commit_sha and not body.branch):
            return json_response(ResponseCode.BAD_REQUEST, 'The reported branch must belong to this task')
        outcome = dict(status=body.status, summary=body.summary.strip(), branch=body.branch, commit_sha=body.commit_sha)
        if task['status'] != 'running':
            if all(task.get(key) == value for key, value in outcome.items()):
                return success_response(tasks.public_task(task))
            return json_response(ResponseCode.CONFLICT, 'The task is not running')
        # A late receipt is still evidence from the original claimant. Never re-dispatch a timed-out task.
        task = tasks.finish(db, root, ch, task, **outcome)
        return success_response(tasks.public_task(task))

    nonce_digest = tasks.credential_digest(str(body.claim_nonce)) if body.claim_nonce else None
    if not tasks.claim_available(task, nonce_digest):
        return json_response(ResponseCode.CONFLICT, 'The grant was already claimed or expired')
    email = task['authorized_by']
    viewer = Principal('human', email=email, workspace_id=str(workspace.id))
    problem, _, decision = review_permission(db, workspace, ch, viewer, root, classify=True)
    db.expire_all()
    root = lock_request(db, workspace, target, request_id)
    if not root or not (root.metadata_ or {}).get('repository_review', {}).get('write_task'):
        return json_response(ResponseCode.CONFLICT, 'The original authorization was withdrawn')
    task = root.metadata_['repository_review']['write_task']
    if task['id'] != task_id or not tasks.claim_available(task, nonce_digest):
        return json_response(ResponseCode.CONFLICT, 'The grant was already claimed or expired')
    _, current_node = resolve_machine_token(db, token)
    member = db.get(WorkspaceMember, (workspace.id, body.agent_name), populate_existing=True)
    if (not current_node or current_node.id != node_id or not member or member.node_id != node_id
            or member.status == 'removed' or member.session_id != body.session_id):
        return json_response(ResponseCode.FORBIDDEN, 'The device or executor session has changed')
    if not problem:
        problem, feedback, _ = review_permission(db, workspace, ch, viewer, root, classify=False, decision=decision)
        if not problem and task.get('review_digest') and tasks.review_digest(feedback) != task['review_digest']:
            problem = 'The approved review text has changed'
    if problem or (command.metadata_ or {}).get('recalled'):
        detail = problem or 'The authorization was withdrawn'
        if task['status'] == 'authorized':
            tasks.finish(db, root, ch, task, 'failed', detail)
        return json_response(ResponseCode.FORBIDDEN, detail)
    if task['status'] == 'running':
        # Only the caller recovering a lost response can prove this nonce. Do
        # not restart the task, extend its lease, or accept another instance.
        return success_response({**tasks.public_task(task), **feedback})
    timestamp = tasks.now_ms()
    task = {**task, 'status': 'running', 'claimed_at': timestamp, 'expires_at': timestamp + tasks.RUN_WINDOW_MS,
            'receipt_digest': tasks.receipt_digest(body.session_id, task_id)}
    if nonce_digest:
        task.update(claim_nonce_digest=nonce_digest, review_digest=tasks.review_digest(feedback))
    tasks.save_task(root, task)
    db.commit()
    return success_response({**tasks.public_task(task), **feedback})


@router.post('/{task_id}/claim')
def claim(task_id: str, body: Claim, x_workspace_token: Optional[str] = Header(None),
          db: Session = Depends(get_db, scope='function')):
    return connector_action(db, task_id, body, x_workspace_token, finishing=False)


@router.post('/{task_id}/finish')
def finish(task_id: str, body: Outcome, x_workspace_token: Optional[str] = Header(None),
           db: Session = Depends(get_db, scope='function')):
    return connector_action(db, task_id, body, x_workspace_token, finishing=True)
