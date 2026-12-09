# Qbird 预览插件接口（api 1，只读）

Qbird 不内置 docx、pptx、xlsx、ofd 等查看器。这些格式由**本地安装的预览插件**在右侧工作区渲染。
当前版本只做**只读预览**：插件不能写回附件，不能访问聊天记录、身份密钥、数据库或网络。

## 1. 插件目录

```
<应用数据目录>/plugins/<插件 id>/
  plugin.json
  <入口>.html
```

用户通过「设置 → 插件」把整个目录复制进来，有两种入口：

- **从文件夹安装…**：选中直接包含 `plugin.json` 的目录。
- **从 zip 安装…**：选中压缩包，宿主解压到临时暂存目录，找到 `plugin.json` 所在层（压缩包若把内容包在一层目录里也能识别，出现多个候选则拒绝），再走和文件夹安装完全相同的校验。暂存目录在成功或失败后都会被删除。

两种入口共用同一套限制，任一超限即拒绝且不留下半成品：最多 200 个文件、合计 16 MiB（解压后）、层级不超过 4 层、不允许符号链接、不允许绝对路径或 `..`。同一 id 已存在时拒绝覆盖。

## 2. plugin.json

```json
{
  "id": "org.qbird.office-preview",
  "name": "Office 预览",
  "version": "1.0.0",
  "api": 1,
  "runtime": "sandbox-iframe",
  "contributes": {
    "preview": [
      { "extensions": ["docx"], "entry": "docx.html", "maxBytes": 8388608 },
      { "extensions": ["xlsx", "csv"], "entry": "sheet.html" }
    ]
  },
  "capabilities": [],
  "limits": { "timeoutMs": 15000 }
}
```

| 字段           | 必填 | 规则                                                                |
| -------------- | ---- | ------------------------------------------------------------------- |
| `id`           | 是   | 2–64 字符，小写字母/数字/`.`/`-`/`_`，以字母或数字开头；全局唯一    |
| `name`         | 是   | 1–64 个可见字符                                                     |
| `version`      | 是   | 1–32 字符，字母、数字、`.`、`-`、`+`                                |
| `api`          | 是   | 必须为 `1`                                                          |
| `runtime`      | 是   | 必须为 `sandbox-iframe`；宿主无法提供的运行时直接拒绝安装，不做降级 |
| `contributes`  | 是   | 只允许 `preview` 一种贡献点                                         |
| `capabilities` | 否   | 能力声明，默认 `[]`；当前版本没有可用能力，出现任何名字都会拒绝安装 |
| `limits`       | 否   | `timeoutMs` 为插件无响应判定，1000–60000，默认 10000                |

`contributes.preview` 为 1–8 条规则，每条：

| 字段         | 必填 | 规则                                                                                 |
| ------------ | ---- | ------------------------------------------------------------------------------------ |
| `extensions` | 是   | 1–8 个小写扩展名（字母/数字，1–16 字符），全局不可重复                               |
| `entry`      | 是   | 相对路径，`.html`/`.htm` 结尾，不得包含 `..`、绝对路径或空片段；文件须存在且 ≤ 8 MiB |
| `maxBytes`   | 否   | 该规则愿意接收的附件上限，1–8388608，默认 8388608；超过宿主上限直接拒绝安装          |

校验是 **fail-closed** 的：未知字段、未知能力、无法提供的运行时、超限的预算，都会让安装失败并给出原因，不会静默忽略。

入口文件应当是**自包含 HTML**（脚本与样式内联）。宿主以 `qbird-plugin://` 协议加载入口，并给该响应单独下发
`default-src 'none'` 的 CSP；相对路径的外部脚本、样式、字体与网络请求都会被阻止。

> 为什么不用 `srcdoc`：`srcdoc` 文档会**继承**应用自身的 CSP（`tauri.conf.json` 里的 `default-src 'self'`），
> 插件的内联 `<script>` 与 `<style>` 会被直接拦掉，页面只会停在占位状态。走独立协议后，插件文档拥有自己的
> 策略容器，上述 CSP 才是唯一生效的策略。

## 3. 三层开关

插件是否真的接管某个附件，由三层条件同时成立决定：

```
插件总开关（设置 → 插件）
  && 该插件开关
  && 该扩展名开关
```

任一层关闭，宿主就当没有这个插件，按原有逻辑处理该文件。因此插件不需要知道自己是否被禁用，
也不存在“绕过设置页”的分派路径。

## 4. 宿主与插件的通信

1. 用户在右侧工作区打开一个已完成的附件，扩展名命中规则且三层开关都打开时，宿主创建
   `<iframe sandbox="allow-scripts">`（无同源权限），`src` 指向
   `qbird-plugin://<plugin-id>/<entry>`（Windows 下展开为 `http://qbird-plugin.localhost/<plugin-id>/<entry>`）。
   地址由 `convertFileSrc` 生成，整条相对路径会被百分号编码（分隔符也是 `%2F`），宿主在解析前
   先解码一次，再逐段校验；解码后仍含 `..`、反斜杠或残留 `%` 的请求一律拒绝。
   该响应只带自己的 CSP，不继承应用策略；除插件目录内的文件外，协议不提供任何路径。
2. iframe 触发 `load` 后，宿主向插件发送一次消息：

```js
{
  type: "qbird:preview",
  token: "<每次实例随机>",
  name: "季度报告.docx",
  bytes: ArrayBuffer,
  theme: {
    palette: "blush",          // "classic" | "blush"
    mode: "light",             // "light" | "dark"
    tokens: { bg: "#fff8fb", surface: "#fdfaff", text: "#3d3038", accent: "#b8567b", ... }
  }
}
```

`bytes` 是文件原始字节，别无其他数据；文件大于命中规则的 `maxBytes` 时不会调用插件。

3. 插件渲染完（或失败）后回一条消息，**必须带同样的 `token`**：

```js
parent.postMessage({ type: "qbird:ready", token }, "*");
parent.postMessage({ type: "qbird:error", token, message: "无法解析该文档" }, "*");
```

宿主只接受同时满足三个条件的消息：`event.source` 是本实例的 frame、`token` 完全一致、`type` 属于上面两种。其他消息一律忽略，不改变状态。

`token` 的作用是让宿主能把“这个 frame 的回报”和“任何别的 frame 的回报”区分开——同一个页面可能同时开着多个插件标签。

4. 超时与故障面板：从 `load` 起计时（取 manifest 的 `limits.timeoutMs`，缺省 10 秒）。

| 情形               | 宿主表现                                                            |
| ------------------ | ------------------------------------------------------------------- |
| 收到 `qbird:ready` | 正常显示，计时停止                                                  |
| 收到 `qbird:error` | 覆盖显示「插件报错」+ 插件给的原因 + 重试 / 仍然显示                |
| 到时仍无任何回报   | 覆盖显示「插件无响应」+ 重试 / 仍然显示                             |
| 关闭标签           | 清计时、移除监听、把 frame 指向 `about:blank`，插件侧定时器随之结束 |

「仍然显示」会撤掉覆盖层但保留 frame，所以不懂 `token` 握手的第三方插件不会被永久挡在外面；「重试」则重新跑一次加载流程，拿到新的 `token`。

最小示例：

```html
<!doctype html>
<html>
  <body>
    <div id="out"></div>
    <script>
      let token = "";
      window.addEventListener("message", (event) => {
        const data = event.data;
        if (!data || data.type !== "qbird:preview") return;
        token = data.token;
        const bytes = new Uint8Array(data.bytes);
        document.getElementById("out").textContent = data.name + " · " + bytes.length + " 字节";
        parent.postMessage({ type: "qbird:ready", token }, "*");
      });
      window.addEventListener("error", (event) => {
        parent.postMessage({ type: "qbird:error", token, message: String(event.message) }, "*");
      });
    </script>
  </body>
</html>
```

最后注册 `error` 那一步不是可选的：启动期抛异常而没有回报，宿主只能等到超时，用户看到的是「插件无响应」而不是真实原因。

### 主题

iframe 是不透明来源，插件读不到应用的样式表；里面的 `prefers-color-scheme` 反映的是操作系统，不是 Qbird。所以颜色由宿主在握手时一并发过去，`theme.tokens` 是**已经解析好的值**，不是变量名：

| 键              | 对应 `theme.css`   | 典型用途         |
| --------------- | ------------------ | ---------------- |
| `bg`            | `--bg`             | 页面底色、工具条 |
| `surface`       | `--surface`        | 内容纸面、卡片   |
| `surfaceWarm`   | `--surface-warm`   | 次级面板、页签底 |
| `surfaceSunken` | `--surface-sunken` | 凹陷区域         |
| `surfaceHover`  | `--surface-hover`  | 悬停态           |
| `line`          | `--line`           | 分隔线、网格线   |
| `text`          | `--text`           | 主文字           |
| `text2`         | `--text-2`         | 次要文字         |
| `text3`         | `--text-3`         | 提示文字         |
| `accent`        | `--accent`         | 选中、强调       |
| `accentSoft`    | `--accent-soft`    | 强调的浅色变体   |
| `accentWash`    | `--accent-wash`    | 强调底纹         |
| `accentTint`    | `--accent-tint`    | 强调的最浅底     |
| `onAccent`      | `--on-accent`      | 强调色上的文字   |
| `focusRing`     | `--focus-ring`     | 键盘焦点环       |

两条硬要求：

1. **必须能缺省**。旧版本宿主、或者开关没走到这条路径时会没有 `theme` 字段，插件要回落到自己的一套颜色，不能因为拿不到主题就白屏。
2. **主题会变**。用户改「主题配色」或「明暗模式」时，宿主会再发一条同 `token` 的消息重画已经打开的预览：

```js
{ type: "qbird:theme", token, theme: { palette, mode, tokens } }
```

官方 SDK 把这两件事都做了：收到主题后把值挂成 `--qb-*`（`bg` → `--qb-bg`，`surfaceWarm` → `--qb-surface-warm`），设置 `data-qb-mode` 与 `color-scheme`，并暴露 `onTheme(cb)` 供自绘画布重绘。插件侧只需要写 `var(--qb-surface, #fffdfa)` 这样的回落写法。

## 5. 安全边界

- 隔离：`sandbox="allow-scripts"`，无 `allow-same-origin`，插件处于不透明源，读不到宿主页面、存储或 Tauri API。
- 网络：响应头 `default-src 'none'; connect-src 'none'`，禁止 fetch/XHR/外链资源；需要字体的查看器必须内联 base64。
- 协议：`qbird-plugin://` 只读、按插件目录限定；解码一次后仍含 `..`、反斜杠或残留 `%` 的请求拒绝；每次响应带 `nosniff` 与 `no-store`。
- 数据：只传被预览文件的字节；不传文件名之外的信息（路径、联系人、指纹、群成员均不提供）。
- 故障隔离：插件异常或超时只影响该面板，主界面与其他会话不受影响。
- 安装：仅本地来源（文件夹或 zip）；不支持远程 URL、市场或自动更新；解压有文件数、体积、层级与符号链接限制；移除需二次确认。
- 只读：当前不提供写回接口；编辑能力需另立权限模型（写回授权、临时文件、覆盖确认）后再实现。

## 6. 分发与示例

示例插件见 `docs/plugins/qdemo-preview/`：它声明扩展名 `qdemo`、`qdemo2`，把收到的字节以十六进制片段显示。
把该文件夹通过设置页安装后，给任意 `*.qdemo` 文件点“预览”即可验证链路；`qdemo2` 用来验证逐格式开关。

契约的机器可读版本见 `docs/PLUGIN.schema.json`。

不支持的能力（本版）：网络、写回、Worker 运行时、插件市场、插件间通信、原生 DLL 插件。
