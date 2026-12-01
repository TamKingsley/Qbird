import assert from "node:assert/strict";
import test from "node:test";
import { createEditorState, EditHistory, isDrawTool } from "../src/capture_editor.ts";

const op = (tool) => ({ tool, data: { x: 1 } });

test("editor starts in select mode", () => {
  const state = createEditorState();
  assert.equal(state.tool, "select");
  assert.equal(state.history.canUndo, false);
  assert.equal(state.history.canRedo, false);
});

test("history undo/redo round-trips operations", () => {
  const h = new EditHistory();
  h.push(op("rect"));
  h.push(op("pen"));
  assert.equal(h.size, 2);
  assert.deepEqual(h.undo(), op("pen"));
  assert.deepEqual(h.undo(), op("rect"));
  assert.equal(h.undo(), null);
  assert.deepEqual(h.redo(), op("rect"));
  assert.deepEqual(h.redo(), op("pen"));
  assert.equal(h.redo(), null);
});

test("new operations clear the redo stack", () => {
  const h = new EditHistory();
  h.push(op("rect"));
  h.undo();
  assert.equal(h.canRedo, true);
  h.push(op("arrow"));
  assert.equal(h.canRedo, false);
  assert.deepEqual(h.undo(), op("arrow"));
});

test("history is bounded to 100 operations", () => {
  const h = new EditHistory();
  for (let i = 0; i < 120; i += 1) h.push(op("pen"));
  assert.equal(h.size, 100);
});

test("select is not a draw tool; all others are", () => {
  assert.equal(isDrawTool("select"), false);
  for (const tool of ["rect", "ellipse", "pen", "arrow", "text", "number", "mosaic", "eraser"]) {
    assert.equal(isDrawTool(tool), true, tool);
  }
});
