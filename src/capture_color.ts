/// Shared colour picking for the annotation tools.
///
/// Two ways to choose a stroke colour: the native colour input (any value the OS
/// dialog offers) and an eyedropper that samples the screenshot under the cursor.
/// The eyedropper needs the captured pixels, which only the shell owns, so the
/// shell registers a sampler here and the tools stay free of image code.
///
/// Kept free of the i18n module so it can be unit tested outside the webview:
/// the shell pushes the three labels in with `setColourLabels`.

import { toolIcon } from "./ui_icons";
import { normaliseHex } from "./capture_colour_math";

export { normaliseHex };

export type PixelSampler = (cssX: number, cssY: number) => string | null;

type Labels = { custom: string; pick: string; hint: string };

let labels: Labels = {
  custom: "Custom colour",
  pick: "Pick a colour from the screenshot",
  hint: "Click anywhere on the screenshot to sample its colour (Esc cancels)",
};

export function setColourLabels(next: Partial<Labels>): void {
  labels = { ...labels, ...next };
}

let sampler: PixelSampler | null = null;
let pending: ((hex: string) => void) | null = null;

export const PICKING_CLASS = "picking-colour";

export function setPixelSampler(fn: PixelSampler): void {
  sampler = fn;
}

export function isPickingColour(): boolean {
  return pending !== null;
}

/// Enters eyedropper mode. The next click on the overlay reports its colour and
/// leaves the mode; Esc cancels without changing anything.
export function requestColour(onPick: (hex: string) => void): void {
  pending = onPick;
  document.body.classList.add(PICKING_CLASS);
  let hint = document.querySelector<HTMLElement>(`.${PICKING_CLASS}-hint`);
  if (!hint) {
    hint = document.createElement("div");
    hint.className = `${PICKING_CLASS}-hint`;
    hint.textContent = labels.hint;
    document.body.append(hint);
  }
}

export function cancelColourPick(): void {
  pending = null;
  document.body.classList.remove(PICKING_CLASS);
  document.querySelector(`.${PICKING_CLASS}-hint`)?.remove();
}

/// Resolves a pick when one is pending. Returns true when the click was consumed
/// by the eyedropper, so the shell skips its normal tool routing.
export function sampleColour(cssX: number, cssY: number): boolean {
  if (!pending || !sampler) return false;
  const hex = sampler(cssX, cssY);
  const done = pending;
  cancelColourPick();
  if (hex) done(hex);
  return true;
}

/// Paints the palette swatches after their markup lands.
///
/// The overlay's CSP is `style-src 'self'`, which drops inline style attributes
/// parsed from markup: a swatch that carried its colour in the HTML string stayed
/// an empty circle. The CSSOM is outside CSP, so the colour is carried in
/// `data-swatch` and applied here instead.
export function paintSwatches(host: HTMLElement): void {
  for (const swatch of host.querySelectorAll<HTMLElement>("[data-swatch]")) {
    const colour = swatch.dataset.swatch;
    if (colour) swatch.style.background = colour;
  }
}

/// Markup for the two colour entries appended after a tool's palette.
export function colourPickerHtml(prefix: string, current: string): string {
  return (
    `<label class="colour-input" title="${labels.custom}">` +
    `<input type="color" data-${prefix}-colour-value value="${normaliseHex(current)}" ` +
    `aria-label="${labels.custom}"></label>` +
    `<button type="button" class="prop-toggle eyedropper" data-${prefix}-pick ` +
    `title="${labels.pick}" aria-label="${labels.pick}">${toolIcon("eyedropper")}</button>`
  );
}

/// Wires the colour input and the eyedropper. `apply` must update the tool's own
/// settings and may also refresh its swatch state.
export function bindColourPicker(
  host: HTMLElement,
  prefix: string,
  apply: (hex: string) => void,
): void {
  const input = host.querySelector<HTMLInputElement>(`[data-${prefix}-colour-value]`);
  input?.addEventListener("input", () => apply(normaliseHex(input.value)));

  const button = host.querySelector<HTMLButtonElement>(`[data-${prefix}-pick]`);
  button?.addEventListener("click", () => {
    button.classList.add("on");
    requestColour((hex) => {
      button.classList.remove("on");
      apply(normaliseHex(hex));
    });
  });
}
