/// Small in-app dialogs replacing native confirm/prompt in the notes windows.
/// They are appended to the window body so they stay centred on the parent
/// window instead of the screen, and they inherit Qbird's theme variables.
import { t } from "./i18n";

type DialogOptions = { message: string; value?: string; placeholder?: string; password?: boolean };

function buildDialog(
  options: DialogOptions,
  prompt: boolean,
): {
  overlay: HTMLElement;
  input: HTMLInputElement | null;
  result: Promise<string | null>;
} {
  const overlay = document.createElement("div");
  overlay.className = "notes-dialog-overlay";
  const card = document.createElement("div");
  card.className = "notes-dialog";
  const label = document.createElement("p");
  label.className = "notes-dialog-message";
  label.textContent = options.message;
  card.append(label);
  let input: HTMLInputElement | null = null;
  if (prompt) {
    input = document.createElement("input");
    input.type = options.password ? "password" : "text";
    input.autocomplete = "off";
    input.value = options.value ?? "";
    input.placeholder = options.placeholder ?? "";
    card.append(input);
  }
  const actions = document.createElement("div");
  actions.className = "notes-dialog-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = t("取消");
  const ok = document.createElement("button");
  ok.type = "button";
  ok.dataset.action = "ok";
  ok.textContent = t("确定");
  actions.append(cancel, ok);
  card.append(actions);
  overlay.append(card);
  let resolve: (value: string | null) => void = () => undefined;
  const result = new Promise<string | null>((callback) => {
    resolve = callback;
  });
  const close = (value: string | null): void => {
    overlay.remove();
    resolve(value);
  };
  cancel.addEventListener("click", () => close(null));
  ok.addEventListener("click", () => close(input ? input.value : "ok"));
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close(null);
  });
  const onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      close(null);
      return;
    }
    if (event.key === "Enter" && (!input || input.value.length > 0)) {
      close(input ? input.value : "ok");
    }
  };
  overlay.addEventListener("keydown", onKey);
  document.body.append(overlay);
  (input ?? ok).focus();
  return { overlay, input, result };
}

export function showConfirm(message: string): Promise<boolean> {
  return buildDialog({ message }, false).result.then((value) => value === "ok");
}

export function showPrompt(options: DialogOptions): Promise<string | null> {
  return buildDialog(options, true).result;
}

export function showAlert(message: string): Promise<void> {
  return buildDialog({ message }, false).result.then(() => undefined);
}
