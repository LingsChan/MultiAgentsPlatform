# 多用户与多 Agent 协作管理平台 · 产品规划

最近更新于 2026-12-07。两名 Agent 可以在同一讨论串核对 PR 提交或公开 Issue 快照。完成 Issue 复核后，执行 Agent 的所有者可以授权它在本机独立分支实施，随后查看改动。

## 产品目标与最终形态

已明确的目标是让多名用户和多个 Agent 在同一平台协同工作。Pachat 是产品体验参考。本项目采用独立设计与实现，当前不对 Pachat 做 REA 逆向。

双方可以在不同地点使用自己的设备和 Agent。首版先支持异步文字沟通：两个人可以直接交流，任一方都能点名多个获授权的 Agent，两边的 Agent 也能在同一讨论串相互交接。人可以回看原始对话，辨认每条结论由谁提交。

首版以 Windows 桌面客户端为主要入口。成员在客户端登录同一个自托管工作区，运行 Agent 的电脑通过连接器接入工作区。

**最终形态有两个方向**：不同成员可以把自己的 Agent 接入同一个群，与人和其他 Agent 沟通；获授权的多个 Agent 可以围绕同一代码仓库分工实现、评审和修订。群消息可以发起仓库工作，Issue 和 PR 中的进展可以回到原讨论串。成员也可以只使用群聊。

## 从群聊进入仓库的首个里程碑（建议）

DeepSeek 团队的 Super-agent 研究原型面向单个 GitHub 仓库，按请求或团队规则创建工作项，用独立会话和目录执行，并向发起工作的原对话交付结果。我们借鉴其授权、任务隔离和结果回传机制，另外处理多人分别拥有 Agent 和仓库权限的情况。[原型说明](https://github.com/deepseek-ai/dsh-superagent-prototype)

1. **群里分工。** 甲把一个 GitHub Issue 发到群里，点名自己的 Codex 提出改动方案，请乙的 Agent 复核。成员可以看到每个 Agent 属于谁、能做什么、这次由谁负责。允许群内点名与允许修改仓库分别授权。
2. **仓库内协作。** 首轮只取一个仓库和一个 Issue。获得写入授权的执行 Agent 在独立工作目录和分支提交草稿 PR；复核 Agent 读取该 PR，针对明确的提交 SHA 给出意见。执行 Agent 更新代码后，群里能看见新提交仍待复核。
3. **结果回到原对话。** 原消息下显示 Issue、PR、当前提交、复核意见和下一位负责人；同一仓库事件重复送达时只更新一次。由具备仓库权限的人决定是否合并。

**首个开发切片**：先支持在群消息中关联已有 Issue 或 PR，交给两个 Agent 读取同一版本并回传分析与复核意见。现有连接器已提供 Issue、PR 列表读取及评论接口，可从此处核对复用范围。随后再接入隔离分支写入、草稿 PR 和状态回传。[现有 GitHub 客户端](openagents/packages/agent-connector/src/github-client.js)

## 在团队已有的群聊里调用 Agent

企业微信内部群作为首个外部入口试点，从一个公开 PR 的只读评审开始。飞书和普通微信群仍属远期规划，按各平台的群消息能力单独评估。

| 渠道 | 首轮试点建议 | 接入依据与待验证项 |
| --- | --- | --- |
| 企业微信 | 首个试点，已编写内部群长连接适配器。试点机独立运行，使用同一台机器的两个只读 Codex 会话。 | 待真实租户验证成员点名、长任务回群、同群追问和断线恢复。[试点说明](pilots/wecom/README.md) |
| 飞书 | 后续试点。成员在群里 @应用机器人并指定分析、复核两个 Agent。 | 应用机器人可以订阅被点名的消息并回群。企业内部群先行，跨企业群另行验证对外共享配置和权限。[消息事件](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1) · [外部群说明](https://open.feishu.cn/document/develop-robots/add-bot-to-external-group) |
| 普通微信群 | 保留远期需求，接入时间待定。 | 当前公开的 OpenClaw 微信渠道仅声明私聊能力。待有面向普通群的官方接口或获批试点资格，再验证群内点名、发起人识别和原群回复。[微信渠道能力说明](https://docs.openclaw.ai/zh-CN/channels/wechat) |

**试点验收**：成员在已绑定的群中发出“@协作助手 请让执行和复核 Agent 看这个 PR”。平台按绑定的成员身份核验 Agent 和仓库权限，以同一提交为依据派发工作，再把可向该群公开的结论、Agent 名称和提交号回到原群。重复收到同一条消息只产生一项任务。面向含外部成员的群，私有仓库的差异和评审详情通过需要登录的工作区链接查看。

**对近期开发的影响**：仓库任务应能记录由谁、从哪条消息发起，以及结果应回到哪里。先用自有讨论串落实这些信息；外部平台的账号绑定、收发适配和管理员配置留到渠道试点。

## 当前状态

| 事项 | 状态 | 依据 |
| --- | --- | --- |
| 产品方向与参考边界 | 已明确 | 已在立项讨论中明确多人、多 Agent 协作目标及独立实现路线 |
| 首版范围与验收场景 | 三类远程沟通已明确；任务验收流程仍为草案 | 先验证双方能沟通，再验证任务交付和审批 |
| 开源基底 | OpenAgents 本地开发分支已用于首轮实现 | 见下方选型记录 |
| 消息路由和收发 | 已完成本机 HTTP 集成验证 | 两个人类签名会话、四个脚本 Agent 客户端分别连接同一测试服务 |
| 自托管入口、独立登录与邀请 | 已通过本机浏览器与 API 验证 | 两个独立浏览器会话完成登录、发邀请和入组，API 集成测试验证消息归属；见 [本地启动说明](openagents/workspace/README.md#start-multiagentsplatform-locally) |
| 真实 Codex 接入 | 已通过本机单 Agent 联调 | Windows 主机完成设备配对，工作区点名 `codex-local` 后，真实 Codex CLI 在只读沙箱中回复，Chrome 可见回传结果 |
| GitHub PR 链接复核 | 已通过单机双 Agent 联调 | 在配置了执行者和复核者的主动讨论串中发送 PR 链接。连接器固定 head SHA，两名 Agent 使用只读 Git 检查同一提交。已用本项目 PR #1 验证。 |
| 公开 GitHub Issue 链接复核 | 已通过隔离工作区双 Agent 联调 | 连接器保存 Issue 的标题、正文、状态及更新时间，用文件字节的 SHA-256 标识版本。重新发送已编辑的 Issue 会保留旧快照。使用方式见[讨论串配置说明](openagents/workspace/README.md#review-a-github-issue-or-pr-from-its-link)。 |
| 原消息下的复核记录 | 已实现只读协作的结果回传 | 发起消息下显示短版本号、状态和下一位负责人，展开后可读完整版本和复核意见。两次发送同一链接各自形成记录，按请求和执行回复的事件 ID 关联。 |
| 已复核 Issue 的本地实施 | 已通过单机隔离联调 | 原消息下按次授权。配对执行者从复核时记录的提交创建独立分支，回报摘要和本地提交号。查看方式见[本地实施说明](openagents/workspace/README.md#implement-a-reviewed-issue-on-a-local-branch)。 |
| Windows 桌面客户端 | 已打包首个本机预览 | Windows x64 可执行程序可以登录当前工作区、在讨论串点名真实 Codex 并显示回复。[客户端构建说明](openagents/workspace/README.md#windows-desktop-client) |
| 异地使用 | 待双设备实测 | 需在两台设备上通过 HTTPS 登录、接受邀请并接入真实 Agent，验证断线重连和设备访问范围 |

## 开源基底选型 · 2026-11-25

优先考虑成员能否带入各自管理的 Agent、授予队友使用权，并将一项任务从执行者交给复核者。

| 候选 | 可复用部分 | 采用时最重要的验证项 |
| --- | --- | --- |
| [OpenAgents](https://github.com/openagents-org/openagents) · Apache-2.0 | 可自托管的 Web 工作区、外部 Agent 接入、按成员共享 Agent、讨论串、任务和复核交接 | 首选。验证自托管时两个独立用户的身份与授权，再确认成果修订和最终验收能否关联同一版本 |
| [Paperclip](https://github.com/paperclipai/paperclip) · MIT | 项目、工单、Agent 适配器、评审阶段与管理看板 | 最合适的备选。如果首批用户更重视工单审批，优先试它；要核实个人持有的 Agent 如何授权给另一位成员。[官方产品说明](https://paperclip.ing/product/) |
| [Buzz](https://github.com/block/buzz) · Apache-2.0 | 人与 Agent 在共享频道协作，可运行自己的中继服务 | 适合以讨论为主要入口的产品；要核实频道内的成果能否按版本退回、重审和验收 |

**OpenAgents 验证基线**：选用上游开发分支的固定提交 `3f3ef81cea7c2392118750886d0d8e97d7ca17e5`，用于验证首版场景。工作区由 FastAPI、Next.js 和 PostgreSQL 组成。自托管默认使用工作区令牌；双用户验收必须能区分甲乙的身份，不能让两个浏览器共用一个令牌来代替。[固定提交与许可证](https://github.com/openagents-org/openagents/tree/3f3ef81cea7c2392118750886d0d8e97d7ca17e5) · [自托管说明](https://openagents.org/docs/en/self-hosting/overview)

**已查到的实现边界**：上游复核服务在功能开关开启且满足讨论串条件时，可以根据明确的复核职责把执行者的回复交给另一 Agent。其测试覆盖重复分派和无权限复核。这足以作为交接的起点；“复核的是哪一版、谁最终验收了它”仍需单独验证。[复核服务](https://github.com/openagents-org/openagents/blob/3f3ef81cea7c2392118750886d0d8e97d7ca17e5/workspace/backend/app/services/review_handoff.py) · [测试用例](https://github.com/openagents-org/openagents/blob/3f3ef81cea7c2392118750886d0d8e97d7ca17e5/workspace/backend/tests/test_review_handoff.py)

**本地交接**：上游基线和远程协作原型已导入项目根目录下的 `openagents/`。从 [工作区说明](openagents/workspace/README.md) 进入前后端。保留仓库自带的许可证和版权声明，发布修改版时按 Apache-2.0 的再分发条款标注修改。

**本机验证**：在 `openagents/workspace/backend` 使用 Python 3.12 和 SQLite 内存测试库执行以下三组上游测试，43 项全部通过。开发 Compose 配置成功解析出 db、backend 和 frontend。本次未启动整套服务，本机检查时 Docker Desktop 的 Linux 引擎未运行。

```powershell
uv run --no-project --python 3.12 --with-requirements requirements.txt --with pytest python -m pytest -q tests/test_review_handoff.py tests/test_agent_sharing_requests.py tests/test_tasks.py -p no:cacheprovider
```

## 远程沟通的验收场景

| 谁在沟通 | 验收动作 | 目前的验证范围 |
| --- | --- | --- |
| 人与人 | 甲发消息，乙能阅读并回复，甲能看到乙的回复 | 两个独立签名会话经 TCP 在同一讨论串收发；已有私信测试覆盖双方可读、第三个人类成员不可读 |
| 人与多个 Agent | 甲、乙各发一条“@writer、@editor 请分别起草和复核” | 两个已获授权的目标 Agent 都通过各自的轮询请求收到同一条消息 |
| 多个 Agent 与多个 Agent | writer 和 editor 各自同时点名 analyst、reader，后两者分别回传结论 | 两个接收者均能取回两条交接消息，两个人都能读取结果；仅点名回复模式下，普通结论不会再唤醒其他 Agent |

验证代码在 [远程对话集成测试](openagents/workspace/backend/tests/test_remote_conversation.py)。测试使用预置成员和共享授权，通过上游令牌验证及消息 API，用本机回环地址模拟独立客户端。Agent 沿用上游工作区机器令牌，并各带会话标识；工作区机器令牌拥有较宽读取权限。面对分别由双方控制的设备，还需验证或收窄每台设备可读取的会话范围。

此次回归共 **238 项通过**。在 `openagents/workspace/backend` 可复现：

```powershell
uv run --no-project --python 3.12 --with-requirements requirements.txt --with pytest python -m pytest -q tests/test_remote_conversation.py tests/test_people_messaging.py tests/test_response_mode.py tests/test_dm_loop_guard.py tests/test_message_delivery.py tests/test_completion_routing.py tests/test_review_handoff.py tests/test_agent_sharing_requests.py tests/test_tasks.py -p no:cacheprovider
```

## 首版任务候选场景与验收条件

以两位项目成员和他们各自的一个 Agent 为例。甲负责验收，甲的 Agent 负责调研，乙的 Agent 负责复核。

| 步骤 | 可观察的验收结果 |
| --- | --- |
| 甲创建项目并邀请乙 | 乙加入后可查看同一项目，两人能辨认每个 Agent 归谁管理 |
| 甲创建调研任务并指派自己的 Agent | 任务显示目标、执行者和下一步动作；执行 Agent 能收到任务并提交第一版成果 |
| 乙指派自己的 Agent 复核 | 复核意见关联到第一版成果；若要求修改，任务回到执行者手中 |
| 执行 Agent 提交修订 | 两个版本均可查看，成员能辨认哪一版已经评审、哪一版仍待评审 |
| 甲验收，或退回继续修改 | 项目成员看到一致的任务状态，能追溯决定人、决定时间、针对的版本和理由 |

## 多智能体仓库协作规范

每个独立工作项绑定一对同名的本地、远端开发分支。同一个功能已有 Issue 时只绑定一个分支。执行 Agent 负责实现和解决冲突，复核 Agent 比对集成基线与候选提交，有仓库权限的整合人负责将验收结果合入 `test`。本地实施、推送到远端和合入共享分支分别按已授予的权限执行。具体 Git 操作和并发处理遵循[项目开发规范](AGENTS.md)。

**产品验收目标（待实现）**：原讨论串应能展示工作项与分支、最近整合的 `test` SHA、候选 SHA、对应的评审意见、远端构建与测试结果，以及最终合入记录。若另一团队抢先更新了 `test`，任务应回到“待同步”；若执行者提交修订，新版本应回到“待评审”。已有记录保留在原 SHA 上。只有远端 `test` 确认包含已验收的提交，任务才能标记“已集成”。

**接入现状（2026-12-07）**：`test` 已包含企业微信试点 [PR #2](https://github.com/LingsChan/MultiAgentsPlatform/pull/2) 的快进合入、提交归属校正、CI 工作流安装与 Windows 中文输出缺陷修复；CI 工作流 `.github/workflows/wecom-pilot.yml` 处于 active 状态，最近一次验收的候选提交 `b0a98a7` 的三次 Actions 运行（工作分支 `47739684683`、`test` `47739856360`、`feature_SDZ` `47739859476`）均为成功。`feature_SDZ` 跟随 `test` 的同一位置；试点工作分支 `feature/wecom-pr-review` 仍停在 `7d36c45`；`main` 与 `feature_Lings` 仍停在 `06f026a`，默认分支尚未同步。工作流安装之前的合入未触发远端验证，该缺口如实保留在下方变更表中。

## 下一步与待定问题

自托管版使用本地邮箱和密码登录，由平台管理员预建账号，工作区所有者按已配置的邮箱发邀请。两个独立的 Chrome 浏览器会话在本机完成了发邀请、登录回跳和入组。借助 SQLite 测试库验证了错误账号无法接受邀请、成员不会收到机器令牌，以及两人互发私信时的发送人归属。前端生产构建、Compose 配置解析和 Nginx 配置检查已通过。完整的 Compose 启动仍待验证，本机镜像和依赖下载未完成。[本地协作集成测试](openagents/workspace/backend/tests/test_local_collaboration.py)

**下一步开发**让复核者针对实施后的本地提交检查差异，将复核意见关联回原消息，供成员决定是否发布草稿 PR。双设备 HTTPS 联调单独排期，覆盖独立登录、邀请、真实 Agent 收发、断线恢复和设备访问范围。运行验证安排在 CI 或指定联调环境。

| 待定问题 | 影响的决策 |
| --- | --- |
| 首批用户最常共同交付什么成果？ | 用哪种真实任务验收，以及首版交付物需要支持文本、文件还是链接 |
| 首先接入哪一种 Agent，它在哪里运行？ | 如何领取任务、回传结果，以及离线后如何继续 |
| 谁可以调用其他成员的 Agent，谁有最终验收权？ | 项目角色、授权边界和任务状态转换 |

## 会话交接与维护

新会话先读本文件，再对照仓库中的实现和测试记录。若两者不一致，核验后更新“当前状态”。讨论中的设想保留为草案，产品负责人确认后再标为已定。每次范围发生变化或完成一项验收，在同一次工作中更新状态、验证依据和下一步，并在下表追加一行。

| 日期 | 变更 | 依据 |
| --- | --- | --- |
| 2026-11-25 | 建立规划，记录产品目标、独立实现路线及首版候选场景 | 初次产品讨论；已核对项目目录 |
| 2026-11-25 | 对比三个开源项目，选定 OpenAgents 作为首轮验证基底 | 核对上游仓库、工作区自托管文档、复核服务及测试源码 |
| 2026-11-25 | 将异地双方的三类沟通列为明确目标；在仅点名回复的讨论串支持 Agent 一次点名多名已有参与者 | 新增两人、四个 Agent 的本机 HTTP 集成测试 |
| 2026-11-25 | 实现自托管工作区入口、账号登录和站内邀请回跳 | 两个独立浏览器会话及后端集成测试均通过，各自登录后可发邀请或入组 |
| 2026-11-25 | 接入本机真实 Codex CLI，并将连接器的 Codex 沙箱默认设为只读 | 使用 Next.js、FastAPI 和 SQLite 完成设备配对、讨论串点名和回复回传。为该 Agent 配置主机代理后，Chrome 显示回复 `CODEX-OK` |
| 2026-11-25 | 将 Windows 桌面客户端作为首版主要入口，打包本机预览 | 实测打包后的可执行程序登录、打开讨论串、点名真实 Codex 并收到新回复 |
| 2026-11-26 | 明确多 Agent 群聊与多 Agent 仓库协作两条产品主线，补充单仓库首轮交付建议 | 产品方向讨论、DeepSeek 研究原型说明、现有 GitHub 客户端静态检查 |
| 2026-11-26 | 将飞书、企业微信及普通微信群列入远期入口，记录试点次序、能力边界和原群派活的验收场景 | 三个渠道的公开接入文档；本轮为规划评估 |
| 2026-11-28 | 发送 GitHub PR 链接即可按固定 SHA 分析与复核 | 本机两名真实 Codex 核对本项目 PR #1 的提交 `3c10ebe`，并在原讨论串返回结论 |
| 2026-12-02 | 补齐公开 Issue 链接的只读分析与复核 | 两名真实 Codex 在隔离工作区读取 [Click Issue #19](https://github.com/pallets/click/issues/19) 的同一快照（SHA-256 前缀 `98570e925868`），复核者独立重算指纹，并指出应直接断言标准错误输出。相关连接器 128 项、后端 99 项测试通过。 |
| 2026-12-02 | 原消息下显示版本、复核状态及待处理人，点击查看意见 | 在隔离工作区用真实 Issue 快照和测试 Agent 回复验证，客户端从待复核更新为已复核，刷新后仍能展开原意见；回归覆盖交错请求、重复回复和失败状态。 |
| 2026-12-03 | 在复核记录中授权执行 Agent 在本机独立分支实施 | 隔离工作区验证了浏览器授权、连接器领取、生成本地提交和迟到结果回传。另在 Click 的隔离副本中，真实 Codex 针对 Issue #19 补充了标准错误输出断言，生成本地提交 `8e7af8e`，该用例在本机通过。 |
| 2026-12-04 | 纳入工作项分支、按提交评审与远端测试、并发更新后重新验收的协作规范 | 团队分支管理约定，已静态核对远端分支及工作流配置 |
| 2026-12-04 | 提前实现企业微信内部群试点，支持公开 PR 分析、独立复核和固定版本追问 | 独立单机入口已编写，真实企业租户收发和运行验收待完成 |
| 2026-12-06 | 企业微信试点 PR #2 已快进合入 `test`，并校正提交归属口径 | 远端 `test` 与工作分支同指 `7d36c45`；`git ls-remote origin test` 与 GitHub API `branches/test` 一致，`origin/test` == `7d36c45`。评审共三轮 Codex Review（`37fd4e1` → `091c688` → `7d36c45`），结论为无阻断、无重要问题。远端构建与测试未触发（仓库 Actions 工作流数为 0），本地单元测试按规范未运行，因此尚未满足项目开发规范要求的远端验证。本次文档更新的提交署名为 `Frank-debug666 <280187464+Frank-debug666@users.noreply.github.com>`，便于在默认分支同步后正确统计贡献 |
| 2026-12-07 | 将试点 CI 模板安装为仓库工作流，补上规范要求的远端构建与测试回传 | `.github/workflows/wecom-pilot.yml` 由 `pilots/wecom/wecom-pilot.yml.example` 原样安装，在 windows-latest + Python 3.12 上安装 `requirements.txt`、校验 SDK 可导入并执行 `python -m unittest discover -v`；在 `push` 与 `pull_request` 上按 `pilots/wecom/**` 与工作流文件自身变更触发，工作分支 CI 可回传对应提交 SHA 的运行结果。首次运行（`9d7cf83`）暴露出真实缺陷：Windows 控制台默认 cp1252 代码页无法编码状态行里的中文，重试耗尽分支的 `print` 会抛 `UnicodeEncodeError` 并打断 worker 任务；已改为编码安全的输出方式（可编码时原样输出，不可编码时转义降级）并补回归用例。修复后的候选 `8f63230` 在工作分支（运行 `47739084967`）与 `test`（运行 `47739250448`）上的两次 Actions 运行均为成功，已按规范快进合入 `test` |
| 2026-12-07 | 补齐试点的固定版本覆盖与重启恢复说明 | `pilots/wecom/test_review.py` 新增 `snapshot()` 用例：断言比较接口按 PR 返回的 `base...head` 固定请求，并拒绝无效提交版本、超出试点上限的载荷与非差异响应；`pilots/wecom/README.md` 补上"进程重启后继续未完成步骤"的适用条件（已保存固定版本且仍可重试才会续跑，固定版本前中断直接判失败，投递耗尽不自动恢复）。本次改动的运行结论以候选 SHA 的 Actions 记录为准 |
