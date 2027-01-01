# Changelog

All notable changes to Qbird are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/); versions are tagged `vX.Y.Z`.

Entries are bilingual: each English bullet is followed by its Chinese
translation. Release notes are taken from the matching `## [X.Y.Z]` section.

## [Unreleased]

## [0.2.8] - 2027-01-01

This release fixes the squeezed rail avatar and the team logo upload flow, raises the main window's minimum height so the rail can no longer be clipped, and closes fourteen security and stability gaps across moments, tasks, groups, workspace tabs, QRoost, the probe service and leftover IPC commands.

本次更新修复导航栏头像被压缩与团队 Logo 上传裁切问题，抬高主窗口最小高度避免侧栏被截断，并修补朋友圈、任务、群组、工作区网页标签、QRoost、探针服务与遗留 IPC 命令上的十四项安全与稳定性问题。

### Added / 新增

- The team branding section shows an 88x88 live preview of the selected logo and explains the crop step; the logo is picked with the same interactive cropper as the profile avatar (drag to reposition, wheel or slider to zoom, confirm or cancel).
- 「团队与品牌」新增 88×88 Logo 实时预览并说明裁切方式；团队 Logo 改走与个人头像一致的交互式裁剪（拖动定位、滚轮或滑块缩放，确认或取消）。

### Fixed / 修复

- The rail avatar stays 42x42 and rail icons keep their size on short windows. The main window minimum height is now 600px (was 480px), the rail spacing was tightened so all seven nav entries fit, and the rail scrolls instead of compressing if a platform forces a smaller frame.
- 窗口较矮时导航栏头像保持 42×42 方形、图标不再被压扁；主窗口最小高度由 480px 提升到 600px，导航栏间距收紧使七个入口全部放得下，被系统强制更矮时改为滚动而非压缩。
- The "Choose logo" button no longer clips its label and drops the trailing ellipsis.
- 「选择 Logo」按钮不再裁切文字，并去掉了省略号。
- Moments: only the post author can invalidate a cached post, snapshot posts must belong to the sending author, malformed ids and actors are dropped, thumbnails are bounded data:image URLs only, and comment/reply placeholder text is escaped.
- 朋友圈：只有帖主能作废缓存帖，快照帖必须属于发送者本人，畸形 ID 与账号被丢弃，缩略图仅接受受限的 data:image 地址，评论/回复占位符文字已转义。
- Tasks: sync events must come from the authenticated peer and can no longer replace the roster; remote comments are bound to their author and task, subtasks are role-gated and scoped to their parent, snapshots reject malformed ids and fingerprints, non-ASCII fingerprints truncate on character boundaries, and the report preview iframe is sandboxed.
- 任务：同步事件必须来自认证对端且不能替换成员名单；远端评论绑定作者与任务，子任务按角色限制并限定所属任务，快照拒绝畸形 ID 与指纹，非 ASCII 指纹按字符边界截断，报告预览 iframe 加沙箱。
- Groups: relayed history attributed to non-members is rejected; group avatars are served only to active members.
- 群组：拒绝归属非成员的转发历史；群头像仅对当前活跃成员返回。
- Workspace web tabs: the sandbox no longer grants same-origin, loopback and tauri.localhost embeds are rejected, and markdown link URLs no longer double-escape ampersands.
- 工作区网页标签：沙箱去掉 same-origin 权限并拒绝回环与 tauri.localhost 嵌入，Markdown 链接 URL 不再双重转义 &。
- QRoost: refresh targets are keyed by peer and address separately instead of packing both into one string.
- QRoost：刷新目标改用「对端 + 地址」二元组，不再拼成一个字符串。
- Probe service: active connection slots are capped globally and per IP, and pending probe requests are rate-limited per IP and expire after seven days.
- 探针服务：限制全局与单 IP 活跃连接槽位，限制单 IP 待处理探针请求并在七天后过期。

### Removed / 移除

- Removed the unused `v1_notes_read_json` and `v1_notes_write_json` IPC commands. Notes backup already uses the password-protected `.qnote` archive; the old helpers let the webview read or overwrite any `.json` path on disk.
- 移除不再使用的 `v1_notes_read_json` 与 `v1_notes_write_json` IPC 命令。便签备份已改用带密码的 `.qnote` 归档；旧助手允许网页端读取或覆盖磁盘上任意 `.json` 路径。

## [0.2.7] - 2026-12-22

This release keeps exited groups and removed contacts reachable with their history intact, reworks the contacts page around status chips and retained archives, adds typing hints and a clearer online indicator, and hardens group invitation and hidden-conversation behavior.

本次更新让已退出群聊和被删除好友的历史记录保持可达，以状态标签与归档重构通讯录页面，加入输入中提示与更清晰的在线标识，并加固群邀请与隐藏会话逻辑。

### Added / 新增

- Typing hints: the direct chat header shows "对方正在输入…" and group chats show the typing member names, driven by an ephemeral typing frame that never enters history, unread counts or notifications.
- 输入中提示：单聊标题栏显示「对方正在输入…」，群聊显示正在输入的成员名；提示帧不进入历史、未读或通知。
- A clearer online indicator: the direct chat header shows a pulsing green presence dot next to the contact name (grey when offline), and the contacts cards keep the 在线/离线 label.
- 更清晰的在线标识：单聊标题栏在联系人名字旁显示呼吸绿点（离线为灰点），通讯录卡片保留「在线/离线」文字。
- Exited, kicked and dissolved groups plus removed contacts now stay in the message list with a muted state badge and read-only history access; they can be searched, re-added or asked to rejoin, and history continues after rejoining.
- 已退出、被移出、已解散的群聊与被删除的好友会以弱化状态保留在消息列表，可只读查看历史、搜索记录、重新添加或申请入群，恢复后历史无缝衔接。
- Contacts page: status chips (单聊 正常/已删除/被删除, 群聊 正常/已退出/被移出/已解散), archive lists for exited/kicked/dissolved groups, right-pane group filter chips, collapsible sidebar sections, and a contacts settings drawer for friend verification, friend requests and group auto-join.
- 通讯录页面新增状态标签（单聊 正常/已删除/被删除，群聊 正常/已退出/被移出/已解散）、退出/被移出/已解散群归档列表、右侧分组筛选、可折叠侧栏区块，以及包含好友验证、好友申请与群自动加入的通讯录设置抽屉。
- Contact cards support inline remark/group editing; the group field drives the right-pane filter chips.
- 联系人卡片支持内联编辑备注与分组，分组字段驱动右侧分组筛选。

### Fixed / 修复

- Dissolved, exited and kicked groups can be hidden and restored from the message list again; user hiding is stored separately from the exit/kick/dissolve tombstone (schema v43).
- 已解散、已退出、被移出的群聊在消息列表中可以再次隐藏和恢复显示；用户隐藏状态与退群/被移出/解散墓碑分离存储（schema v43）。
- Clicking a dissolved or exited group in the message list opens its read-only history directly instead of requiring a detour through Contacts.
- 在消息列表点击已解散或已退出的群聊会直接打开只读历史，不再需要绕道通讯录。
- Group messages and group file offers arriving while an invitation is still pending or declined no longer auto-join the group or raise a notification; re-invitations return to pending.
- 群邀请尚未同意或已拒绝时，收到的群消息与群文件邀请不再自动入群或弹出通知；重新邀请会恢复为待确认状态。
- The contacts poll no longer wipes remark/group inputs while typing, the 保存 button is wired, and cached contact lists paint synchronously so opening settings or switching sidebar entries no longer flashes a blank pane.
- 通讯录轮询不再在输入备注/分组时冲掉输入内容，补上「保存」按钮逻辑，并同步绘制缓存列表，打开设置抽屉或切换侧栏不再闪空。
- Hidden conversation counts no longer double-count retained rows; hidden rows stay in their normal/archive lists with a 已隐藏 badge and 恢复显示 action.
- 修复隐藏会话数量重复统计保留行的问题；隐藏会话留在原列表/归档中，以「已隐藏」标识与「恢复显示」操作呈现。
- Removed contacts' 查看消息 opens the read-only chat page, the chat header keeps the presence dot on the name row, and composer bottom spacing is trimmed.
- 已删除联系人的「查看消息」改为打开只读聊天页，聊天标题栏的在线圆点与名字同行，并收紧输入区底部留白。

### Changed / 变更

- The hidden-conversations fold strip was removed from the message sidebar; hidden conversations are managed from the contacts page.
- 消息侧栏移除「已隐藏 N 个会话」折叠条，隐藏会话统一在通讯录中管理。
- The contact group list was removed from the sidebar and replaced by filter chips in the right pane; the contacts settings button now uses the shared outline icon style.
- 通讯录侧栏移除分组列表，改由右侧筛选标签呈现；通讯录设置按钮改用统一的描边图标风格。

## [0.2.6] - 2026-12-21

This release adds the conversation file manager and a QRoost open-folder shortcut, adds CNB as an update source with automatic fallback, publishes SHA-256 checksums for downloads, adds in-app third-party notices, and replaces the bundled WebAssembly HEIC decoder with the pure-Rust `heifer` decoder.

本次更新新增会话文件管理窗口与 QRoost 打开文件夹入口，为更新检查加入 CNB 源与自动回退，发布下载文件的 SHA-256 校验值，新增应用内第三方版权信息，并用纯 Rust 的 `heifer` 解码器替换了内嵌的 WebAssembly HEIC 解码器。

### Added / 新增

- A conversation file manager window that collects files from one conversation or all conversations, with file-name search, image/document and sent/received filters, preview, open/save-as and local-record deletion.
- 新增会话文件管理窗口，可按单个会话或全部会话汇总文件，支持文件名搜索、图片/文档与收发方向筛选、预览、打开/另存为及删除本机记录。
- Owned QRoost share cards now have an "Open folder" action and a clickable share path that opens the shared root directory in the system file manager.
- QRoost「我的共享」卡片新增「打开文件夹」操作，共享路径可点击，直接打开共享根目录。
- Update checks now support CNB Releases alongside GitHub Releases. Auto mode prefers CNB for Chinese UI languages and GitHub otherwise, falls back to the other source on failure, and a manual source selector on the About page can pin either source. The version dialog lists both CNB and GitHub source links.
- 更新检查现同时支持 CNB Releases 与 GitHub Releases。自动模式对中文界面优先 CNB、其他语言优先 GitHub，失败时回退另一源；关于页可手动固定更新源。版本信息弹窗同时列出 CNB 与 GitHub 开源地址。
- The About page and version dialog now link to in-app third-party notices listing component versions and licenses; a `THIRD_PARTY_NOTICES.md` is included in the portable ZIP.
- 关于页与版本信息弹窗新增「第三方模块版权信息」入口，可查看组件版本与许可证；便携版 ZIP 同时附带 `THIRD_PARTY_NOTICES.md`。
- Release assets now include `SHA256SUMS` on both GitHub and CNB, and the update details dialog lists each installer/ZIP with its SHA-256 and a copy button. Updates are still manual; no auto-download or auto-install.
- 发布附件现同时包含 GitHub 与 CNB 的 `SHA256SUMS`；更新详情弹窗会列出安装包 / 便携 ZIP 的 SHA-256 并提供复制按钮。仍保持手动下载安装，不做自动下载或自动安装。

### Fixed / 修复

- Incoming image and file offers that are auto-accepted in direct and group chats now emit a notification instead of arriving silently.
- 单聊与群聊中自动接收的图片和文件现在会发出通知，不再静默到达。

### Changed / 变更

- Moments HEIC/HEIF conversion now runs in Rust with the pure-Rust `heifer` decoder instead of the bundled `heic2any` WebAssembly decoder, removing the LGPL-3.0 libheif dependency; the picker, paste and drop paths behave the same.
- 朋友圈 HEIC/HEIF 转换改由 Rust 侧纯 Rust 的 `heifer` 解码器完成，移除 `heic2any` 及其内嵌的 LGPL-3.0 libheif 依赖；选择文件、粘贴与拖放体验不变。

## [0.2.5] - 2026-12-20

This release adds the experimental QRoost shared-directory feature, resolves the local user's display name from the profile nickname across group views, and runs CI on CNB with a mirrored pipeline.

本次更新新增实验性 QRoost 共享目录功能，在群聊相关界面统一按个人资料昵称显示本人名称，并在 CNB 上运行镜像 CI 流水线。

### Added / 新增

- An opt-in experimental QRoost (青巢) shared-directory feature: share a local directory with selected contacts or groups, with per-object view / read-write permissions and storage quotas (groups use a shared pool). Authorized peers browse, download and write back files over the existing authenticated P2P connection and chunked transfer pipeline; conflicts are rejected rather than merged. Disabled by default, enabled from Settings -> Experimental Features.
- 可手动开启的实验性 QRoost（青巢）共享目录：把本机目录授权给指定好友或群，按对象设置查看 / 读写权限与存储配额（群使用总池）。被授权方通过已有的已验证 P2P 连接与分片传输通道浏览、下载并写回文件；冲突时拒绝写入而非自动合并。默认关闭，在「设置 → 实验功能」中开启。

### Fixed / 修复

- The local user's display name in group member lists, group messages, quoted replies and message search now resolves from the profile nickname instead of falling back to a raw fingerprint prefix.
- 群成员列表、群消息、引用回复和消息搜索中，本人的显示名现在统一取个人资料昵称，而不再回退到指纹前缀。

### Changed / 变更

- CI now runs on CNB as well, with a one-way mirror to GitHub that keeps the two repositories in sync and mirrors built Windows assets back to CNB releases.
- CI 现同时运行在 CNB 上，并通过单向镜像与 GitHub 保持同步，构建出的 Windows 安装包也会回传到 CNB Release。

## [0.2.4] - 2026-12-18

A release with an opt-in experimental Moments (friend circle), peer notification when a contact removes you, and a Qbird-themed, OS-language-aware installer.

本次更新带来可手动开启的实验性朋友圈、联系人移除时对端通知，以及跟随系统语言并统一 Qbird 视觉风格的安装器。

### Added / 新增

- An opt-in experimental Moments (friend circle) space, enabled from Settings -> Experimental Features, with fingerprint-gated visibility, up to nine images per post, comments and replies, and a collapsible overview rail. Data lives in a dedicated `moments.db` and is pulled from the author over the authenticated P2P channel.
- 可手动开启的实验性朋友圈，在「设置 → 实验功能」中启用；支持基于指纹的可见性、单条最多九张图片、评论与回复，以及可折叠的概览侧栏。数据独立存放于 `moments.db`，通过已验证的 P2P 通道从作者端拉取。

### Changed / 变更

- Removing a contact now notifies the online peer: the peer tombstones its side, hides the contact from the roster while keeping local history, and can re-add to restore the friendship. The discover page labels people by fingerprint instead of IP.
- 删除联系人现在会通知在线对端：对端将联系人标记为已移除、从列表中隐藏但保留本地聊天记录，可重新添加恢复好友关系。发现页按指纹而非 IP 标注好友状态。
- The Windows installer uses Qbird-themed header and sidebar artwork and selects Simplified Chinese, Traditional Chinese or English from the OS UI language without a prompt.
- Windows 安装器换成 Qbird 主题页眉与侧栏，并按系统界面语言自动选择简体中文、繁体中文或英文，无需手动选择。

### Fixed / 修复

- Deleting a contact with local history or a merged-forward card no longer fails with a foreign-key constraint error; direct forward cards gained the same right-click delete action.
- 删除有本地聊天记录的联系人或合并转发卡片时不再触发外键约束错误；单聊转发卡片也支持右键删除。
- Locally deleted message bubbles (including merged-forward cards) disappear immediately instead of waiting for a conversation switch.
- 本地删除的消息气泡（含合并转发卡片）立即消失，无需切换会话后才刷新。

## [0.2.3] - 2026-12-17

A small follow-up release: notes replace the old sticky-note wording, the pin-to-desktop window is removed, backups are bound to your identity, and deleted tasks and comments can be restored.

跟进版本：便签统一改称笔记，移除钉到桌面浮窗，备份绑定身份，删除的任务与评论可恢复。

> [!WARNING]
> **Breaking compatibility / 兼容性警告:** Chat, notes and task backups are now bound to the exporting identity fingerprint and can only be restored under the same identity; legacy v1/v2 backup files are rejected. On a new PC, restore the `.quser` identity archive first.
> **重要：** 聊天、笔记与任务备份现绑定导出时的身份指纹，只能由同一身份恢复；旧版 v1/v2 备份文件将被拒绝。换新电脑请先恢复 `.quser` 身份档案。

### Changed / 变更

- "Sticky note" is now called "note" throughout the app, and the pin-to-desktop floating window is removed.
- 全应用内「便签」统一改称「笔记」，并移除钉到桌面的浮窗功能。

### Fixed / 修复

- Deleting a task or comment leaves a restorable record with an optional reason, and the deletion syncs to peers.
- 删除任务或评论改为可恢复记录，可填写删除原因，并将删除操作同步给对方。

## [0.2.2] - 2026-12-15

A chat-and-task polish release: task bodies accept mixed text and images, forwarded cards and follow-up actions are refreshed, and several chat, editor and file-transfer issues are fixed.

后续优化版本，聚焦聊天与任务体验：任务正文支持图文混排，转发卡片与后续操作焕新，并修复若干聊天、编辑器与文件传输问题。

### Added / 新增

- Task bodies accept mixed text and images, just like notes.
- 任务正文支持图文混排，与便签一致。
- Forwarded cards gained refreshed bubbles, timestamps in the list, and links to notes, reminders and tasks.
- 转发卡片更新了气泡样式、会话列表时间，并支持关联便签、提醒与任务。
- Follow-up actions got a dedicated UX: archive and forward are separate, tasks open via deep links, a unified member picker, and files can be deleted.
- 后续操作体验更新：归档与转发拆分、任务可深链打开、统一选人控件，并支持删除文件。

### Changed / 变更

- Sender avatars stay visible on every message.
- 每条消息都保留显示发送者头像。
- Task members, comments and replies now sync across peers; initiators and managers get avatar badges, with the initiator listed first. Task windows remember their size, embed into the main app, and adapt to low-resolution screens.
- 任务成员、评论与回复现可跨端同步；发起人与管理人显示头像角标，发起人排在首位。任务窗口支持尺寸记忆、主程序内嵌模式与低分辨率适配。

### Fixed / 修复

- Rich-text bodies accept headings on the first line.
- 富文本正文首行现在可以使用标题样式。
- Narrow windows keep the composer and side drawer proportional.
- 窄窗口下输入框与侧栏保持合理比例。
- Chat scroll and file transfers: the newest message stays visible after sending, received files keep their original names, transfer progress appears immediately with continuous states on both sides, deferred retries are shortened, and new offers are revealed with a labelled invited state.
- 聊天滚动与文件传输：发送后保持最新消息可见，接收文件保留原文件名，传输进度立即显示且双向状态连续，缩短延迟重试，并让新文件请求显现且标注邀请状态。
- Task comments and replies refresh automatically; task and comment notifications are no longer transparent and show their body text.
- 任务评论与回复自动刷新；任务与评论通知不再透明，并显示正文。

## [0.2.1] - 2026-12-14

A notes/tasks-focused release: the experimental notes surface becomes a full notes and reminders center with rich text, inline images, conversation links, desktop stickies and its own backup; the task center gains additional views; and native dialogs are replaced with in-app modal dialogs.

以便签和任务为核心的更新：实验性便签升级为完整的便签与提醒中心，支持富文本、内联图片、关联对话、桌面便签和独立备份；任务中心增加多种视图；原生弹窗统一改为应用内模态框。

### Added / 新增

- A notes/reminders center with a main tab split, WYSIWYG editing, Markdown shortcuts, fixed-ratio inline image thumbnails with click-to-enlarge, conversation links with message search and jump-back, and standalone JSON export/import that carries text, layout and images.
- 便签/提醒中心：主标签分离、所见即所得编辑、Markdown 快捷输入、保持比例的缩略图与点击放大、关联对话并搜索消息跳转，以及包含文字、布局和图片的独立 JSON 导出导入。
- Task board table, calendar and heatmap views alongside the board view.
- 任务看板在原有看板之外新增表格、日历和热力图视图。
- In-app confirm/prompt/alert dialogs shared by all windows, replacing native system dialogs.
- 所有窗口统一使用应用内确认/输入/提示模态框，替代系统原生弹窗。

### Compatibility / 兼容性

- Core chat protocol is unchanged from 0.2.0; direct/group chat and contacts remain interoperable. The local chat database migrates from schema 34 to 36, so downgrading an upgraded profile to 0.2.0 is not supported. Collaborative task sync uses a new `TaskEvent` frame and requires both peers on 0.2.1 or newer; local tasks and notes need no peer upgrade. Forwarded cards gained an optional preview field that legacy clients ignore, and bundles over 190 KiB are rejected.
- 核心聊天协议与 0.2.0 保持一致，单聊/群聊和联系人仍可互通。本地聊天数据库从 schema 34 迁移到 36，升级后的资料目录不支持降级回 0.2.0。协同任务同步使用新的 `TaskEvent` 帧，需要双方均为 0.2.1 或更高版本；本机任务和便签不依赖对方升级。转发卡片新增旧客户端可忽略的可选预览字段，超过 190 KiB 的合并转发卡片会被拒绝。

### Changed / 变更

- Notes images are stored inline with the note body, so switching notes or restarting no longer drops attachments.
- 便签图片随正文一起保存，切换便签或重启不再丢失。
- The settings backup notice now states clearly that chat backups exclude notes, reminders and tasks.
- 设置页备份说明明确提示聊天备份不包含便签、提醒与任务。
- README screenshots were refreshed in a consistent light theme, with separate English and Chinese variants.
- README 截图统一为浅色主题，并分别提供英文与中文版本。

## [0.2.0] - 2026-12-09

A milestone release: a plugin system, voice messages, window shake, in-app update checks and a rebuilt chat workspace.

一个重要版本：插件系统、语音消息、窗口震动、应用内更新检查，以及重构的聊天工作区。

### Added / 新增

- A plugin system: a versioned, fail-closed preview manifest (`docs/PLUGIN.schema.json`), a Plugins settings page with a visible ready / error / timeout handshake, host palette inheritance for previews, safe replacement of an installed plugin, and clear notices when two plugins claim the same format.
- 插件系统：版本化、失败即拒绝的预览清单（`docs/PLUGIN.schema.json`）、带 ready / 错误 / 超时状态可视化的插件设置页、预览继承宿主配色、安全覆盖已安装插件，以及两个插件争用同一格式时的明确提示。
- Voice messages in direct chats: a three-stage recorder (record / review / device diagnostics) with a live waveform, a seekable player, and dedicated recall and multi-select actions. Voice rides the existing file-attachment channel, so no database migration or protocol change is needed and older clients still receive it.
- 单聊语音消息：三段式录音（录音 / 试听 / 设备诊断）带实时波形、可拖动进度的播放器，以及独立的撤回与多选操作。语音走既有文件附件通道，无需数据库迁移或协议变更，旧客户端也能正常接收。
- A window-shake button in direct chats, with a receive toggle (on by default), per-contact rate limiting, and a transient "sent you a shake" capsule with a one-tap opt-out.
- 单聊窗口震动按钮，可全局开关接收（默认开启）、按联系人限频，并显示「向你发送了震动」的临时胶囊，一键即可关闭接收。
- In-app update checks on the About page: a status badge, a details dialog that compares the latest GitHub release with the running version, release notes and a download link. Network access happens only when "Check for updates" is clicked, so offline and intranet environments make no automatic requests.
- 关于页应用内更新检查：状态徽章、对比最新版本与当前版本的详情弹窗、更新日志和下载链接。仅当点击「检查更新」时才联网，离线与内网环境不会产生自动请求。
- A version-info dialog: seven quick taps on the About page version number reveal the author, contributors, license, tech stack and source URL.
- 版本信息彩蛋：在关于页连点版本号七次，弹出作者、协助开发、许可证、技术栈与开源地址。

### Changed / 变更

- Settings and About pages now anchor to the top with a wider card (up to 880px) that fills the pane without nested scrolling; chat pages keep their centred layout.
- 设置与关于页改为顶部对齐、卡片加宽至 880px 并铺满面板、去掉嵌套滚动；聊天页仍保持原来的居中布局。
- The workspace gained a fill-window toggle (Esc to exit), icon toolbar actions, a hover divider, and a minimum chat column so opening a file preview no longer hides the conversation.
- 工作区新增铺满窗口开关（Esc 退出）、图标化工具栏、可悬浮的分隔条，并为聊天保留最小宽度，打开文件预览不再遮住会话。
- Tab dragging uses pointer events instead of HTML5 drag on WebView2, with a "move to other pane" toolbar fallback.
- WebView2 下的标签拖拽改用 Pointer Events 而非 HTML5 拖放，并提供「移到另一侧」的工具栏兜底操作。
- File offers now expose three explicit actions — Accept (default folder), Save as… (choose folder) and Reject — with a consistent helper behind every save-as flow.
- 文件请求统一为三个明确操作：接收（默认目录）、另存为…（选择目录）与拒绝，所有另存为流程共用同一套逻辑。

### Fixed / 修复

- Recalled messages render as centred system notices instead of chat bubbles, so the sender and recipient see the same thing and it is no longer ambiguous whether it is a real message.
- 撤回消息改为居中系统提示而非聊天气泡，收发双方显示一致，不再被误认为正常聊天内容。
- The version-info dialog could not be closed — its buttons and Escape key never received the events because the dialog lives outside the app root; handlers are now bound directly on the dialog.
- 修复版本信息弹窗无法关闭的问题——弹窗位于应用根节点之外，按钮与 Esc 事件此前都收不到；现已把事件直接绑定在弹窗上。
- The native WebView2 browser menu (Reload / Share) no longer leaks into the app on right-click, while text fields keep normal copy and paste.
- 修复右键时 WebView2 原生浏览器菜单（重新加载 / 共享）泄漏进应用的问题，输入框仍保留正常的复制粘贴。
- "Follow system" theme no longer pins the webview to a fixed native scheme; the titlebar re-syncs after the theme resolves.
- 修复「跟随系统」主题把 WebView 固定到某个原生配色的问题，主题解析后会重新同步标题栏。
- Theme colours now reach preview plugins, so a light palette no longer renders a dark app's plugin pane wrong.
- 修复主题配色未传给预览插件的问题，亮色主题下不再把暗色应用的插件面板渲染错。
- The chat records panel no longer forces the chat out of view when a file preview opens.
- 修复打开文件预览时聊天记录面板把会话挤出视野的问题。

## [0.1.19] - 2026-12-06

### Added / 新增

- Theme switching in Settings → General → Appearance: follow system, light or dark, combined with the classic warm palette or the new blush palette.
- 设置 → 常规 → 外观：明暗支持跟随系统 / 亮色 / 暗色，配色支持原版暖色与新增加的樱粉两套。
- The native Windows titlebar follows the app theme, so a dark app no longer sits under a light caption bar.
- Windows 原生标题栏跟随应用主题，暗色界面配暗色标题栏。
- All four windows (main, chat records, notice overlay, capture overlay) resolve the same palette.
- 四个窗口（主窗口、聊天记录、通知浮层、截图浮层）共用一套配色。
- Traditional Chinese and English are now complete for the settings, contacts, discovery, group, viewer and cropper surfaces: 86 missing dictionary keys were added and 179 hardcoded Chinese strings now go through the translator.
- 繁体中文与英文补全：设置、通讯录、发现、群组、看图器与头像裁剪页共补齐 86 个缺失字典项，179 处硬编码中文改为走翻译函数。

### Changed / 变更

- Every hardcoded colour in the stylesheets now resolves through theme tokens, so palettes and dark mode apply consistently instead of leaving cream blocks behind.
- 样式表中所有硬编码颜色改为主题变量，切换配色与暗色时不再残留米色块。
- Dynamic strings use whole sentences with placeholders rather than glued Chinese measure words, so English word order and punctuation hold.
- 动态文案改用带占位符的整句，不再拼接中文量词，英文语序与标点正确。

### Fixed / 修复

- Dark mode showed near-white blocks and unreadable text in menus, settings tabs, the About cards and the records window.
- 修复暗色模式下菜单、设置页标签、关于卡片与聊天记录窗出现亮色块、文字看不清的问题。
- The blush palette left several surfaces on the classic cream colour.
- 修复樱粉配色下部分区域仍是原版米色的问题。
- The titlebar did not follow theme changes, and a failed theme call was silently swallowed.
- 修复标题栏不跟随主题切换、主题调用失败被静默忽略的问题。
- With "hide the main window while capturing" enabled, the screenshot could still contain Qbird mid fade-out.
- 修复开启「截图时隐藏主窗口」后画面里仍出现 Qbird 的问题。
- The notice overlay's dismiss button always showed Chinese, because its label was never applied from the dictionary.
- 修复通知浮层「忽略全部」按钮始终显示中文的问题（文案从未被赋值）。

## [0.1.18] - 2026-12-06

### Added / 新增

- WeChat-style multi-select forwarding for direct and group chats: forward a batch of messages as one bundled chat-log card (merged) or as individual messages (one by one), preserving images and files.
- 微信式多选转发：单聊与群聊均可将多条消息打包为一张聊天记录卡片（合并转发），或逐条原样转发，图片与文件都会一并转发。
- A two-pane forward target picker with search, recent targets and a message preview, plus an optional note.
- 双栏转发目标选择器：支持搜索、最近转发与消息预览，并可附一句留言。
- Group owners and admins can mention everyone with a single `@所有人` entry; ordinary members do not see it.
- 群主与管理员可通过 `@所有人` 一键提及全体成员；普通成员不显示该项。
- Incoming file offers raise a notification once per offer, so the recipient sees a prompt without spamming on retries.
- 文件请求到达时提醒接收方，且同一请求只提醒一次，重试不会重复刷屏。
- A unified pending banner groups mentions, files to receive and unread chats under the chat header; it stays on one line until expanded.
- 会话标题下方新增统一待处理横幅，按提及、待接收文件与未读消息分组，默认收起为一行。

### Changed / 变更

- Selected `@mentions` in the composer are atomic chips: backspace removes them whole instead of one character at a time.
- 输入框中选中的 `@提及` 为原子节点：退格会整体删除，不会逐字删除。
- A completed file bubble offers _Open file_ and _Show in folder_; image bubbles keep _Preview_.
- 已完成的文件气泡提供「打开文件」与「打开文件夹」；图片气泡仍为「预览」。

### Fixed / 修复

- The everyone mention no longer renders a double at sign (`@@所有人`).
- 修复 `@所有人` 显示为双 `@`（`@@所有人`）的问题。
- Deferred file offers no longer block later messages from being notified.
- 修复待确认的文件请求阻塞后续消息通知的问题。
- After the recipient accepts a file, the sender sees a centred "recipient received the file" receipt.
- 接收方接收文件后，发送方会看到居中的「对方已接收文件」提示。

## [0.1.17] - 2026-12-04

> [!WARNING]
> **Breaking compatibility / 兼容性警告:** Qbird 0.1.17 introduces a unified mixed text-and-image message format and is **NOT compatible with older releases**. Both peers must run 0.1.17 or newer to exchange mixed messages correctly; older clients may misparse or fail to display them. Upgrade every device before using mixed content.
> **重要：** Qbird 0.1.17 引入统一图文混排消息格式，**与旧版本不兼容**。通信双方都必须升级到 0.1.17 或更高版本，否则旧客户端可能无法显示或错误解析新格式消息。请先升级所有设备，再使用图文混排功能。

### Added / 新增

- Mixed text-and-image messages in direct and group chats: text and images stay in one bubble in their original order. The unified wire format is supported starting in this release; both ends must use a supporting version.
- 单聊和群聊现支持图文混排消息：文字与图片按原始顺序显示在同一气泡中。统一消息格式自本版本起支持，通信双方均需使用支持该格式的版本。
- Saved stickers insert inline at the caret like built-in emoji: add several, type between them, and send everything together in one message.
- 收藏表情可像内置 emoji 一样插入光标位置：可连续插入多个、在表情之间输入文字，最后一起发送。
- Sticker import/export with favourite groups, a group selector in the picker, and management actions (send / move / move back to favourites / delete with confirmation).
- 贴纸支持导入导出与收藏分组，选择器内可切换分组，并提供发送、移动、移回收藏及删除（带确认）等管理操作。
- HEIC/HEIF sticker import is transcoded to PNG by the Rust backend and downscaled to stay under the 512 KiB limit.
- 贴纸支持 HEIC/HEIF 导入：Rust 后端转码为 PNG 并降采样，确保不超过 512 KiB。
- Save a received image as a sticker from its right-click menu; saved stickers refresh immediately in the picker and workspace gallery.
- 图片右键菜单可「存为贴纸」；保存后表情面板与工作区画廊立即刷新。
- Saved stickers are also available in the workspace settings gallery.
- 工作区设置中也可查看收藏表情。
- Screenshot and annotation overlay: multi-monitor and high-DPI virtual-desktop capture, window picking, a draggable toolbar with remembered position, and an option to keep the main window visible while capturing.
- 截图标注浮层：支持多显示器与高 DPI 虚拟桌面截图、窗口拾取、可拖拽且记住位置的工具栏，以及截图时保留主窗口的选项。
- Annotation tools: freehand drawing, shapes, text, live-preview mosaic, PixPin-style reverse mask, colour picker, a localised overlay and save-as.
- 标注工具：自由绘制、形状、文字、实时预览马赛克、PixPin 反向蒙版、取色器、本地化浮层及另存为。
- Group administrator role and a full group settings panel with notice card and member list.
- 群聊管理员角色，以及含公告卡和成员列表的完整群设置面板。
- Multi-select contact picker for inviting members; new members receive recent history when they join.
- 多选联系人邀请入群；新成员入群后会收到近期消息。
- Direct-chat info sidebar and a contact profile card opened from the conversation.
- 单聊信息侧栏，以及从会话打开的联系人资料卡。
- Full user archive export/import for migration between machines.
- 全量用户档案导出/导入，支持在新旧机器间迁移。
- Quoted replies in direct chats, an unread `@me` banner in group chats, and a DM alert preference with popup and grouped notifications.
- 单聊引用回复、群聊未读 `@me` 横幅，以及私信提醒偏好、弹窗与合并通知。
- Ring progress and live speed for file transfers; pause/resume an in-flight transfer, and cancel transfers even after the recall window.
- 文件传输显示环形进度与实时速度；支持暂停/恢复传输，超过撤回窗口后仍可取消。
- Encrypted chat export from the records window with conversation and time-range selection, plus full-history search.
- 聊天记录窗口支持按会话与时间范围导出加密聊天记录，并提供全历史搜索。
- One running instance per machine.
- 同一台机器只允许运行一个实例。

### Changed / 变更

- QQ-style conversation sidebar and header rework; group conversations are marked in the list, the expand handle is hover-revealed, and the member picker is a centered two-column modal.
- QQ 风格会话侧栏与头部改版；会话列表标记群聊，展开手柄悬浮显示，成员选择器改为居中双列弹窗。
- Composer spacing and sticker-picker layout tightened; image attachment chips are now compact thumbnails without filename, remove button or reorder arrows.
- 输入区间距与表情面板布局收紧；图片附件 chip 精简为缩略图，不再显示文件名、删除按钮和排序箭头。
- Image bubbles no longer show size/completion captions, and image-only messages no longer report "added to pending attachments".
- 图片气泡不再显示大小/完成状态文案，纯图片消息不再提示「已加入待发送」。
- Group message metadata shows the sender nickname on the same line as the timestamp, next to the avatar.
- 群聊昵称与时间同行显示，并紧贴头像。
- Frontend reformatted with Prettier; hand-written source files are excluded from auto-formatting to keep diffs minimal.
- 前端统一 Prettier 格式化；手写风格的源文件加入排除列表以保持最小 diff。

### Fixed / 修复

- Toggling the sidebar no longer repaints the whole shell (no flash) and no longer clears the open conversation's message list.
- 切换侧栏不再整页重绘（消除闪烁），也不会清空当前会话的聊天记录。
- Saved stickers work in group chats; repeated clicks insert multiple copies instead of being de-duplicated by path; composer rebuilds keep inline stickers and their position relative to text.
- 收藏表情可在群聊发送；连续点击可插入多个副本（不再按路径去重）；页面重建后内联表情及其与文字的相对位置保持不变。
- Right-click "add sticker" now refreshes backend state reliably, and an emptied sticker group can be filled again.
- 右键「添加表情」稳定刷新后端状态；表情删空后仍可继续添加。
- Inline GIF attachment preview regression coverage and local preview fixes.
- 补齐内联 GIF 附件预览的回归测试并修复本地预览。
- Chat records window loads and closes reliably; the history guard no longer stays locked after reopening a conversation.
- 聊天记录窗口加载与关闭更可靠；重新打开会话后历史加载锁不会残留。
- Screenshot overlay closes even when the IPC reply is lost, restores the dim layer when leaving window-hover mode, and fixes hover drawing and overlay localisation.
- 截图浮层在 IPC 回复丢失时也能关闭，退出窗口悬停模式时恢复遮罩；修复悬停绘制与浮层本地化。
- Leaving or dissolving a group now requires confirmation; an empty profile nickname no longer announces a name.
- 退出或解散群聊增加确认；空昵称不再播报名字。
- LAN contact requests, offline recall delivery and avatar sync fixed; unfinished More-menu placeholders hidden in all locales.
- 修复局域网联系人请求、离线撤回补发与头像同步；所有语言隐藏「更多」菜单的未完成占位项。

## [0.1.16] - 2026-11-23

### Added / 新增

- Encrypted chat export: select conversations (direct/group/self) and a time range, then export each as an encrypted `.qchat` file from the chat-records window.
- 加密聊天导出：在聊天记录窗口选择会话（单聊/群聊/自聊）和时间范围，将每个会话导出为加密的 `.qchat` 文件。
- Full-history search in the chat-records window, with search navigation across matching messages.
- 聊天记录窗口支持全历史搜索，可在匹配的消息之间跳转导航。
- Avatars now appear beside chat bubbles in direct and group chats.
- 单聊和群聊的消息气泡旁现在显示头像。

### Fixed / 修复

- Offline message recalls are re-delivered and applied when the peer reconnects, and the original message shows a recall notice; chat avatars stay in sync across peers.
- 离线撤回会在对端重新上线后补发并生效，原消息显示撤回提示；聊天头像在对端之间保持同步。
- LAN contact requests are repaired: presence probing and request handling now complete reliably instead of failing silently.
- 修复局域网联系人请求：在线探测与请求处理现在可靠完成，不再静默失败。
- The chat-records window keeps its window controls usable when a load fails, and surfaces the failure message.
- 聊天记录窗口在加载失败时仍保留可用的窗口控件，并显示失败原因。
- The unfinished "user backup" and "user restore" placeholders are hidden from the More menu in all locales; chat backup/restore behavior is unchanged.
- 在所有语言的“更多”菜单中隐藏尚未完成的“用户备份”和“用户还原”占位项；聊天备份/还原行为不变。

## [0.1.15] - 2026-11-22

### Fixed

- Format-2 backups now restore correctly: `parse_bundle` strips the payload header before handing the snapshot to SQLite, fixing the "file is not a database" failure on restore.
- Fresh installs no longer report "directory missing" for attachment receive folders; they are created at startup.
- Chat records window: close button works (WebviewWindow close) and load failures show a visible message; per-message local delete added in direct/group/self chats via right-click.
- Right-click "hide conversation" now reports success/failure instead of failing silently; text export moved into the chat-records window.
- Listener startup failures are logged with the underlying error and fall back to a random port; last-resort failures are clearly logged.
- Backup/restore/archive button failures surface their reason instead of disappearing.
- Legacy-data migration records its source and shows a one-time notice, so old records on a fresh install are explainable.

### Added

- File logging subsystem (`logs/qbird.log` with rotation and a panic hook) and a log viewer in Debug settings.
- Message timestamps in direct/group/self chats with a "show seconds" setting; the records window honors it.
- Dedicated "Chat Backup & Restore" settings tab; the duplicate archive module was merged into it.
- Export wizard: pick conversations (direct/group/self, select all) and a time range; each selected conversation exports as an encrypted `.qchat` file.
- User backups (format 2) now include chat attachment files (up to 512 MB total) and restore them with database path remapping.
- Address book: contacts renamed, context menus (message / remove contact / leave group) and local contact removal.

## [0.1.14]

- International release preparation, badges, cross-platform names and group controls.
