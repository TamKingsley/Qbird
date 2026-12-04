/// Pure state for the screenshot editor shell: tool selection and undo/redo.
/// Kept free of DOM APIs so it can be unit-tested in Node.

export type ToolId =
  | "select"
  | "rect"
  | "ellipse"
  | "pen"
  | "arrow"
  | "text"
  | "number"
  | "mosaic"
  | "eraser";

export type EditOp = { tool: ToolId; data: unknown };

const HISTORY_LIMIT = 100;

export class EditHistory {
  private undoStack: EditOp[] = [];
  private redoStack: EditOp[] = [];

  push(op: EditOp): void {
    this.undoStack.push(op);
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  undo(): EditOp | null {
    const op = this.undoStack.pop();
    if (!op) return null;
    this.redoStack.push(op);
    return op;
  }

  redo(): EditOp | null {
    const op = this.redoStack.pop();
    if (!op) return null;
    this.undoStack.push(op);
    return op;
  }

  clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get size(): number {
    return this.undoStack.length;
  }
}

export type EditorState = {
  tool: ToolId;
  history: EditHistory;
};

export function createEditorState(): EditorState {
  return { tool: "select", history: new EditHistory() };
}

export function isDrawTool(tool: ToolId): boolean {
  return tool !== "select";
}
