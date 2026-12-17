# 实验功能：好友圈（Moments）

> 状态：实验中，默认关闭。入口由 设置 → 实验功能 →「在侧边栏显示好友圈入口（实验）」控制；关闭后主程序没有任何好友圈入口。

## 核心模型：发起方单一真相源

与聊天记录、任务（多副本复制）不同，好友圈的**唯一写入方是动态作者**：

- 自己发布的动态、图片、点赞、评论只写入作者本机的 `moments.db` 与 `moments_attachments/`。
- 其他人**不落库**：好友打开好友圈时通过已认证的 P2P 通道向每位已确认联系人发起 `Pull`，作者按请求的指纹与动态**当前**可见性过滤后返回快照；快照只存在内存，重启即清空。
- 点赞/评论回传给作者，由作者校验可见性后写入自己的库；改可见范围或删除时广播 `Invalidate`，对方丢弃内存副本，不会继续展示已私密/已删除的内容。
- 非好友无法拉取：TLS 通道本身要求已确认联系人，作者端再用认证过的指纹二次过滤。

可见范围：`公开`（全部已确认好友）/ `仅好友` / `指定分组` / `指定好友`（精确指纹）/ `私密`（仅自己）。身份识别全程使用指纹：TLS 通道要求已确认联系人，作者端再用认证过的指纹二次过滤，非好友无法拉取。`指定分组` 在发布/改设置时由作者把选中的分组名解析为当时组内已确认好友的指纹并固化（分组是本地标签，不能让对方按名字解释）；`指定好友` 直接存指纹。改成私密/删除后立即对所有快照生效。

评论可回复与被回复：回复指向同一动态的某条评论，作者端校验目标有效性。删除自己的评论采用软删除（保留墓碑），回复仍可解析目标，界面显示「该评论已被删除」，避免回复链断裂。

## 能力范围

1. 发布：纯文字或文字 + 最多 9 张图片，微信式九宫格（1 张大图、2 张并排、3+ 三列），可拖拽排序、逐张删除。
2. 互动：点赞（再点取消）、评论；点赞区按微信样式展示点赞者头像（走现有联系人头像通道）。
3. 提醒：非强提醒。仅侧边栏一个小圆点，无弹窗/响铃/托盘。可设置 `all` / `followed`（仅关注的人）/ `off`（不提醒）。
4. 展示：嵌入主程序（iframe）或独立窗口，与便签/任务共用 `ui_panel_mode` 开关。
5. 归档：导出为自己身份指纹绑定的 JSON 归档（含缩略图）；导入前先 `inspect` 校验指纹，匹配当前身份才允许导入，否则拒绝。

## 架构与解耦

- 数据：`moments.db`（WAL + synchronous=FULL）与 `moments_attachments/<post_id>/`。打开失败或 `quick_check` 失败会隔离坏库并重建，不影响聊天。
- 后端：`moments_store.rs`（数据层 + 单测）、`moments_sync.rs`（P2P 控制层：Pull/Snapshot/React/Invalidate + 内存快照缓存）、`moments.rs`（命令层 + 窗口/归档）。
- 协议：仅新增 `Payload::MomentsEvent` 一个变体，带独立的 `MAX_MOMENTS_BODY`（170KB）预算；控制数据，不进聊天历史、不计未读。
- 主程序接缝（很少）：实验开关（`app_state.rs` 的 `ExperimentSettings.moments`）、`main.ts` 的导航入口/iframe/红点监听/实验设置项、`vite.config.ts` 的页面入口、命令注册（`lib.rs`）、通知侧仅发 `qbird://moments-changed` 与 `qbird://moments-badge` 两个事件。
- 前端：`moments.html`、`moments_window.ts`、`moments.css`、`moments_bridge.ts`；与其他实验功能零 import 依赖。

## 取舍/移除步骤

1. 设置中关闭实验（隐藏入口与提醒）。
2. 删除文件：`src-tauri/src/moments_store.rs`、`moments_sync.rs`、`moments.rs`，`src/moments_bridge.ts`、`moments_window.ts`、`moments.css`、`moments.html`，`docs/moments-prototype.html`、`scripts/moments-bridge.test.mjs`、`docs/MOMENTS_EXPERIMENT.md`。
3. 回退接缝：`protocol.rs`（变体 + 校验 + 常量）、`chat_transport.rs`（接收分支 + 发送函数）、`app_state.rs`（实验开关）、`lib.rs`（模块声明/命令注册/状态初始化）、`main.ts`、`i18n.ts`、`style.css`（小红点）、`vite.config.ts`、`package.json`（测试脚本）。
4. 用户数据处置：删除 `moments.db`、`moments_attachments/`（可先保留以便回滚）。

## 已知边界（实验版）

- 作者离线时，好友只能看到上一次内存中的快照；重启应用后内存快照清空，需等待作者上线后刷新。
- 不传原图：P2P 快照只带缩略图，点开查看的是缩略图大图；原图保留在作者本机。
- 归档为 JSON（含缩略图），不含原图文件；绑定身份指纹，不能跨身份导入。
- 提醒仅在应用运行时更新红点；没有系统级通知。
- 点对点可见，非好友不可见；这不是公网公开朋友圈。
