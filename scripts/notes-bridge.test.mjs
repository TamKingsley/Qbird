import assert from "node:assert/strict";
import test from "node:test";
import { buildNoteDraft } from "../src/notes_draft.ts";

const item = (over = {}) => ({
  id: "m1",
  sender_name: "张三",
  created_at: 1700000000,
  body: "记得买牛奶",
  kind: "text",
  file_name: null,
  ...over,
});

test("buildNoteDraft formats text items with refs and auto title", () => {
  const draft = buildNoteDraft({
    items: [item(), item({ id: "m2", body: "还有面包" })],
    merged: false,
    comment: "",
    title: "",
    kind: "note",
  });
  assert.equal(draft.title, "记得买牛奶");
  assert.equal(draft.body, "张三：记得买牛奶\n\n张三：还有面包");
  assert.deepEqual(
    draft.refs.map((ref) => ref.messageId),
    ["m1", "m2"],
  );
  assert.equal(draft.imageParts.length, 0);
});

test("buildNoteDraft merges consecutive same-sender lines when merged", () => {
  const draft = buildNoteDraft({
    items: [
      item(),
      item({ id: "m2", body: "还有面包" }),
      item({ id: "m3", sender_name: "李四", body: "收到" }),
    ],
    merged: true,
    comment: "先记下来",
    title: "购物清单",
    kind: "todo",
  });
  assert.equal(draft.title, "购物清单");
  assert.equal(draft.body, "张三：记得买牛奶\n还有面包\n\n李四：收到\n\n留言：先记下来");
});

test("buildNoteDraft splits image and file parts", () => {
  const draft = buildNoteDraft({
    items: [
      item({
        body: "",
        parts: [
          { kind: "text", text: "看这张图" },
          { kind: "file", message_id: "img1", file_name: "photo.png", body: "recv/photo.png" },
          { kind: "file", message_id: "f1", file_name: "report.pdf", body: "recv/report.pdf" },
        ],
      }),
    ],
    merged: false,
    comment: "",
    title: "",
    kind: "note",
  });
  assert.equal(draft.body, "张三：看这张图\n[文件] report.pdf");
  assert.deepEqual(draft.imageParts, [{ messageId: "img1", fileName: "photo.png" }]);
  assert.equal(draft.refs[0].preview, "看这张图");
});

test("buildNoteDraft image-only item keeps a placeholder line", () => {
  const draft = buildNoteDraft({
    items: [
      item({
        body: "",
        parts: [
          { kind: "file", message_id: "img1", file_name: "photo.png", body: "recv/photo.png" },
        ],
      }),
    ],
    merged: false,
    comment: "",
    title: "",
    kind: "note",
  });
  assert.equal(draft.body, "张三：[图片]");
  assert.equal(draft.title, "[图片]");
});
