/// Shared WYSIWYG editor for the notes center and the desktop sticky.
/// Built on contenteditable + the browser's native editing commands so no new
/// editor dependency is introduced; Qbird stays fully local-first.
import { markdownShortcut } from "./notes_markdown_shortcut";
import { showPrompt } from "./notes_dialog";
import { t } from "./i18n";
import { isFormatBlockElement } from "./notes_richtext";

export type InlineImage = { id: string; dataUrl: string };

export type RichEditorOptions = {
  html: string;
  onChange: (html: string) => void;
  onImage: (file: File) => Promise<InlineImage | null>;
  onImageClick?: (url: string) => void;
  placeholder?: string;
};

/** Keeps pasted images small enough to store inside the note body. */
export function fileToThumbnailDataUrl(file: File, maxSide = 1280): Promise<string> {
  const read = new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  return read.then(
    (raw) =>
      new Promise<string>((resolve) => {
        const image = new Image();
        image.onload = () => {
          const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
          if (scale === 1) {
            resolve(raw);
            return;
          }
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(image.width * scale);
          canvas.height = Math.round(image.height * scale);
          canvas.getContext("2d")?.drawImage(image, 0, 0, canvas.width, canvas.height);
          resolve(canvas.toDataURL(file.type === "image/png" ? "image/png" : "image/jpeg", 0.82));
        };
        image.onerror = () => resolve(raw);
        image.src = raw;
      }),
  );
}

type Command = {
  label: string;
  title: string;
  run: () => void;
  stateCommand?: string;
};

export function createRichEditor(options: RichEditorOptions): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "rich-editor";

  const toolbar = document.createElement("div");
  toolbar.className = "rich-toolbar";
  const editor = document.createElement("div");
  editor.className = "rich-area md-body";
  editor.contentEditable = "true";
  editor.spellcheck = false;
  editor.dataset.placeholder = options.placeholder ?? "";
  editor.innerHTML = options.html;

  let savedRange: Range | null = null;
  const remember = (): void => {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const node = selection.anchorNode;
    if (!node || !editor.contains(node)) return;
    savedRange = selection.getRangeAt(0).cloneRange();
  };
  const restore = (): void => {
    if (!savedRange || !editor.contains(savedRange.commonAncestorContainer)) return;
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(savedRange);
  };
  const closestElement = (
    node: Node | null,
    predicate: (element: Element) => boolean,
  ): Element | null => {
    let current = node instanceof Element ? node : (node?.parentElement ?? null);
    while (current && editor.contains(current)) {
      // Never treat the contenteditable host itself as a format block: moving
      // its children would delete the editor and all untagged content.
      if (current !== editor && predicate(current)) return current;
      if (current === editor) break;
      current = current.parentElement;
    }
    return null;
  };
  const blockNode = (): Element | null =>
    closestElement(window.getSelection()?.anchorNode ?? null, (element) =>
      isFormatBlockElement(element, editor),
    );
  /** A fresh editor has no block element at all, so the caret sits directly on
   *  the contenteditable host and heading buttons have nothing to convert.
   *  Give that loose first line a real paragraph before formatting it. */
  const ensureBlock = (): Element | null => {
    const current = blockNode();
    if (current) return current;
    const selection = window.getSelection();
    const anchor = selection?.anchorNode ?? null;
    const anchorInEditor = !!anchor && editor.contains(anchor);
    let target =
      [...editor.children].find((child) => isFormatBlockElement(child, editor)) ?? null;
    if (!target) {
      target = document.createElement("p");
      while (editor.firstChild) target.appendChild(editor.firstChild);
      if (target.childNodes.length === 1 && target.firstChild?.nodeName === "BR") {
        target.firstChild.remove();
      }
      editor.appendChild(target);
    }
    const caret = document.createRange();
    if (anchorInEditor && anchor && anchor !== editor && target.contains(anchor) && selection) {
      try {
        caret.setStart(anchor, Math.min(selection.anchorOffset, anchor.textContent?.length ?? 0));
        caret.collapse(true);
      } catch {
        caret.setStart(target, 0);
        caret.collapse(true);
      }
    } else {
      caret.setStart(target, 0);
      caret.collapse(true);
    }
    selection?.removeAllRanges();
    selection?.addRange(caret);
    return target;
  };
  const inlineCommand = (tag: string): string =>
    tag === "strong"
      ? "bold"
      : tag === "em"
        ? "italic"
        : tag === "u"
          ? "underline"
          : "strikeThrough";
  const stateButtons: HTMLButtonElement[] = [];
  const refreshStates = (): void => {
    const node = window.getSelection()?.anchorNode ?? null;
    const block = blockNode();
    for (const button of stateButtons) {
      const key = button.dataset.state ?? "";
      let active = false;
      if (key.startsWith("inline:")) {
        const tag = key.slice(7);
        active = !!closestElement(node, (element) => element.tagName.toLowerCase() === tag);
        if (!active && window.getSelection()?.isCollapsed) {
          try {
            active = document.queryCommandState(inlineCommand(tag));
          } catch {
            active = false;
          }
        }
      } else if (key.startsWith("block:")) {
        active = block?.tagName.toLowerCase() === key.slice(6);
      } else {
        try {
          active = document.queryCommandState(key);
        } catch {
          active = false;
        }
      }
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    }
  };
  const toggleInline = (tag: string): void => {
    restore();
    const selection = window.getSelection();
    if (!selection?.rangeCount || !selection.anchorNode || !editor.contains(selection.anchorNode)) {
      return;
    }
    const existing = closestElement(
      selection.anchorNode,
      (element) => element.tagName.toLowerCase() === tag,
    );
    if (existing) {
      const parent = existing.parentNode;
      if (!parent) return;
      const fragment = document.createDocumentFragment();
      while (existing.firstChild) fragment.appendChild(existing.firstChild);
      const first = fragment.firstChild;
      const last = fragment.lastChild;
      existing.replaceWith(fragment);
      const range = document.createRange();
      if (first && last) {
        range.setStartBefore(first);
        range.setEndAfter(last);
      } else {
        range.selectNodeContents(parent);
      }
      selection.removeAllRanges();
      selection.addRange(range);
    } else {
      const range = selection.getRangeAt(0);
      if (range.collapsed) {
        // Word-like behaviour: no selection means "format the next keystrokes".
        editor.focus();
        restore();
        document.execCommand(inlineCommand(tag));
        remember();
        refreshStates();
        options.onChange(editor.innerHTML);
        return;
      }
      const element = document.createElement(tag);
      try {
        range.surroundContents(element);
        const next = document.createRange();
        next.selectNodeContents(element);
        selection.removeAllRanges();
        selection.addRange(next);
      } catch {
        document.execCommand(inlineCommand(tag));
      }
    }
    remember();
    refreshStates();
    options.onChange(editor.innerHTML);
  };
  const toggleHeading = (tag: "h2" | "h3"): void => {
    restore();
    editor.focus();
    restore();
    const selection = window.getSelection();
    const block = ensureBlock();
    if (!block) return;
    const next =
      block.tagName.toLowerCase() === tag
        ? document.createElement("p")
        : document.createElement(tag);
    while (block.firstChild) next.appendChild(block.firstChild);
    block.replaceWith(next);
    const range = document.createRange();
    range.selectNodeContents(next);
    selection?.removeAllRanges();
    selection?.addRange(range);
    remember();
    refreshStates();
    options.onChange(editor.innerHTML);
  };
  const command = (name: string, value?: string): void => {
    restore();
    editor.focus();
    restore();
    document.execCommand(name, false, value);
    remember();
    refreshStates();
    options.onChange(editor.innerHTML);
  };
  const insertImage = async (file: File): Promise<void> => {
    remember();
    const image = await options.onImage(file);
    if (!image) return;
    restore();
    editor.focus();
    restore();
    document.execCommand(
      "insertHTML",
      false,
      `<img data-note-image="${image.id}" src="${image.dataUrl}" alt="图片">`,
    );
    remember();
    options.onChange(editor.innerHTML);
  };

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = "image/png,image/jpeg,image/gif,image/webp,image/bmp";
  fileInput.hidden = true;
  fileInput.addEventListener("change", () => {
    const file = fileInput.files?.[0];
    if (file) void insertImage(file);
    fileInput.value = "";
  });

  const commands: Command[] = [
    { label: "↶", title: "撤销", run: () => command("undo") },
    { label: "↷", title: "重做", run: () => command("redo") },
    {
      label: "H2",
      title: "二级标题（再点取消）",
      run: () => toggleHeading("h2"),
      stateCommand: "block:h2",
    },
    {
      label: "H3",
      title: "三级标题（再点取消）",
      run: () => toggleHeading("h3"),
      stateCommand: "block:h3",
    },
    {
      label: "B",
      title: "加粗（再点取消）",
      run: () => toggleInline("strong"),
      stateCommand: "inline:strong",
    },
    {
      label: "I",
      title: "斜体（再点取消）",
      run: () => toggleInline("em"),
      stateCommand: "inline:em",
    },
    {
      label: "U",
      title: "下划线（再点取消）",
      run: () => toggleInline("u"),
      stateCommand: "inline:u",
    },
    {
      label: "S",
      title: "删除线（再点取消）",
      run: () => toggleInline("s"),
      stateCommand: "inline:s",
    },
    {
      label: "链接",
      title: "插入链接",
      run: () => {
        void showPrompt({
          message: t("输入网址（http/https）"),
          placeholder: "https://",
        }).then((url) => {
          if (url && /^https?:\/\//i.test(url)) command("createLink", url);
        });
      },
    },
    {
      label: "• 列表",
      title: "项目符号列表",
      run: () => command("insertUnorderedList"),
      stateCommand: "insertUnorderedList",
    },
    {
      label: "1. 列表",
      title: "编号列表",
      run: () => command("insertOrderedList"),
      stateCommand: "insertOrderedList",
    },
    { label: "☐", title: "待办勾选项", run: () => command("insertHTML", "&nbsp;☐&nbsp;") },
    {
      label: "图片",
      title: "插入图片（也可直接粘贴/拖入）",
      run: () => {
        remember();
        fileInput.click();
      },
    },
    { label: "清除", title: "清除格式", run: () => command("removeFormat") },
  ];
  for (const item of commands) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "rich-tool";
    button.textContent = item.label;
    button.title = item.title;
    if (item.stateCommand) {
      button.dataset.state = item.stateCommand;
      stateButtons.push(button);
    }
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      remember();
    });
    button.addEventListener("click", item.run);
    toolbar.append(button);
  }

  const onSelectionChange = (): void => {
    const selection = window.getSelection();
    if (selection?.rangeCount && selection.anchorNode && editor.contains(selection.anchorNode)) {
      savedRange = selection.getRangeAt(0).cloneRange();
      refreshStates();
    }
  };
  document.addEventListener("selectionchange", onSelectionChange);

  editor.addEventListener("input", () => {
    const selection = window.getSelection();
    const node = selection?.anchorNode;
    if (node?.nodeType === Node.TEXT_NODE && selection) {
      const text = node.textContent ?? "";
      const offset = selection.anchorOffset;
      const line = text.slice(0, offset).split("\n").pop() ?? "";
      const shortcut = markdownShortcut(line);
      if (shortcut) {
        const caret = offset - shortcut.prefixLength;
        node.textContent = text.slice(0, caret) + text.slice(offset);
        const range = document.createRange();
        range.setStart(node, caret);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
        const block = ["h1", "h2", "h3"].includes(shortcut.tag)
          ? `<${shortcut.tag}>`
          : shortcut.tag === "ul"
            ? "ul"
            : shortcut.tag === "ol"
              ? "ol"
              : "<blockquote>";
        // Markdown headings/quotes use formatBlock, which needs a real block
        // on the first line just like the toolbar buttons do.
        if (block.startsWith("<")) ensureBlock();
        document.execCommand(
          block === "ul"
            ? "insertUnorderedList"
            : block === "ol"
              ? "insertOrderedList"
              : "formatBlock",
          false,
          block,
        );
        remember();
      }
    }
    refreshStates();
    options.onChange(editor.innerHTML);
  });
  editor.addEventListener("paste", (event) => {
    const file = [...(event.clipboardData?.files ?? [])].find((entry) =>
      entry.type.startsWith("image/"),
    );
    if (!file) return;
    event.preventDefault();
    void insertImage(file);
  });
  editor.addEventListener("drop", (event) => {
    const file = [...(event.dataTransfer?.files ?? [])].find((entry) =>
      entry.type.startsWith("image/"),
    );
    if (!file) return;
    event.preventDefault();
    void insertImage(file);
  });

  wrap.addEventListener("click", (event) => {
    const target = event.target;
    if (target instanceof HTMLImageElement && target.dataset.noteImage && options.onImageClick) {
      options.onImageClick(target.src);
    }
  });
  wrap.append(toolbar, editor, fileInput);
  return wrap;
}

/** Load inline image data after rendering saved rich HTML. */
export async function hydrateRichImages(
  root: ParentNode,
  load: (id: string) => Promise<string | null>,
  onLoaded?: (id: string, url: string) => void,
): Promise<void> {
  for (const image of root.querySelectorAll<HTMLImageElement>("img[data-note-image]")) {
    const id = image.dataset.noteImage;
    if (!id || image.src) continue;
    const url = await load(id);
    if (!url) continue;
    image.src = url;
    onLoaded?.(id, url);
  }
}
