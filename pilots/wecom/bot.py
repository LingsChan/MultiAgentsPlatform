"""Single-machine WeCom group pilot. Start using the instructions in README.md."""
import asyncio
import hashlib
import logging
import os
from pathlib import Path
import re
import sqlite3
import sys
import time

from review import PR_LINK, agent, snapshot

SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
 id TEXT PRIMARY KEY, bot TEXT NOT NULL, chat TEXT NOT NULL, sender TEXT NOT NULL,
 slug TEXT NOT NULL, number TEXT NOT NULL, question TEXT, parent_id TEXT,
 base TEXT, head TEXT, diff TEXT, analysis TEXT, review TEXT, failure TEXT,
 delivered INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, retry_at INTEGER DEFAULT 0
)
"""


def open_store(path):
    db = sqlite3.connect(path, isolation_level=None)
    db.row_factory = sqlite3.Row
    db.execute(SCHEMA)
    return db


def due(db, bot, now=None):
    # The serving loop and its tests share one selection so retry rules cannot drift apart.
    return db.execute("""SELECT * FROM tasks WHERE bot=? AND delivered=0 AND retry_at<=?
                          ORDER BY rowid LIMIT 1""",
                      (bot, time.time() if now is None else now)).fetchone()


def say(message):
    # Windows consoles default to a legacy code page that cannot encode the status text.
    try:
        print(message, flush=True)
    except UnicodeEncodeError:
        encoding = getattr(sys.stdout, "encoding", None) or "ascii"
        print(message.encode(encoding, "backslashreplace").decode(encoding, "replace"), flush=True)


def enqueue(db, body, bot, chats, users, repos):
    chat = body.get("chatid")
    sender = (body.get("from") or {}).get("userid")
    msgid = body.get("msgid")
    if (body.get("chattype") != "group" or chat not in chats or sender not in users
            or not isinstance(msgid, str) or not msgid):
        return None
    key = hashlib.sha256(f"{bot}\0{chat}\0{msgid}".encode()).hexdigest()[:16]
    if db.execute("SELECT 1 FROM tasks WHERE id=?", (key,)).fetchone():
        return None
    text = (body.get("text") or {}).get("content", "").strip()
    links = PR_LINK.findall(text)
    followup = re.search(r"(?:^|\s)追问\s+([a-f0-9]{16})\s+(.{1,500})$", text, re.S)
    if followup:
        previous = db.execute(
            "SELECT * FROM tasks WHERE id=? AND bot=? AND chat=? AND review IS NOT NULL",
            (followup[1], bot, chat)).fetchone()
        if not previous or previous["slug"] not in repos:
            return "未找到本群已完成的任务，请检查任务编号。"
        db.execute("""INSERT INTO tasks(id,bot,chat,sender,slug,number,base,head,diff,question,parent_id)
                      VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
                   (key, bot, chat, sender, previous["slug"], previous["number"], previous["base"],
                    previous["head"], previous["diff"], followup[2], previous["id"]))
    elif len(links) == 1 and links[0][0].lower() in repos:
        db.execute("INSERT INTO tasks(id,bot,chat,sender,slug,number) VALUES(?,?,?,?,?,?)",
                   (key, bot, chat, sender, links[0][0].lower(), links[0][1]))
    else:
        return "请提供一个已配置公开仓库的 GitHub PR 链接，或发送「追问 任务编号 问题」。"
    return key


def result_message(row):
    link = f"https://github.com/{row['slug']}/pull/{row['number']}"
    prefix = f"任务 {row['id']} · {link}"
    if row["failure"]:
        retry = "请重发原追问，保留原任务编号和问题。" if row["question"] else "可重新发送 PR 链接以评审最新版本。"
        return f"{prefix}\n处理失败：{row['failure']} {retry}"
    def excerpt(text):
        # Leave room for the header and both role labels in a single Markdown message.
        data = text.encode()
        return text if len(data) <= 1450 else data[:1440].decode("utf-8", "ignore") + "…"
    return (f"{prefix}\n提交 {row['head']}\n\n**分析 Agent**\n{excerpt(row['analysis'])}"
            f"\n\n**复核 Agent**\n{excerpt(row['review'])}")


async def process(db, row, send, run=agent):
    task = dict(row)
    key = task["id"]
    if not task["failure"] and not task["review"]:
        try:
            if task["parent_id"]:
                prior = db.execute("SELECT analysis,review FROM tasks WHERE id=? AND bot=? AND chat=?",
                                   (task["parent_id"], task["bot"], task["chat"])).fetchone()
                task["previous_answers"] = dict(prior)
            if not task["head"]:
                raise ValueError("任务在保存固定版本前中断")
            if not task["analysis"]:
                task["analysis"] = await run("analysis", task)
                db.execute("UPDATE tasks SET analysis=? WHERE id=?", (task["analysis"], key))
            task["review"] = await run("review", task)
            db.execute("UPDATE tasks SET review=? WHERE id=?", (task["review"], key))
        except Exception as exc:
            # Never forward raw process output, credentials or SDK frame bodies to a group.
            task["failure"] = f"请核对公开 PR、差异大小和 Codex 登录状态（{type(exc).__name__}）。"
            db.execute("UPDATE tasks SET failure=? WHERE id=?", (task["failure"], key))
    attempts = row["attempts"] + 1
    delay = min(300, 5 * 2 ** min(attempts - 1, 6))
    exhausted = attempts >= 8
    # Stay recoverable until a send has definitely failed for the last time.
    db.execute("UPDATE tasks SET attempts=?,retry_at=? WHERE id=?", (attempts, time.time() + delay, key))
    try:
        await send(task["chat"], result_message(task))
    except Exception:
        if exhausted:
            db.execute("UPDATE tasks SET delivered=-1 WHERE id=?", (key,))
            say(f"任务 {key} 回群达到重试上限，结果已保存在本机。")
    else:
        db.execute("UPDATE tasks SET delivered=1 WHERE id=?", (key,))


def settings(name):
    values = {item.strip() for item in os.environ[name].split(",") if item.strip()}
    if not values:
        raise ValueError(f"{name} 不能为空")
    return values


async def serve(db):
    from aibot import WSClient, WSClientOptions, generate_req_id
    bot = os.environ["WECOM_BOT_ID"]
    logger = logging.getLogger("wecom.transport")
    client = WSClient(WSClientOptions(bot_id=bot, secret=os.environ["WECOM_BOT_SECRET"], logger=logger))
    discovery = os.getenv("WECOM_DISCOVER_IDS") == "1"
    if not discovery:
        chats, users = settings("WECOM_CHAT_IDS"), settings("WECOM_USER_IDS")
        repos = {slug.lower() for slug in settings("WECOM_PUBLIC_REPOS")}
    ready = asyncio.Event()
    pinning = set()

    @client.on("authenticated")
    def authenticated(*_):
        ready.set()
        say("企业微信长连接已认证。")

    @client.on("error")
    def transport_error(error):
        say(f"企业微信连接异常（{type(error).__name__}）。")

    @client.on("disconnected")
    def disconnected(*_):
        ready.clear()

    @client.on("message.text")
    async def receive(frame):
        body = frame.get("body") or {}
        if discovery:
            if body.get("chattype") == "group":
                say(f"群 ID: {body.get('chatid')} 用户 ID: {(body.get('from') or {}).get('userid')}")
            return
        response = enqueue(db, body, bot, chats, users, repos)
        if response and re.fullmatch("[a-f0-9]{16}", response):
            key = response
            pinning.add(key)
            try:
                task = db.execute("SELECT * FROM tasks WHERE id=?", (key,)).fetchone()
                head = task["head"]
                if not head:
                    base, head, diff = await asyncio.to_thread(snapshot, task["slug"], task["number"])
                    db.execute("UPDATE tasks SET base=?,head=?,diff=? WHERE id=?", (base,head,diff,key))
                response = f"已收到评审任务 {key}，提交 {head[:12]}。完成后会在本群回传。"
            except Exception as exc:
                db.execute("UPDATE tasks SET failure=? WHERE id=?", (f"无法固定公开 PR（{type(exc).__name__}）。",key))
                response = None  # The worker delivers the recorded failure.
            finally:
                pinning.discard(key)
        if response:
            try:
                await client.reply_stream(frame, generate_req_id("stream"), response, True)
            except Exception:
                say("任务回执发送失败，请以最终结果为准。")

    async def send(chat, text):
        await client.send_message(chat, {"msgtype": "markdown", "markdown": {"content": text}})

    await client.connect()
    try:
        if discovery:
            await asyncio.Event().wait()
        while True:
            await ready.wait()
            row = due(db, bot)
            if row is None or row["id"] in pinning:
                await asyncio.sleep(1)
            elif row["chat"] in chats and row["sender"] in users and row["slug"] in repos:
                await process(db, row, send)
            else:
                db.execute("UPDATE tasks SET delivered=1, failure='授权已撤销' WHERE id=?", (row["id"],))
    finally:
        client.disconnect()


if __name__ == "__main__":
    from filelock import FileLock
    directory = Path(os.getenv("WECOM_STATE_DIR", Path.home() / ".multiagents-wecom"))
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with FileLock(directory / "pilot.lock", timeout=0):
        database = open_store(directory / "tasks.sqlite3")
        try:
            asyncio.run(serve(database))
        finally:
            database.close()
