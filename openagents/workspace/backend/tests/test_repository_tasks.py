"""End-to-end authorization and single delivery of local Issue work."""
import pytest

from app.models import EventRecord, Node, WorkspaceMember
from app.services import repository_tasks
from app.services.approvals import set_rules
from tests.test_thread_collaboration import enabled, no_push, people, private_agent, review_thread, _agent_reply
from tests.test_visibility import _post, _bearer


URL = 'https://github.com/team/repo/issues/42'
VERSION = 'a' * 64
BASE = 'b' * 40
ENDPOINT = '/v1/repository-tasks/from-review'
PAIRED = {'X-Workspace-Token': 'paired-token'}


@pytest.fixture
def review(client, workspace, db, review_thread):
    wid = workspace['id']
    node = Node(workspace_id=wid, owner_email='mia@acme.test', node_key='laptop', token=PAIRED['X-Workspace-Token'])
    db.add(node)
    db.flush()
    db.get(WorkspaceMember, (wid, 'agent-alpha')).node_id = node.id
    db.commit()

    def make(*, paired=True, base=BASE, reviewed=True, url=URL, version=VERSION, human=True):
        request = _post(client, workspace, channel='settings-test', by='mia@acme.test', content=url,
                        headers=_bearer('mia', workspace) if human else {'X-Workspace-Token': workspace['token']})
        request_id = request.json()['data']['id']
        response = client.post('/v1/events', headers=PAIRED if paired else {'X-Workspace-Token': workspace['token']},
            json=dict(network=wid, type='workspace.message.posted', source='openagents:agent-alpha',
                target='channel/settings-test', payload={'content': 'Executor plan', 'message_type': 'chat'},
                metadata={'in_reply_to': request_id, 'session_id': 'writer-session', 'repository_snapshot': {
                    'kind': 'issue' if '/issues/' in url else 'pr', 'url': url, 'version': version, 'base_sha': base}}))
        assert response.status_code == 200, response.text
        if reviewed:
            _agent_reply(client, workspace, 'reviewer', response.json()['data']['id'], 'Review notes')
        return dict(network=wid, channel='settings-test', request_id=request_id)
    return make


def authorize(client, ws, params):
    r = client.post(ENDPOINT, json={**params, 'version': VERSION}, headers=_bearer('mia', ws))
    assert r.status_code == 200, r.text
    return r.json()['data']['task']


def binding(task):
    return {key: task[key] for key in ('network', 'channel', 'trigger_id', 'agent_name')} | {'session_id': 'writer-session'}


def receipt_proof(task):
    import hmac
    return hmac.digest(b'writer-session', task['id'].encode(), 'sha256').hex()


def send(client, task, action, headers=None, **extra):
    return client.post(f"/v1/repository-tasks/{task['id']}/{action}",
                       json={**binding(task), **extra}, headers=headers or PAIRED)


def test_one_command_one_claim_and_idempotent_result(client, workspace, review, db):
    params = review()
    def read(user='mia'):
        r = client.get(ENDPOINT, params=params, headers=_bearer(user, workspace))
        assert r.status_code == 200, r.text
        return r.json()['data']
    assert read() == {'can_authorize': True, 'base_sha': BASE, 'task': None}
    assert read('vic')['can_authorize'] is False
    for headers in (_bearer('vic', workspace), _bearer('adam', workspace), {'X-Workspace-Token': workspace['token']}, PAIRED):
        denied = client.post(ENDPOINT, headers=headers, json={**params, 'version': VERSION})
        assert denied.status_code in (401, 403), denied.text
    assert client.post(ENDPOINT, headers=_bearer('mia', workspace),
                       json={**params, 'version': 'f' * 64}).status_code == 409
    task = authorize(client, workspace, params)
    assert authorize(client, workspace, params)['id'] == task['id']
    assert task['status'] == 'authorized' and task['version'] == VERSION
    command = db.get(EventRecord, task['trigger_id'])
    assert command.metadata_['target_agents'] == ['agent-alpha'] and command.metadata_['repository_task_id'] == task['id']
    for name, expected in [('agent-alpha', True), ('reviewer', False)]:
        poll = client.get('/v1/events', headers=PAIRED, params={'network':workspace['id'], 'type':'workspace.message.posted',
                                                             'target_agents':name, 'member':name})
        assert poll.status_code == 200, poll.text
        assert (command.id in {e['id'] for e in poll.json()['data']['events']}) == expected
    # Even if a member sees both the emitted command and the conformance session id,
    # they still cannot claim it with a shared token, another node, or another trigger.
    db.add(Node(workspace_id=workspace['id'], node_key='other', token='unrelated-token'))
    db.commit()
    for headers in ({'X-Workspace-Token': workspace['token']}, {'X-Workspace-Token': 'unrelated-token'}, _bearer('mia')):
        assert send(client, task, 'claim', headers).status_code == 403
    for fields in ({'session_id': 'rotated'}, {'agent_name': 'reviewer'}, {'trigger_id': params['request_id']},
                   {'network': 'another'}, {'channel': 'another-thread'}):
        assert send(client, task, 'claim', **fields).status_code in (403, 404)
    r = send(client, task, 'claim')
    assert r.status_code == 200, r.text
    grant = r.json()['data']
    assert grant['base_sha'] == BASE and grant['reviewed_plan'] == 'Executor plan' and grant['review_opinions'] == ['Review notes']
    assert send(client, task, 'claim').status_code == 409 and read()['task']['status'] == 'running'
    report = dict(status='completed', branch='codex/issue-42-' + task['id'], commit_sha='1' * 40, summary='Done')
    assert send(client, task, 'finish', **{**report, 'branch': 'main'}).status_code == 400
    for _ in range(2):
        response = send(client, task, 'finish', **report)
        assert response.status_code == 200, response.text
    assert read()['task']['commit_sha'] == report['commit_sha']
    assert db.query(EventRecord).filter_by(network_id=workspace['id'], source='system:repository-task').count() == 1
    assert send(client, task, 'finish', **{**report, 'summary': 'Different'}).status_code == 409
    assert authorize(client, workspace, params)['status'] == 'completed'


@pytest.mark.parametrize('settings', [{'paired': False}, {'base': None}, {'base': 'HEAD'}, {'reviewed': False},
                                       {'human': False}, {'url': URL.replace('issues', 'pull'), 'version': 'a' * 40}])
def test_missing_review_and_unattested_checkout_cannot_grant(client, workspace, review, settings):
    params = review(**settings)
    response = client.post(ENDPOINT, json={**params, 'version': VERSION}, headers=_bearer('mia', workspace))
    assert response.status_code in (403, 404, 409), response.text
    assert client.get(ENDPOINT, params={**params, 'channel': 'elsewhere'}, headers=_bearer('mia', workspace)).status_code == 404


@pytest.mark.parametrize('kind,policy', [('repo_write', 'block'), ('repo_write', 'admin'), ('other', 'block'),
                                          ('custom:sensitive', 'owner'), ('repo_write', 'member')])
def test_approval_policy_rechecked_when_claimed(client, workspace, db, review, kind, policy):
    params = review()
    task = authorize(client, workspace, params)
    set_rules(db, workspace['id'], '*', [{'kind': kind, 'policy': policy, 'description': 'Sensitive change'}], 'mia')
    db.commit()
    assert client.post(ENDPOINT, json={**params, 'version': VERSION}, headers=_bearer('mia', workspace)).status_code == 403
    response = send(client, task, 'claim')
    assert response.status_code == 403, response.text
    data = client.get(ENDPOINT, params=params, headers=_bearer('mia', workspace)).json()['data']
    assert data['task']['status'] == 'failed' and data['task']['summary']


@pytest.mark.parametrize('rules,match,allowed', [
    ([('repo_write', 'member', 'mia')], 'match', True),
    ([('other', 'member', 'vic')], 'match', False),
    ([('custom:one', 'member', 'mia')], 'match', True),
    ([('custom:one', 'member', 'mia'), ('custom:two', 'member', 'vic')], 'match', False),
    ([('custom:one', 'member', 'mia'), ('custom:two', 'admin', None)], 'match', False),
    ([('repo_write', 'member', 'mia'), ('custom:one', 'block', None)], 'match', False),
    ([('custom:one', 'any', None)], 'uncertain', True),
    ([('custom:one', 'block', None)], 'uncertain', False),
    ([('custom:one', 'block', None)], 'no_match', True),
])
def test_only_applicable_and_satisfied_rules_allow_implementation(client, workspace, db, review, monkeypatch,
                                                                  rules, match, allowed):
    calls = []
    def classify(conditions, action, details):
        calls.append(action)
        assert URL in action and BASE in details and 'Executor plan' in details
        return {rule['kind']: match for rule in conditions}
    monkeypatch.setattr('app.services.approvals._match_custom_rules', classify)
    params = review()
    set_rules(db, workspace['id'], '*', [
        {'kind': kind, 'policy': policy, 'description': 'Scope condition',
         'approver_email': name and name + '@acme.test'} for kind, policy, name in rules], 'mia')
    db.commit()
    read = client.get(ENDPOINT, params=params, headers=_bearer('mia', workspace))
    assert read.status_code == 200 and not calls
    response = client.post(ENDPOINT, json={**params, 'version': VERSION}, headers=_bearer('mia', workspace))
    assert response.status_code == (200 if allowed else 403), response.text
    if allowed:
        assert send(client, response.json()['data']['task'], 'claim').status_code == 200
    if any(k.startswith('custom:') for k, _, _ in rules):
        assert len(calls) == (2 if allowed else 1)


@pytest.mark.parametrize('terminal', [False, True])
def test_lost_claim_response_can_only_be_recovered_by_same_attempt(client, workspace, db, review, monkeypatch, terminal):
    import uuid
    params = review()
    task = authorize(client, workspace, params)
    nonce = str(uuid.uuid4())
    result = send(client, task, 'claim', claim_nonce=nonce)
    assert result.status_code == 200, result.text
    # The original HTTP response may have been lost in transit after its commit.
    recovered = send(client, task, 'claim', claim_nonce=nonce)
    assert recovered.status_code == 200 and recovered.json() == result.json()
    root = db.get(EventRecord, task['request_id'])
    saved = root.metadata_['repository_review']['write_task']
    assert nonce not in repr(saved) and saved['claim_nonce_digest'] not in recovered.text
    query = client.get(ENDPOINT, params=params, headers=_bearer('mia', workspace))
    assert nonce not in query.text and saved['claim_nonce_digest'] not in query.text
    assert send(client, task, 'claim').status_code == 409
    assert send(client, task, 'claim', claim_nonce=str(uuid.uuid4())).status_code == 409
    if terminal:
        assert send(client, task, 'finish', status='failed', summary='Stopped').status_code == 200
    else:
        monkeypatch.setattr(repository_tasks, 'now_ms', lambda: saved['claimed_at'] + repository_tasks.CLAIM_RESPONSE_RETRY_MS)
    assert send(client, task, 'claim', claim_nonce=nonce).status_code == 409


def test_new_nonce_does_not_upgrade_legacy_claim(client, workspace, review):
    import uuid
    task = authorize(client, workspace, review())
    assert send(client, task, 'claim').status_code == 200
    assert send(client, task, 'claim', claim_nonce=str(uuid.uuid4())).status_code == 409


@pytest.mark.parametrize('claimed', [False, True])
def test_review_change_cannot_expand_existing_grant(client, workspace, db, review, claimed):
    import uuid
    params = review()
    task = authorize(client, workspace, params)
    nonce = str(uuid.uuid4())
    if claimed:
        assert send(client, task, 'claim', claim_nonce=nonce).status_code == 200
    root = db.get(EventRecord, task['request_id'])
    row = db.get(EventRecord, root.metadata_['repository_review']['execution_message_id'])
    row.payload = {**row.payload, 'content': 'A different plan'}
    db.commit()
    assert send(client, task, 'claim', claim_nonce=nonce).status_code == 403
    read = client.get(ENDPOINT, params=params, headers=_bearer('mia', workspace)).json()['data']
    assert read['task']['status'] == ('running' if claimed else 'failed')


@pytest.mark.parametrize('change', ['session_id', 'owner_email'])
def test_replaced_executor_cannot_use_authorization(client, workspace, db, review, change):
    task = authorize(client, workspace, review())
    member = db.get(WorkspaceMember, (workspace['id'], 'agent-alpha'))
    setattr(member, change, 'replacement')
    db.commit()
    assert send(client, task, 'claim').status_code == 403
    assert send(client, task, 'claim', session_id='replacement').status_code == 403


def test_receipt_survives_reconnect_but_stays_bound_to_claimant(client, workspace, db, review):
    params = review()
    task = authorize(client, workspace, params)
    proof = receipt_proof(task)
    claimed = send(client, task, 'claim')
    assert claimed.status_code == 200 and 'receipt_digest' not in claimed.json()['data']
    second = authorize(client, workspace, review())
    assert send(client, second, 'claim').status_code == 200
    member = db.get(WorkspaceMember, (workspace['id'], 'agent-alpha'))
    member.session_id = 'reconnected'
    db.commit()
    report = dict(status='completed', branch='codex/issue-42-' + task['id'], commit_sha='c' * 40, summary='Finished offline')
    assert send(client, task, 'claim').status_code == 403
    assert send(client, task, 'claim', session_id='reconnected', receipt_proof=proof).status_code == 403
    assert send(client, task, 'finish', session_id='reconnected', **report).status_code == 403
    stale = send(client, task, 'finish', receipt_proof=proof, **report)
    assert stale.status_code == 401 and stale.json()['message'].startswith('session_revoked:')
    assert send(client, task, 'finish', receipt_proof=receipt_proof(second), **report).status_code == 403
    assert send(client, task, 'finish', session_id='reconnected', receipt_proof=receipt_proof(second), **report).status_code == 403
    root = db.get(EventRecord, task['request_id'])
    saved_digest = root.metadata_['repository_review']['write_task']['receipt_digest']
    assert saved_digest != proof
    assert send(client, task, 'finish', session_id='reconnected', receipt_proof=saved_digest, **report).status_code == 403
    for _ in range(2):
        assert send(client, task, 'finish', session_id='reconnected', receipt_proof=proof, **report).status_code == 200
    public = client.get(ENDPOINT, params=params, headers=_bearer('mia', workspace)).json()['data']['task']
    assert 'receipt_digest' not in public and 'session_binding' not in public
    assert db.query(EventRecord).filter_by(network_id=workspace['id'], source='system:repository-task').count() == 1


@pytest.mark.parametrize('changed', ['agent_owner', 'device_owner', 'device', 'removed'])
def test_receipt_refuses_reassigned_executor_after_reconnect(client, workspace, db, review, changed):
    task = authorize(client, workspace, review())
    assert send(client, task, 'claim').status_code == 200
    member = db.get(WorkspaceMember, (workspace['id'], 'agent-alpha'))
    member.session_id = 'reconnected'
    headers = PAIRED
    if changed == 'agent_owner':
        member.owner_email = 'vic@acme.test'
    elif changed == 'device_owner':
        db.get(Node, member.node_id).owner_email = 'vic@acme.test'
    elif changed == 'device':
        node = Node(workspace_id=workspace['id'], owner_email=member.owner_email, node_key='new-device', token='new-token')
        db.add(node)
        db.flush()
        member.node_id = node.id
        headers = {'X-Workspace-Token': 'new-token'}
    else:
        member.status = 'removed'
    db.commit()
    for session in ('reconnected', 'writer-session'):
        refusal = send(client, task, 'finish', headers, session_id=session, receipt_proof=receipt_proof(task),
                       status='failed', summary='Late receipt')
        assert refusal.status_code == 403 and 'session_revoked' not in refusal.json()['message']


def test_policy_and_connector_receive_identical_review_scope(client, workspace, db, review, monkeypatch):
    import json
    params = review()
    root = db.get(EventRecord, params['request_id'])
    state = root.metadata_['repository_review']
    plan = 'Plan' * 4000 + '\nDo not change the API.\n'
    opinions = ['Review' * 550 + '\nKeep the existing migration.']
    for message_id, content in [(state['execution_message_id'], plan), (state['opinions'][0]['message_id'], opinions[0])]:
        event = db.get(EventRecord, message_id)
        event.payload = {**event.payload, 'content': content}
    # The chat projection stores excerpts; original messages carry the full scope.
    records = list(state['opinions'])
    for index in range(2, 19):
        reviewer = f'agent-{index}'
        body = f'  Reviewer {index} requires its regression test.\n'
        opinions.append(body)
        message_id = 'review-message-' + str(index)
        db.add(EventRecord(id=message_id, type=root.type, network_id=root.network_id, source='openagents:' + reviewer,
            target=root.target, visibility='channel', timestamp=root.timestamp + index,
            payload={'content': body}, metadata_={'in_reply_to': state['execution_message_id']}))
        records.append({'reviewer': reviewer, 'message_id': message_id, 'content': body})
    root.metadata_ = {**root.metadata_, 'repository_review': {
        **state, 'reviewers': [r['reviewer'] for r in records], 'opinions': records}}
    set_rules(db, workspace['id'], '*', [{'kind':'custom:scope', 'policy':'any', 'description':'Local change'}], 'mia')
    db.commit()
    classified = []
    def classify(conditions, action, details):
        classified.append(json.loads(details))
        return {r['kind']: 'match' for r in conditions}
    monkeypatch.setattr('app.services.approvals._match_custom_rules', classify)
    task = authorize(client, workspace, params)
    grant = send(client, task, 'claim').json()['data']
    assert len(classified) == 2
    for inputs in classified:
        assert inputs['reviewed_plan'] == grant['reviewed_plan'] == plan
        assert inputs['review_opinions'] == grant['review_opinions'] == opinions


def test_revoked_role_and_hidden_thread_are_rechecked(client, workspace, db, review):
    from app.models import Channel, ChannelHumanMember, User, WorkspaceMembership
    params = review()
    task = authorize(client, workspace, params)
    user = db.query(User).filter_by(email='mia@acme.test').one()
    db.query(WorkspaceMembership).filter_by(workspace_id=workspace['id'], user_id=user.id).one().role = 'viewer'
    ch = db.query(Channel).filter_by(workspace_id=workspace['id'], name='settings-test').one()
    ch.visibility = 'private'
    db.delete(db.get(ChannelHumanMember, (ch.id, 'vic@acme.test')))
    db.commit()
    hidden = client.get(ENDPOINT, params=params, headers=_bearer('vic', workspace))
    assert hidden.status_code == 404, hidden.text
    assert send(client, task, 'claim').status_code == 403


def test_fork_and_forged_trigger_cannot_run_original_task(client, workspace, db, review):
    params = review()
    task = authorize(client, workspace, params)
    forged = client.post('/v1/events', headers=_bearer('mia', workspace), json={
        'network': workspace['id'], 'type': 'workspace.message.posted', 'source': 'human:user',
        'target': 'channel/settings-test', 'payload': {'content': 'Other message'},
        'metadata': {'repository_task_id': task['id'], 'repository_request_id': task['request_id']}})
    assert forged.status_code == 200
    event = forged.json()['data']
    assert 'repository_task_id' not in event['metadata']
    assert send(client, task, 'claim', trigger_id=event['id']).status_code == 404
    fork = client.post('/v1/channels/settings-test/fork', json={'network': workspace['id']}, headers=_bearer('mia', workspace))
    assert fork.status_code == 200, fork.text
    fork_name = fork.json()['data']['name']
    rows = db.query(EventRecord).filter_by(network_id=workspace['id'], target='channel/' + fork_name).all()
    copied = {r.metadata_['forked_from_event_id']: r.id for r in rows if 'forked_from_event_id' in r.metadata_}
    response = client.post(ENDPOINT, headers=_bearer('mia', workspace), json={
        **params, 'version': VERSION, 'channel': fork_name, 'request_id': copied[task['request_id']]})
    assert response.status_code == 404
    assert send(client, task, 'claim', channel=fork_name, trigger_id=copied[task['trigger_id']]).status_code in (403, 404)
    assert send(client, task, 'claim').status_code == 200


def test_recalled_evidence_or_command_never_starts_work(client, workspace, db, review):
    params = review()
    task = authorize(client, workspace, params)
    # Ordinary recall already refuses work that has been dispatched.
    for event_id in (task['request_id'], task['trigger_id']):
        r = client.post(f'/v1/events/{event_id}/recall', params={'network':workspace['id']},
                        headers=_bearer('mia', workspace))
        assert r.status_code == 409, r.text
    # Imported older rows can contain a withdrawn message; never use it as
    # evidence for writable checkout even though the review projection survives.
    root = db.get(EventRecord, task['request_id'])
    approval = db.get(EventRecord, root.metadata_['repository_review']['opinions'][0]['message_id'])
    approval.metadata_ = {**approval.metadata_, 'recalled': True}
    db.commit()
    assert send(client, task, 'claim').status_code == 403
    read = client.get(ENDPOINT, params=params, headers=_bearer('mia', workspace)).json()['data']
    assert not read['can_authorize'] and read['task']['status'] == 'failed'


def test_policy_change_during_grant_evaluation_cannot_authorize_stale_rules(client, workspace, db, review, monkeypatch):
    params = review()
    set_rules(db, workspace['id'], '*', [{'kind':'custom:scope', 'policy':'any', 'description':'Local work'}], 'mia')
    db.commit()
    def change(conditions, action, details):
        set_rules(db, workspace['id'], '*', [{'kind':'repo_write', 'policy':'block'}], 'mia')
        db.commit()
        return {r['kind']: 'match' for r in conditions}
    monkeypatch.setattr('app.services.approvals._match_custom_rules', change)
    response = client.post(ENDPOINT, json={**params, 'version': VERSION}, headers=_bearer('mia', workspace))
    assert response.status_code == 403, response.text
    data = client.get(ENDPOINT, params=params, headers=_bearer('mia', workspace)).json()['data']
    assert not data['can_authorize'] and data['task'] is None


@pytest.mark.parametrize('claimed', [True, False])
def test_lost_receipt_expires_without_redispatch(client, workspace, review, monkeypatch, claimed):
    params = review()
    task = authorize(client, workspace, params)
    if claimed:
        assert send(client, task, 'claim').status_code == 200
    future = repository_tasks.now_ms() + repository_tasks.RUN_WINDOW_MS + 1
    monkeypatch.setattr(repository_tasks, 'now_ms', lambda: future)
    result = client.get(ENDPOINT, params=params, headers=_bearer('mia', workspace)).json()['data']
    assert result['task']['status'] == 'expired' and not result['can_authorize']
    assert authorize(client, workspace, params)['id'] == task['id']
    assert send(client, task, 'claim').status_code == 409
    if claimed:
        # A delayed observation from the one authorized session may settle the unknown outcome.
        assert send(client, task, 'finish', status='failed', summary='Interrupted').status_code == 200


def test_concurrent_authorizations_and_claims_use_one_grant(client, workspace, db, review, tmp_path, monkeypatch):
    """Use real separate SQLite connections; the suite's shared in-memory connection cannot exercise locking."""
    import sqlite3
    from concurrent.futures import ThreadPoolExecutor
    from contextlib import closing
    from threading import Barrier

    from sqlalchemy import create_engine
    from sqlalchemy.orm import Session
    from app.database import get_db
    from app.main import app

    params = review()
    path = tmp_path / 'concurrent.sqlite'
    with closing(sqlite3.connect(path)) as destination:
        db.connection().connection.driver_connection.backup(destination)
    engine = create_engine('sqlite:///' + str(path))

    def sessions():
        with Session(engine) as session:
            yield session

    def together(fn):
        start = Barrier(3)
        def run(_):
            start.wait(timeout=10)
            return fn()
        with ThreadPoolExecutor(max_workers=3) as pool:
            return list(pool.map(run, range(3)))

    monkeypatch.setitem(app.dependency_overrides, get_db, sessions)
    try:
        grants = together(lambda: authorize(client, workspace, params))
        task = grants[0]
        assert {g['id'] for g in grants} == {task['id']}
        results = together(lambda: send(client, task, 'claim').status_code)
        assert sorted(results) == [200, 409, 409]
        reports = together(lambda: send(client, task, 'finish', status='failed', summary='Stopped').status_code)
        assert reports == [200, 200, 200]
        with Session(engine) as session:
            commands = session.query(EventRecord).filter_by(network_id=workspace['id'], source='human:mia@acme.test')
            assert sum(1 for r in commands if r.metadata_.get('repository_task_id') == task['id']) == 1
            assert session.query(EventRecord).filter_by(network_id=workspace['id'], source='system:repository-task').count() == 1
    finally:
        engine.dispose()
