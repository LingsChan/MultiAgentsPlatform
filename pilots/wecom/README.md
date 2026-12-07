# 企业微信内部群 PR 评审试点

一台在线电脑、一个企微智能机器人、两个独立 Codex CLI 会话。进程主动连接企业微信，用匿名 GitHub API 读取指定公开仓库的 PR，在群里分别署名回传分析和复核。工作区后端、入站端口和公网域名均为可选。两位 Agent 在同一台电脑运行。

## 在指定试点机准备

1. 在企业微信管理端创建智能机器人，选择 API 模式的长连接方式，添加到内部试点群，确认两位参与人均在机器人使用范围内。从管理端取得 Bot ID 和 Secret。具体能力见[官方 SDK](https://github.com/WecomTeam/wecom-aibot-python-sdk)。
2. 在试点机安装 Python 3.12 和 Codex CLI，使用试点账号完成 Codex 登录。CLI 需支持 `exec --ephemeral --ignore-user-config --sandbox read-only`。Windows 若找不到原生可执行文件，通过 `WECOM_CODEX_BIN` 指定已登录的 `codex.exe` 绝对路径。机器人进程需要出站访问企业微信、GitHub API 和 Codex 服务。
3. 在本目录创建独立环境：`py -3.12 -m venv .venv`，再运行 `.\.venv\Scripts\python -m pip install -r requirements.txt`。按企业微信回调使用的群 ID 和成员 userid 配置名单。未知 ID 可在指定试点机启用 `WECOM_DISCOVER_IDS=1`，让成员在群中点名一次，控制台将显示群、成员 ID，再退出并切回正常模式。发现模式只登记消息来源，不执行任务。

在试点机的 PowerShell 会话设置以下变量。Secret 通过交互输入，不放进仓库：

```powershell
$env:WECOM_BOT_ID = '机器人 ID'
$env:WECOM_BOT_SECRET = [Net.NetworkCredential]::new('', (Read-Host 'Bot Secret' -AsSecureString)).Password
$env:WECOM_CHAT_IDS = '试点群 ID'
$env:WECOM_USER_IDS = '甲的userid,乙的userid'
$env:WECOM_PUBLIC_REPOS = 'LingsChan/MultiAgentsPlatform'
.\.venv\Scripts\python bot.py
```

## 在群里验收

- 甲点名机器人并发送一个形如 `https://github.com/OWNER/REPO/pull/123` 的实际 PR 链接。应先收到任务编号，稍后在原群收到完整提交 SHA、分析 Agent 和复核 Agent 的结论。
- 乙在同群点名机器人后发送 `追问 任务编号 哪些调用方受影响？`，应基于原任务的差异回答。再次发送 PR 链接则重新解析当前 PR 版本。
- 评审使用固定 base/head 的 GitHub 差异文本，匿名 API 的限流、没有可读差异或差异超过 96,000 字节会导致任务失败。两位 Agent 只读分析，不运行仓库代码。
- 本机 SQLite 保存消息 ID、来源群、发起人、任务版本、差异与结果。默认数据目录是用户主目录下的 `.multiagents-wecom`，可用 `WECOM_STATE_DIR` 覆盖。每份状态同一时刻只启动一个实例。重复回调不重复排队。进程重启后继续未完成步骤，适用条件是：任务已保存固定版本（`base`/`head`）且回群投递仍可重试——这类任务不会重新解析 PR 的最新版本，会沿用已保存的固定版本继续未完成的分析、复核，并按退避时间回群。若中断发生在保存固定版本之前，该任务会被直接判为失败（不会去解析后来版本），需重新发送 PR 链接；达到重试上限且发送确定失败后，任务会被标记为 `delivered=-1` 且不再自动恢复，需人工介入（发送途中中断不算确定失败，仍可恢复）。发送成功后、落盘确认前中断，同一任务编号的结果可能再次出现。
- 远端 CI 已安装为 [../../.github/workflows/wecom-pilot.yml](../../.github/workflows/wecom-pilot.yml)（由本目录的 [wecom-pilot.yml.example](wecom-pilot.yml.example) 原样复制）：在 windows-latest 与 Python 3.12 上安装 `requirements.txt`、校验 SDK 可导入并执行 `python -m unittest discover -v`。`push` 与 `pull_request` 上按 `pilots/wecom/**` 与工作流文件自身的变更触发；满足上述事件与路径条件时才会运行，实际完成状态与受测 SHA 以对应的 Actions 运行记录为准。也可在指定验证机的本目录执行 `python -m unittest discover -v`。用例通过替身验证去重、版本固定、双角色、回群重试、同群追问，以及状态输出在旧代码页控制台上的降级。真实租户的权限、长任务回传与 Codex 登录需在指定试点环境验收。
