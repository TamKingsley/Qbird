/// Small DOM builders shared by conversation info sidebars. Deliberately
/// framework-free: the app has no toggle component, so rows are plain
/// `<label><input type="checkbox">` pairs like the settings page.

export class ChatInfoPanel {
  section(title: string): HTMLElement {
    const box = document.createElement("div");
    box.className = "info-section";
    const head = document.createElement("div");
    head.className = "side-section-head";
    const span = document.createElement("span");
    span.textContent = title;
    head.append(span);
    box.append(head);
    return box;
  }

  row(label: string, value: string): HTMLElement {
    const row = document.createElement("p");
    row.className = "info-row";
    const name = document.createElement("span");
    name.textContent = label;
    const text = document.createElement("strong");
    text.textContent = value;
    row.append(name, text);
    return row;
  }

  check(id: string, label: string, checked: boolean): HTMLElement {
    const wrap = document.createElement("p");
    wrap.className = "info-check";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.id = id;
    box.checked = checked;
    const text = document.createElement("label");
    text.htmlFor = id;
    text.textContent = label;
    wrap.append(box, text);
    return wrap;
  }

  action(label: string, action: string, danger = false): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = danger ? "outline danger info-action" : "outline info-action";
    button.dataset.action = action;
    button.textContent = label;
    return button;
  }
}
