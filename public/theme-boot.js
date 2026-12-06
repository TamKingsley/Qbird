// Synchronous first-paint theme application. Inline scripts are blocked by the
// app CSP, so this file is loaded with a plain <script src> in every HTML entry
// before the module bundle. It only reads the localStorage mirror written by
// src/theme.ts; the backend remains the source of truth and is reconciled later.
(function () {
  try {
    var palette = localStorage.getItem("qbird.theme");
    if (palette !== "blush") palette = "classic";
    var appearance = localStorage.getItem("qbird.appearance");
    if (appearance !== "light" && appearance !== "dark") appearance = "system";
    var dark =
      appearance === "dark" ||
      (appearance === "system" &&
        typeof matchMedia === "function" &&
        matchMedia("(prefers-color-scheme: dark)").matches);
    var root = document.documentElement;
    root.dataset.palette = palette;
    root.dataset.theme = dark ? "dark" : "light";
    var meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.setAttribute("content", root.dataset.theme);
  } catch (e) {
    // Keep the default light theme when storage is unavailable.
  }
})();
