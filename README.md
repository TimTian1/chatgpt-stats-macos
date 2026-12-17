# ChatGPT 消息统计 · macOS

**作者 [TimTian](https://github.com/TimTian1)** · © 2026 TimTian · [MIT 许可](LICENSE) · [下载安装包](https://github.com/TimTian1/chatgpt-stats-downloads/releases/latest)

一个 SwiftUI 菜单栏应用。点击菜单栏图标即可看今天、昨天、近 7 天、近 30 天、累计、趋势和同步状态。主窗口提供每日柱状图、按日明细、Chat / Work / Unknown 分类、模型分布和 CSV / JSON 导出。支持 macOS 13 或更新版本。

下方截图使用测试数据。

![统计概览，浅色模式](docs/dashboard.png)

<img src="docs/menu-bar.png" width="340" alt="菜单栏统计，深色模式">

## 安装

1. 从[公开下载页](https://github.com/TimTian1/chatgpt-stats-downloads/releases/latest)下载 Mac 版 DMG，把 **ChatGPT Stats** 拖到「应用程序」并打开。图标会出现在 macOS 菜单栏。
2. 在菜单栏面板点齿轮或「连接浏览器」。点击「Chrome 扩展设置」，在 Chrome 开启开发者模式。点击「在 Finder 中显示」找到 **Chrome Companion**，用「加载已解压的扩展程序」选择这个文件夹。
3. 在同一 Chrome 个人资料中打开或刷新 chatgpt.com，使用桌面客户端同一账号和工作区登录，并保留该标签页。回到菜单栏点「同步」。Chrome 通常在一分钟内接到请求，历史较多时分批回填。首次扫描期间，应用会标明当前数字仅涵盖已同步内容。
4. 日常仍可用 macOS ChatGPT 客户端。Chrome 配套扩展默认每 10 分钟更新，菜单栏和主窗口读取本地统计。登录后启动菜单栏是可选设置。

该初始发布版本采用本地签名，尚未获得 Apple 公证。从网络下载时如果 macOS 拦截启动，可核对仓库和 Releases 中附的 SHA-256，再按 macOS「隐私与安全性」界面的指引授权此应用。应用在首次运行时只为当前用户登记 Chrome 的本地通信程序。它使用 macOS 与 Chrome 提供的标准功能。

原来的独立统计扩展可以继续运行。配套版有固定的扩展 ID，首次连接时会为自己的数据库重新回填，原独立扩展的统计继续保存在原来的位置。应用更新后，如 Chrome 仍加载旧版本，请在扩展管理页点重新加载。

## 计数与覆盖

- 工作区单独汇总。历史可读的用户消息按稳定 ID 去重，用创建时间归入本机日期。编辑若产生新 ID 就另计，共用的分支历史只计一次，重新生成助手回复不增加数量。缺少时间的记录只进入总计。
- 模式和回复模型依据可读取的显式字段判断，证据不足或冲突时标记 `Unknown`。模型数量的单位是对应的用户消息。
- 临时聊天、网页历史不可见的 Work、网页无法枚举的项目、同步前已删除的对话，以及独立 Codex 历史都可能缺失。部分网页接口没有公开文档，登录状态和服务端变更可能影响同步。
- 回填检查未归档、归档和当前账号自己创建的项目对话。同步页会显示哪些列表已读取、哪些暂不可用。
- 日常自动同步优先更新近期普通对话。首次连接、距离上次历史扫描超过 24 小时或手动同步时，会检查归档及可读取的项目。每轮只有一个同步任务，分页进度自动保存。服务端报告限流时，所有入口都等待退避时间到期再继续。连续四次遇到限流后，自动重试暂停，待冷却结束可手动继续。图表只读取本机数据，扩展不会自动刷新 ChatGPT 标签页。
- 扩展使用当前已登录的网页会话从 chatgpt.com 只读获取历史。正文、标题、附件、Cookie 和 Token 不会写入统计文件或导出。Mac 应用通过 Chrome Native Messaging 接收本地统计元数据，无需开启监听端口、安装外部服务器或向第三方发送统计。
- Mac 本地数据在 `~/Library/Application Support/ChatGPT Message Stats`。Chrome 扩展数据库和 Mac 快照独立持久化。退出应用后 Chrome 可以继续把数据写到本机，重新打开应用即可看到最新快照。

## 源码与验证

- `Native/Sources` 是 macOS 应用、导出和原生通信接收端。
- `Extension` 是 Chrome 配套扩展，上游实现及许可见[第三方声明](THIRD_PARTY_NOTICES.md)。
- `Scripts/build.sh` 构建、签名并检查应用。使用 macOS Command Line Tools。生产目标为 arm64 与 x86_64。
- `Scripts/test.sh` 运行扩展逻辑、Mac 原生通信、Chrome 与 Swift 联调和导出测试。测试使用隔离的 Chrome 个人资料和模拟数据，不依赖真实账号。真实账号的首次回填与来自桌面应用的新增消息需在安装并登录后确认。
