import assert from "node:assert/strict";
import test from "node:test";
import {
  escapeHtml,
  hasMarkdown,
  renderInline,
  renderMarkdown,
  safeLinkUrl,
} from "../src/markdown.ts";

test("escapeHtml neutralizes every angle bracket, ampersand and quote", () => {
  assert.equal(
    escapeHtml(`<a href="x">&'</a>`),
    "&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;",
  );
});

test("plain chat lines survive verbatim with line breaks", () => {
  const html = renderMarkdown("我：CES\n测试");
  assert.equal(html, "<p>我：CES<br>测试</p>");
});

test("source text can never inject HTML", () => {
  const html = renderMarkdown("<img src=x onerror=alert(1)>");
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;img"));
});

test("headings render with capped levels", () => {
  assert.equal(renderMarkdown("# 标题"), "<h1>标题</h1>");
  assert.equal(renderMarkdown("###### 六级"), "<h6>六级</h6>");
});

test("emphasis, strike and inline code", () => {
  assert.equal(renderInline("**粗** *斜* ~~删~~"), "<strong>粗</strong> <em>斜</em> <del>删</del>");
  assert.equal(renderInline("用 `**x**` 表示粗体"), "用 <code>**x**</code> 表示粗体");
});

test("inline code content is escaped, not interpreted", () => {
  const html = renderInline("`<script>`");
  assert.ok(html.includes("<code>&lt;script&gt;</code>"));
  assert.ok(!html.includes("<script>"));
});

test("fenced code blocks keep content literal", () => {
  const html = renderMarkdown("```\n<b>**raw**</b>\n```");
  assert.equal(html, "<pre><code>&lt;b&gt;**raw**&lt;/b&gt;</code></pre>");
});

test("lists and blockquotes group consecutive lines", () => {
  assert.equal(renderMarkdown("- 一\n- 二"), "<ul><li>一</li><li>二</li></ul>");
  assert.equal(renderMarkdown("1. 一\n2. 二"), "<ol><li>一</li><li>二</li></ol>");
  assert.equal(renderMarkdown("> 引用\n> 第二行"), "<blockquote>引用<br>第二行</blockquote>");
});

test("links only allow http/https/mailto", () => {
  assert.equal(safeLinkUrl("https://example.com"), "https://example.com");
  assert.equal(safeLinkUrl("mailto:a@b.com"), "mailto:a@b.com");
  assert.equal(safeLinkUrl("javascript:alert(1)"), null);
  assert.equal(safeLinkUrl("data:text/html,x"), null);
  const good = renderInline("[站点](https://example.com)");
  assert.ok(good.includes('href="https://example.com"'));
  const bad = renderInline("[点我](javascript:alert(1))");
  assert.ok(!bad.includes("href="));
  assert.ok(bad.includes("点我"));
});

test("hasMarkdown distinguishes formatted text from plain lines", () => {
  assert.equal(hasMarkdown("# 标题"), true);
  assert.equal(hasMarkdown("普通一行"), false);
  assert.equal(hasMarkdown("我：CES 测试"), false);
});

test("GFM task lists render unchecked and checked boxes", () => {
  const html = renderMarkdown("- [ ] 待办事项\n- [x] 已完成\n- [X] 大写也完成");
  assert.ok(html.includes('class="md-task-list"'));
  assert.ok(
    html.includes(
      'class="md-task"><span class="md-task-box" aria-hidden="true"></span><span>待办事项</span>',
    ),
  );
  assert.ok(
    html.includes(
      'class="md-task"><span class="md-task-box checked" aria-hidden="true">✓</span><span>已完成</span>',
    ),
  );
  assert.ok(
    html.includes(
      '<span class="md-task-box checked" aria-hidden="true">✓</span><span>大写也完成</span>',
    ),
  );
});

test("task list items still render inline markdown and stay escaped", () => {
  const html = renderMarkdown("- [x] **粗体** <img src=x onerror=alert(1)>");
  assert.ok(html.includes("<strong>粗体</strong>"));
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;img"));
});

test("plain bullets and task items can coexist in one list", () => {
  const html = renderMarkdown("- 普通项\n- [ ] 任务项");
  assert.equal((html.match(/<ul class="md-task-list">/g) ?? []).length, 1);
  assert.ok(html.includes("<li>普通项</li>"));
  assert.ok(html.includes('class="md-task"'));
});

test("hasMarkdown recognizes task lists", () => {
  assert.equal(hasMarkdown("- [ ] 任务"), true);
});

test("link query strings are escaped exactly once", () => {
  // Regression: the URL inside an already-escaped fragment was escaped again,
  // turning `&` into `&amp;amp;` and corrupting multi-parameter links.
  const html = renderInline("[地图](https://example.com/?x=1&y=2)");
  assert.equal(
    html,
    '<a href="https://example.com/?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">地图</a>',
  );
  assert.ok(!html.includes("&amp;amp;"));
});

test("link labels and urls stay escaped while query strings stay intact", () => {
  // Angle brackets in the label stay escaped; a raw `<` never becomes a tag.
  const html = renderInline("[<b>a</b>](https://example.com/a?x=1&y=2)");
  assert.equal(
    html,
    '<a href="https://example.com/a?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">&lt;b&gt;a&lt;/b&gt;</a>',
  );
  // Unsafe schemes are still dropped and keep only the escaped label.
  assert.equal(renderInline("[点我](javascript:alert)"), "点我");
});
