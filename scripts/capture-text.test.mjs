import assert from "node:assert/strict";
import test from "node:test";
import { drawNumber, drawText, measureText, TEXT_COLORS, TEXT_FONTS } from "../src/capture_text_geometry.ts";

function mockCtx() {
  const calls = [];
  const ctx = { measureText: (text) => ({ width: text.length * 10 }) };
  for (const name of ["save", "restore", "beginPath", "arc", "fill", "fillText"]) {
    ctx[name] = (...args) => calls.push([name, ...args]);
  }
  return { ctx, calls };
}

const textOp = {
  tool: "text",
  data: { x: 10, y: 20, text: "Hello", color: "#fff", size: 24, bold: true, italic: false, font: "Arial" },
};

test("text draws with bold font and top baseline", () => {
  const { ctx, calls } = mockCtx();
  drawText(ctx, textOp);
  assert.equal(ctx.font, "bold 24px Arial");
  assert.equal(ctx.textBaseline, "top");
  assert.deepEqual(calls.find((c) => c[0] === "fillText"), ["fillText", "Hello", 10, 20]);
});

test("number draws a filled circle and centered label", () => {
  const { ctx, calls } = mockCtx();
  drawNumber(ctx, { tool: "number", data: { x: 50, y: 50, value: 3, color: "#ef4444", size: 20 } });
  assert.deepEqual(calls.find((c) => c[0] === "arc"), ["arc", 50, 50, 16, 0, Math.PI * 2]);
  assert.deepEqual(calls.find((c) => c[0] === "fillText"), ["fillText", "3", 50, 51]);
  assert.equal(calls.filter((c) => c[0] === "fill").length, 1);
});

test("measureText returns width and line height", () => {
  assert.deepEqual(measureText({ measureText: (t) => ({ width: t.length * 8 }) }, textOp.data), {
    w: 40,
    h: 31.200000000000003,
  });
});

test("text palette and font list have distinct entries", () => {
  assert.equal(new Set(TEXT_COLORS).size, TEXT_COLORS.length);
  assert.equal(new Set(TEXT_FONTS).size, TEXT_FONTS.length);
});
