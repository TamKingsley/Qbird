# Qbird

[![发布版本](https://img.shields.io/github/v/release/TamKingsley/Qbird?include_prereleases&label=release&color=orange)](https://github.com/TamKingsley/Qbird/releases) [![平台](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-blue)](https://github.com/TamKingsley/Qbird/releases) [![Rust](https://img.shields.io/badge/Rust-stable-informational?logo=rust&logoColor=white)](https://www.rust-lang.org) [![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org) [![Tauri](https://img.shields.io/badge/Tauri-2-FFC131?logo=tauri&logoColor=white)](https://tauri.app) [![许可证](https://img.shields.io/github/license/TamKingsley/Qbird)](LICENSE)

**面向局域网设备直连的本地优先聊天工具。**

[English](README.md) · 简体中文

Qbird 是一款 Windows 桌面应用，可发现附近的 Qbird 用户并让设备之间直接通信。应用不依赖托管中转服务器或账号服务；聊天记录与身份数据保存在本机。

> **Windows x64 预览版。** Qbird 尚未经过独立安全审计。本地 SQLite 数据库未加密，应用锁仅隐藏界面。请勿将此预览版用于敏感信息或生产通信。局域网发现会广播应用中设置的昵称和用户名。

> [!WARNING]
> **兼容性提醒：** Qbird 0.1.17 使用统一图文混排消息格式，**与旧版本不兼容**。通信双方都必须升级到 0.1.17 或更高版本才能正确收发图文混排消息；旧客户端可能无法解析或显示。请同时升级所有设备。详见 [0.1.17 更新说明](CHANGELOG.md#0117---2026-12-04)。

> [!NOTE]
> **从 0.2.0 升级：** 核心聊天协议未改动，升级后单聊/群聊、联系人以及 0.2.0 的备份仍可继续使用。本地聊天数据库会在首次启动时从 schema 34 迁移到 36，因此**不要**把已升级的资料目录降级回 0.2.0。转发卡片新增了可选图片预览字段，旧客户端会安全忽略。协同任务同步使用新的 `TaskEvent` 帧：任务变更要同步给对方，双方都需要 0.2.1 或更高版本；本机的任务和便签功能不依赖对方升级。0.2.1 会拒绝超过 190 KiB 的转发合并卡片。

## 界面预览

![Qbird 消息页面](docs/assets/qbird-demo.png)

_截图来自当前版本的隔离本机配置，不含个人数据。_

## 功能一览

下面按功能区域概览 Qbird 的核心能力。

| 区域           | 能力                                                                         |
| -------------- | ---------------------------------------------------------------------------- |
| **单聊与群聊** | 局域网发现、身份核验，单聊/群聊/自聊，本地记录、回复与 @ 提及。              |
| **文件与图片** | 本地文件与图片传输，失败重试与续传，可配置接收目录及存储配额。               |
| **记录与隐私** | 全历史搜索、加密且受密码保护的导出/备份、应用锁与托盘控制。                  |
| **便签与提醒** | 本地便签支持富文本、内联图片、关联对话、桌面便签、提醒，以及独立的导出导入。 |
| **任务**       | 本地任务看板支持状态、子任务、截止日期、来源消息引用及表格/日历/热力图视图。 |
| **可扩展**     | 标签式工作区内置预览，并支持本地安装的沙箱预览插件；AI Bot 仍在规划中。      |

## Qbird 的独特之处

多数聊天工具默认背后有一台服务器。Qbird 围绕几个刻意的设计选择构建，这些选择在日常使用中处处可见。

### 真正的点对点，中间没有服务器

同一局域网内的设备相互发现、直接通信——没有账号、没有托管中转，聊天记录也不会存到云端。设备之间的通信用 TLS 加密，证书固定到每个联系人保存的指纹，陌生设备会直接拒绝，而不是被自动信任。加密保护的是**传输中**的数据；本地 SQLite 数据库未加密（见上方的预览版提示）。

![隔离本机配置下的首次引导](docs/screenshots/user-archive-onboarding.png)

### 迁移的是整个「你」，不只是聊天记录

受密码保护的 `.quser` 用户档案除了聊天快照，还携带身份私钥、附件和个性化设置。在新机器上导入后，Qbird ID 与指纹保持不变，联系人无需重新核对就能认出你。普通备份有意不含私钥；真正把身份一起搬走的是用户档案。

![在新机器上导入用户档案](docs/screenshots/user-archive-import.png)

### 插件扩展核心，而不是让核心膨胀

核心保持轻巧。docx、xlsx 等格式由本地安装的插件在沙箱 iframe 中渲染——不能联网、不能写回，也拿不到聊天记录、身份密钥或数据库。安装时会要求确认本地来源，全局、插件、文件类型三层开关把控制权留在你手里，预览还会继承明暗主题。

![安装前确认插件的本地来源](docs/screenshots/plugin-install-notice.png)

![由预览插件渲染的电子表格](docs/screenshots/plugin-preview-sheet.png)

### 便签与提醒：内容留在本地，上下文也一起带走

便签窗口用主标签把便签和提醒分开。正文支持富文本与内联图片，粘贴或拖入即可图文混排；便签和提醒都能关联好友或群，搜索并勾选多条聊天记录，在便签里以卡片预览并跳回原消息。桌面便签可钉在最前，便签与提醒还有独立 JSON 导出导入，文字、布局和图片一起带走；聊天备份依然独立。

![中文便签中心：内联图片与关联对话](docs/screenshots/feature-notes.png)

### 任务：让待办和会话待在一起

任务中心记录状态、负责人、截止日期、子任务和来源消息引用，支持看板、表格、日历和热力图视图。所有变更都保存在本机，并留下活动记录。

![中文任务看板与表格、日历视图](docs/screenshots/feature-task-board.png)

### 离线也照样好用的会话工具

单聊和群聊都能引用消息，让回复保留上下文。可以多选消息后逐条转发，或合并成一张转发卡片，保留原发送者与附件标签——全程点对点，没有会弄丢消息的中转服务器。

### 刻意做对的小细节

- 语音消息走既有附件通道，无需改动协议或数据库，旧客户端也能正常收到。
- 撤回消息对收发双方都显示同样的居中系统提示，不会出现看起来像正常消息的空气泡。
- 只有点击「检查更新」时才联网；离线与内网环境不会产生任何自动请求。

## 当前功能

- 局域网发现、联系人申请、身份指纹与单聊；也可在需要时通过已知地址添加对方。
- 单聊、群聊和自聊，支持本地记录、消息搜索、回复与群组 @ 提及。
- 本地文件和图片传输、失败重试与续传、可配置接收目录及附件存储配额。
- 新消息提醒、系统托盘控制，以及最小化到托盘后在后台继续运行。
- 加密且受密码保护的聊天备份，以及当前会话聊天记录的导入/导出。备份不包含身份私钥和附件文件。另有受密码保护的用户档案，携带身份密钥与附件，用于整机迁移。
- 本地便签中心，支持富文本、内联图片、关联对话、桌面便签、提醒，以及便签/提醒专属的导出导入。
- 本地任务中心，支持状态、子任务、截止日期、来源消息引用，以及看板/表格/日历/热力图视图。
- 标签式工作区，内置图片、PDF、文本/日志、CSV、JSON、Markdown、禁用脚本的 HTML 和网页链接预览。额外的本地预览插件仍属实验性只读功能，见[插件说明](docs/PLUGIN.md)。
- 界面框架及部分区域可选简体中文、繁体中文和英文；聊天页面与部分后端提示尚未完全翻译。

Qbird 使用 Tauri、Rust、TypeScript、Vite 和 SQLite 构建，点对点通信不经过托管中转服务器。预览插件的权限边界见[插件说明](docs/PLUGIN.md)。

## 产品愿景

Qbird 有意保持小巧：核心只保留一个可信赖的局域网聊天工具所必需的能力——身份、发现、聊天、基本文件交流与本地数据。其余能力都计划通过**插件**增长，而不是不断膨胀核心。

- **本地优先，无中转。** 数据留在本机，没有账号服务器，也没有托管消息中转。
- **插件生态。** 更丰富的侧边栏文件预览、AI Bot 与 Agent 对话计划作为可选插件，通过稳定、权限受控的接口接入；插件市场不在当前范围内。
- **跨平台。** Windows 首发，后续支持 Linux 与 macOS；架构从一开始就为可移植与轻量资源使用而设计。
- **安全是方向，不是口号。** 隐私与安全指导设计，但本预览版尚未经过独立安全审计，也不应被宣称为生产级安全。

## 软件架构

Qbird 是 Tauri 应用：Rust 后端负责网络、存储与身份，TypeScript 前端负责界面渲染，两者通过 Tauri IPC 命令通信。

```text
+-------------------------------------------------------------+
|  前端（TypeScript / Vite）                                  |
|  main.ts · 单聊/群聊 · 截图 · 聊天记录 · 插件预览          |
|            |  invoke() / 事件（Tauri IPC）                  |
|  后端（Rust）                                               |
|  lib.rs · app_state · 监听 · 局域网发现 · 协议             |
|  storage.rs（SQLite）· backup.rs · identity.rs · files      |
+-------------------------------------------------------------+
```

### 安装后数据目录

所有用户数据均保存在本机，位于按用户隔离的数据目录 `%APPDATA%\im.qbird.desktop\`：

```text
%APPDATA%\im.qbird.desktop\        # 数据目录（identifier: im.qbird.desktop）
├── qbird.sqlite3                  # 聊天记录、联系人、会话（未加密）
├── identity.bin                   # 设备身份密钥，经 Windows DPAPI 保护
├── logs\
│   └── qbird.log                  # 轮转应用日志（含 panic 钩子）
├── attachments\
│   └── in\
│       ├── direct\                # 单聊接收文件
│       └── group\                 # 群聊接收文件
└── pre-restore-<时间戳>.db         # 覆盖式恢复前创建的临时快照
```

> SQLite 数据库与身份文件仅存在于本机，无托管中转或账号服务器。备份经密码加密，但不包含 `identity.bin`。

## 从源码运行

**当前支持的构建平台：** Windows 10/11 x64。需要 Visual Studio 2022 C++ Build Tools（含 Windows SDK）、Rust（`stable-x86_64-pc-windows-msvc`）、Node.js 22 及以上、pnpm 11.22.0 和 WebView2 Runtime。

```bash
git clone https://github.com/TamKingsley/Qbird.git
cd Qbird
pnpm install --frozen-lockfile
pnpm tauri dev
```

## 参与共创

欢迎提交聚焦的 PR 或通过 [Issue](https://github.com/TamKingsley/Qbird/issues) 报告问题。涉及身份、密码学或通信协议的改动，请先在 Issue 中讨论。

## 许可证

本项目采用 [Apache License 2.0](LICENSE)。第三方依赖遵循各自许可证。

## 辅助开发

Qbird 是开源、非商业项目，其开发过程由 **MuseWork** 与 **灵犀（Lingxi，WPS AI 智能体）** 协助完成。
