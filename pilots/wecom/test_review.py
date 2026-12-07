import io
import json
import unittest
from unittest.mock import patch

from review import snapshot


class FakeResponse:
    """Stands in for the urlopen context manager without touching the network."""

    def __init__(self, data, reads):
        self.buffer = io.BytesIO(data)
        self.reads = reads

    def read(self, size):
        self.reads.append(size)
        return self.buffer.read(size)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class SnapshotTest(unittest.TestCase):
    def setUp(self):
        self.requests = []
        self.reads = []

    def respond(self, *payloads):
        remaining = list(payloads)

        def urlopen(request, timeout=None):
            self.requests.append((request.full_url, request.get_header("Accept"), timeout))
            return FakeResponse(remaining.pop(0), self.reads)

        return patch("review.urlopen", urlopen)

    def pull_request(self, base="1" * 40, head="2" * 40, pad_to=None):
        payload = json.dumps({"base": {"sha": base}, "head": {"sha": head}})
        if pad_to is not None:
            payload += " " * (pad_to - len(payload.encode()))
        return payload.encode()

    def test_snapshot_pins_the_compare_request_to_the_reported_commits(self):
        base, head = "1" * 40, "2" * 40
        diff = b"diff --git a/f b/f\n+change\n"
        with self.respond(self.pull_request(base, head), diff):
            result = snapshot("example/project", 12)
        self.assertEqual(result, (base, head, diff.decode()))
        self.assertEqual([url for url, _, _ in self.requests], [
            "https://api.github.com/repos/example/project/pulls/12",
            f"https://api.github.com/repos/example/project/compare/{base}...{head}",
        ])
        self.assertEqual([accept for _, accept, _ in self.requests],
                         ["application/vnd.github+json", "application/vnd.github.diff"])
        self.assertEqual(self.reads, [512_001, 96_001])

    def test_snapshot_rejects_a_commit_version_that_is_not_a_sha(self):
        with self.respond(self.pull_request(base="main")):
            with self.assertRaisesRegex(ValueError, "GitHub 返回了无效的提交版本"):
                snapshot("example/project", 12)
        self.assertEqual(len(self.requests), 1)  # 不会再去请求比较接口

    def test_snapshot_rejects_a_pull_request_payload_over_the_pilot_limit(self):
        # Padding keeps the payload valid JSON, so only the size check can fail.
        with self.respond(self.pull_request(pad_to=512_001), b"diff --git a/f b/f\n"):
            with self.assertRaisesRegex(ValueError, "PR 数据超过试点上限"):
                snapshot("example/project", 12)

    def test_snapshot_rejects_a_diff_over_the_pilot_limit(self):
        oversized = b"diff --git " + b"x" * (96_001 - len(b"diff --git "))
        with self.respond(self.pull_request(), oversized):
            with self.assertRaisesRegex(ValueError, "PR 数据超过试点上限"):
                snapshot("example/project", 12)

    def test_snapshot_rejects_a_response_that_is_not_a_diff(self):
        with self.respond(self.pull_request(), b'{"message":"Not Found"}'):
            with self.assertRaisesRegex(ValueError, "没有可供评审的代码差异"):
                snapshot("example/project", 12)
