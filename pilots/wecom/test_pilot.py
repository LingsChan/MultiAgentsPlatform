import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import AsyncMock

from bot import due, enqueue, open_store, process


class PilotTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name, "test.db")
        self.db = open_store(self.path)
        self.addCleanup(lambda: self.db.close())

    def receive(self, msgid="one", text="https://github.com/example/project/pull/12", **changes):
        body = {"chatid": "group", "msgid": msgid, "from": {"userid": "person"},
                "chattype": "group", "text": {"content": text}, **changes}
        return enqueue(self.db, body, "bot", {"group", "other"}, {"person"}, {"example/project"})

    def latest(self):
        return self.db.execute("SELECT * FROM tasks ORDER BY rowid DESC LIMIT 1").fetchone()

    def answered(self, attempts=0):
        self.receive()
        self.db.execute("UPDATE tasks SET base=?,head=?,diff=?,analysis=?,review=?,attempts=?",
                        ("1"*40, "2"*40, "diff", "摘要", "已核对", attempts))
        return self.latest()

    def test_scope_and_duplicate(self):
        self.assertIsNone(self.receive(chatid="unbound"))
        self.assertIsNone(self.receive(chattype="single"))
        self.assertIsNone(self.receive(**{"from": {"userid": "guest"}}))
        self.assertIn("已配置", self.receive(text="https://github.com/example/private/pull/1"))
        self.assertIsNone(self.latest())
        self.assertRegex(self.receive(), r"^[0-9a-f]{16}$")
        self.assertIsNone(self.receive())

    async def test_pinning_restart_delivery_and_followup(self):
        self.receive()
        self.db.execute("UPDATE tasks SET base=?,head=?,diff=?", ("1"*40,"2"*40,"diff --git a/f b/f"))
        calls = []

        async def run(role, task):
            calls.append((role, task["head"], task["diff"]))
            return "摘要" if role == "analysis" else "已核对"

        await process(self.db, self.latest(), AsyncMock(side_effect=OSError), run)
        failed = self.latest()
        self.assertEqual(failed["delivered"], 0)
        self.assertEqual(failed["attempts"], 1)
        self.assertIsNone(due(self.db, "bot"))  # 退避未到，worker 不会再次取走
        self.db.close()
        self.db = open_store(self.path)
        send = AsyncMock()
        recovered = due(self.db, "bot", now=time.time() + 10)
        self.assertIsNotNone(recovered)
        await process(self.db, recovered, send, run)
        row = self.latest()
        self.assertEqual(row["delivered"], 1)
        self.assertEqual(send.await_args.args[0], "group")
        self.assertIn(row["head"], send.await_args.args[1])
        self.assertEqual([role for role, *_ in calls], ["analysis", "review"])
        self.assertEqual(calls[0][1:], calls[1][1:])
        question = f"追问 {row['id']} 影响哪些调用方？"
        self.assertIn("未找到", self.receive("two", question, chatid="other"))
        self.assertRegex(self.receive("three", question), r"^[0-9a-f]{16}$")
        self.assertEqual(self.latest()["parent_id"], row["id"])
        self.assertEqual(self.latest()["head"], row["head"])
        self.assertEqual(self.latest()["question"], "影响哪些调用方？")

    async def test_interrupted_delivery_stays_recoverable(self):
        class Interrupted(BaseException):
            pass

        with self.assertRaises(Interrupted):
            await process(self.db, self.answered(), AsyncMock(side_effect=Interrupted), AsyncMock())
        row = self.latest()
        self.assertEqual(row["delivered"], 0)
        self.assertEqual(row["attempts"], 1)
        self.assertIsNotNone(due(self.db, "bot", now=time.time() + 10))

    async def test_last_failed_delivery_stops_retrying(self):
        await process(self.db, self.answered(attempts=7), AsyncMock(side_effect=OSError), AsyncMock())
        row = self.latest()
        self.assertEqual(row["attempts"], 8)
        self.assertEqual(row["delivered"], -1)
        self.assertIsNone(due(self.db, "bot", now=time.time() + 1000))

    async def test_failure_has_no_secrets_and_no_second_agent(self):
        self.receive()
        send = AsyncMock()
        run = AsyncMock(side_effect=RuntimeError("private diagnostic"))
        self.db.execute("UPDATE tasks SET base=?,head=?,diff=?", ("1"*40,"2"*40,"diff"))
        await process(self.db, self.latest(), send, run)
        run.assert_awaited_once()
        self.assertIn("处理失败", send.await_args.args[1])
        self.assertNotIn("private diagnostic", send.await_args.args[1])

    async def test_interrupted_intake_never_resolves_a_later_revision(self):
        self.receive()
        run, send = AsyncMock(), AsyncMock()
        await process(self.db, self.latest(), send, run)
        run.assert_not_awaited()
        self.assertIn("处理失败", send.await_args.args[1])
        self.assertIsNone(self.latest()["head"])
