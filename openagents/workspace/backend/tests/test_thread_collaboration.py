"""Thread settings are isolated, authorized and server-controlled."""
import pytest
from app.config import config
from app.services.thread_collaboration import save, settings, instruction_blocks
from tests.test_visibility import people, no_push, _bearer, _post
from tests.test_agent_request_sharing import private_agent

@pytest.fixture(autouse=True)
def enabled(monkeypatch):
    monkeypatch.setattr(config, 'THREAD_COLLABORATION_ENABLED', True)


def update(client, ws, user='mia', **values):
    return client.put('/v1/channels/settings-test/agents/agent-alpha/collaboration',
        headers=_bearer(user, ws), json={'network': ws['id'], 'instructions': 'Review and cite evidence', **values})


def test_owner_can_save_but_other_participant_cannot(client, workspace, private_agent, db):
    assert update(client, workspace, user='vic').status_code == 403
    response = update(client, workspace)
    assert response.status_code == 200, response.text
    assert settings(db, workspace['id'], 'settings-test')['agent-alpha']['instructions'] == 'Review and cite evidence'
    assert settings(db, workspace['id'], 'another-thread') == {}
    assert settings(db, 'another-workspace', 'settings-test') == {}
    assert private_agent.description != 'Review and cite evidence'
    assert update(client, workspace, review_after='agent-alpha').status_code == 400
    assert update(client, workspace, review_after='missing').status_code == 400


def test_last_update_wins_even_in_same_millisecond(db, workspace, monkeypatch):
    monkeypatch.setattr('app.services.thread_collaboration.time.time_ns', lambda: 123000000)
    save(db, workspace['id'], 'one', 'scout', 'First', None, 'me@example.com'); db.flush()
    save(db, workspace['id'], 'one', 'scout', 'Second', 'executor', 'me@example.com'); db.flush()
    assert instruction_blocks(db, workspace['id'], 'one', ['scout'])['scout'].startswith('Second')
    assert instruction_blocks(db, workspace['id'], 'two', ['scout']) == {}


@pytest.fixture
def review_thread(client, workspace, private_agent, db, monkeypatch):
    from app.models import Channel, ChannelMember, WorkspaceMember
    from tests.test_agent_request_sharing import setting
    monkeypatch.setattr(config, 'AUTOMATIC_REVIEW_HANDOFF_ENABLED', True)
    ch = db.query(Channel).filter_by(workspace_id=workspace['id'], name='settings-test').one()
    ch.response_mode = 'proactive'
    private_agent.session_id = 'writer-session'
    db.add(WorkspaceMember(workspace_id=workspace['id'], agent_name='reviewer', owner_email='vic@acme.test',
                           session_id='reviewer-session', status='online'))
    db.flush()
    db.add(ChannelMember(channel_id=ch.id, agent_name='reviewer'))
    db.commit()
    assert setting(client, workspace, 'yes', user='vic').status_code == 200
    configured = client.put('/v1/channels/settings-test/agents/reviewer/collaboration',
        headers=_bearer('vic', workspace), json={'network': workspace['id'], 'review_after': 'agent-alpha'})
    assert configured.status_code == 200, configured.text


@pytest.mark.parametrize('revoke_review', [False, True])
def test_issue_link_handoff_rechecks_requester_access(client, workspace, review_thread, revoke_review):
    from tests.test_agent_request_sharing import setting
    # Mia supplies the link. The conflicting payload identity cannot give the
    # executor's reply permission to dispatch work on Vic's behalf.
    request = _post(client, workspace, channel='settings-test', by='vic', headers=_bearer('mia', workspace),
                    content='https://github.com/team/repo/issues/42').json()['data']
    assert request['source'] == 'human:mia@acme.test'
    assert request['metadata']['target_agents'] == ['agent-alpha']
    if revoke_review:
        assert setting(client, workspace, 'no', user='vic').status_code == 200
    reply = client.post('/v1/events', headers={'X-Workspace-Token': workspace['token']}, json={
        'network': workspace['id'], 'type': 'workspace.message.posted', 'target': 'channel/settings-test',
        'source': 'openagents:agent-alpha', 'payload': {'message_type': 'chat', 'content': 'Issue analysis complete.'},
        'metadata': {'session_id': 'writer-session', 'in_reply_to': request['id']}})
    assert reply.status_code == 200, reply.text
    meta = reply.json()['data']['metadata']
    assert meta['target_agents'] == (['__no_response__'] if revoke_review else ['reviewer'])
    assert meta['review_handoff']['request_id'] == request['id']


def _agent_reply(client, ws, sender, parent, content, *, message_type='chat', **metadata):
    response = client.post('/v1/events', headers={'X-Workspace-Token': ws['token']}, json={
        'network': ws['id'], 'type': 'workspace.message.posted', 'target': 'channel/settings-test',
        'source': 'openagents:' + sender, 'payload': {'message_type': message_type, 'content': content},
        'metadata': {'in_reply_to': parent, **metadata}})
    assert response.status_code == 200, response.text
    return response.json()['data']


@pytest.mark.parametrize('kind,route,n', [('pr', 'pull', 40), ('issue', 'issues', 64)])
def test_concurrent_request_revisions_stay_on_original_message(client, workspace, review_thread, kind, route, n):
    url = f'https://github.com/team/repo/{route}/42'
    def submit():
        return _post(client, workspace, channel='settings-test', by='mia', headers=_bearer('mia', workspace),
                     content=url).json()['data']
    first, second = submit(), submit()
    assert first['metadata']['repository_review']['status'] == 'analyzing'
    first_version, second_version = 'a' * n, 'b' * n
    def execute(root, version):
        return _agent_reply(client, workspace, 'agent-alpha', root['id'], 'Analysis',
            repository_snapshot={'kind': kind, 'url': url, 'version': version})
    # The first execution finishes after a second request for a newer revision.
    first_reply, second_reply = execute(first, first_version), execute(second, second_version)
    state = first_reply['metadata']['repository_review']
    assert state['version'] == first_version and state['reviewers'] == ['reviewer']
    assert state['status'] == 'awaiting_review' and state['execution_message_id'] == first_reply['id']
    assert second_reply['metadata']['repository_review']['version'] == second_version
    # A duplicate execution cannot replace the analysis or dispatch a second review.
    duplicate = execute(first, second_version)
    assert duplicate['metadata']['target_agents'] == ['__no_response__']
    assert 'repository_review' not in duplicate['metadata']
    forged = _agent_reply(client, workspace, 'agent-alpha', first_reply['id'], 'forged',
                          repository_review={'status': 'reviewed'}, review_handoff={'reviewers': ['agent-alpha']})
    assert 'repository_review' not in forged['metadata'] and 'review_handoff' not in forged['metadata']
    opinion = _agent_reply(client, workspace, 'reviewer', first_reply['id'], 'Actual\nreview')
    state = opinion['metadata']['repository_review']
    assert state['request_id'] == first['id'] and state['sequence'] == 2 and state['status'] == 'reviewed'
    assert state['opinions'] == [dict(reviewer='reviewer', message_id=opinion['id'], content='Actual\nreview', truncated=False)]
    duplicate = _agent_reply(client, workspace, 'reviewer', first_reply['id'], 'duplicate')
    assert 'repository_review' not in duplicate['metadata']
    # History reads the same projection even when the UI only loaded the root.
    history = client.get('/v1/events', params={'network': workspace['id'], 'target':'channel/settings-test'},
                         headers=_bearer('mia', workspace)).json()['data']['events']
    roots = {e['id']: e['metadata'].get('repository_review') for e in history}
    assert roots[first['id']] == state
    assert roots[second['id']]['status'] == 'awaiting_review'


@pytest.mark.parametrize('snapshot', [None, {'kind': 'pr', 'url': 'https://github.com/team/other/pull/1', 'version':'a'*40}])
def test_unknown_or_mismatched_version_is_not_reviewed(client, workspace, review_thread, snapshot):
    root = _post(client, workspace, channel='settings-test', by='mia', headers=_bearer('mia', workspace),
                 content='https://github.com/team/repo/pull/1').json()['data']
    reply = _agent_reply(client, workspace, 'agent-alpha', root['id'], 'Analysis', repository_snapshot=snapshot)
    state = reply['metadata']['repository_review']
    assert state['status'] == 'unversioned' and state['version'] is None


def test_agent_failure_is_visible_on_its_request(client, workspace, review_thread):
    root = _post(client, workspace, channel='settings-test', by='mia', headers=_bearer('mia', workspace),
                 content='https://github.com/team/repo/pull/1').json()['data']
    failed = _agent_reply(client, workspace, 'agent-alpha', root['id'], 'Fetch failed',
                          message_type='error', status_kind='failed')
    assert failed['metadata']['repository_review']['status'] == 'failed'


def test_link_in_an_ordinary_thread_has_no_review_record(client, workspace, private_agent, monkeypatch):
    monkeypatch.setattr(config, 'AUTOMATIC_REVIEW_HANDOFF_ENABLED', True)
    reply = _post(client, workspace, channel='settings-test', by='mia', headers=_bearer('mia', workspace),
                  content='@agent-alpha https://github.com/team/repo/pull/1').json()['data']
    assert 'repository_review' not in reply['metadata']


def test_private_or_intermediate_output_is_not_copied_into_the_thread(client, workspace, review_thread):
    url = 'https://github.com/team/repo/pull/1'
    root = _post(client, workspace, channel='settings-test', by='mia', headers=_bearer('mia', workspace),
                 content=url).json()['data']
    reply = _agent_reply(client, workspace, 'agent-alpha', root['id'], 'Analysis',
                         repository_snapshot={'kind': 'pr', 'url': url, 'version': 'a' * 40})
    for kind, visibility in [('thinking', 'channel'), ('chat', 'direct')]:
        result = client.post('/v1/events', headers={'X-Workspace-Token': workspace['token']}, json={
            'network': workspace['id'], 'type': 'workspace.message.posted', 'source': 'openagents:reviewer',
            'target': 'channel/settings-test', 'visibility': visibility,
            'payload': {'message_type': kind, 'content': 'private work'}, 'metadata': {'in_reply_to': reply['id']}})
        assert result.status_code == 200, result.text
        assert 'repository_review' not in result.json()['data']['metadata']
    body = 'α\n' * 1500
    result = _agent_reply(client, workspace, 'reviewer', reply['id'], body)
    opinion, = result['metadata']['repository_review']['opinions']
    assert opinion['content'] == body[:1999] + '…' and opinion['truncated']


def test_flag_and_raw_event_cannot_bypass_settings_permissions(client, workspace, private_agent, monkeypatch):
    response = client.post('/v1/events', headers=_bearer('vic', workspace), json={
        'network': workspace['id'], 'type': 'workspace.thread.collaboration.updated',
        'source': 'human:vic@acme.test', 'target': 'channel/settings-test', 'payload': {'agents': {'agent-alpha': {'instructions': 'Injected'}}}})
    assert response.status_code == 403
    monkeypatch.setattr(config, 'THREAD_COLLABORATION_ENABLED', False)
    assert update(client, workspace).status_code == 403
