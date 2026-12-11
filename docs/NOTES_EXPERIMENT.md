# 实验功能：便签/待办（Notes & Todos）

> 状态：实验中，默认关闭。入口由设置 → 实验功能 → 「便签/待办（实验）」控制，关闭后聊天界面无任何便签入口。

## 能力范围

1. **转发到便签/待办**：聊天多选消息 → 转发面板顶部「转到便签/待办」→ 生成一条便签或待办，保留来源引用（会话 + 每条消息 id/发送人/预览），图片随消息复制为便签附件。
2. **便签中心**（`notes.html` 独立窗口）：列表/搜索/筛选、编辑（300ms 防抖自动落库）、待办勾选、贴图查看与删除、来源引用「查看上下文」跳回原聊天记录并高亮。
3. **钉到桌面**（`sticky.html`）：无边框、置顶、不进任务栏的小窗；位置/大小持久化；应用重启后自动恢复钉住状态；「取消钉住」才解除（关闭整个应用不会解除）。
4. **提醒**：一次性定时提醒 + 可选重复提醒（每 30 分钟/每小时/每天，下限 5 分钟），支持「10 分钟后提醒」；仅应用运行时触发，错过的提醒下次启动补提示一次。提醒走现有 `notice` 弹窗 + 托盘，点「查看」打开便签中心并定位到该条。

## 架构与解耦

- 数据：独立 `notes.db`（WAL + synchronous=FULL）与 `notes_attachments/<item_id>/`，与聊天主库零共享。图片写入采用 临时文件 + fsync + rename 原子落盘；启动 `PRAGMA quick_check` 失败时隔离坏库（`.corrupt-时间戳`）并重建，不影响聊天。
- 后端：`note_store.rs`（数据层 + 单测）、`notes.rs`（命令层 + 便签/桌面窗构建）、`notes_reminder.rs`（15s 扫描调度，先持久化新触发点再弹窗）。
- 前端：`notes_window.ts`、`sticky_window.ts`、各自 boot/入口 HTML、`notes.css`；`notes_bridge.ts` 是与主程序的唯一交界面。
- 主程序仅 4 处薄接缝：转发面板目标注入（`forward_flow.ts`）、单聊/群聊钩子（`direct_chat.ts` / `group_chat.ts`）、`qbird://goto-message` 监听与实验开关（`main.ts`）、更多菜单入口（`more_menu.ts`）；通知侧复用 `notice` 管线（`notify.ts` 增加 `note` 类型）。

## 取舍/移除步骤

1. 设置中关闭实验（隐藏入口）。
2. 删除文件：`src-tauri/src/note_store.rs`、`notes.rs`、`notes_reminder.rs`，`src/notes_bridge.ts`、`notes_window.ts`、`sticky_window.ts`、`boot_notes.ts`、`boot_sticky.ts`、`notes.css`，`notes.html`、`sticky.html`，`scripts/notes-bridge.test.mjs`。
3. 回退 4 处接缝与 `vite.config.ts`、`package.json`（verify）、`notify.ts`、`i18n.ts` 中的相关条目；`lib.rs` 移除模块声明、命令注册、`NoteState` 管理与调度启动。
4. 用户数据处置：删除 `notes.db`、`notes_attachments/`（可先保留以便回滚）。

## 已知边界（实验版）

- 提醒仅在 Qbird 运行时触发（含托盘驻留）；系统级提醒未实现。
- 消息被删除/清库后「查看上下文」会提示跳转失败，便签内文本快照仍保留。
- 便签正文为纯文本 + 图片；富文本、重复周期自定义、多设备同步均未实现。
