import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  clearScreen: false,
  server: { host: "127.0.0.1", port: 1420, strictPort: true },
  build: {
    target: "es2022",
    rollupOptions: {
      // The capture overlay runs in its own frameless fullscreen window.
      input: {
        main: resolve(__dirname, "index.html"),
        records: resolve(__dirname, "records.html"),
        files: resolve(__dirname, "files.html"),
        capture: resolve(__dirname, "capture.html"),
        notify: resolve(__dirname, "notify.html"),
        // Experimental notes/todos center window.
        notes: resolve(__dirname, "notes.html"),
        // Experimental collaborative task center.
        tasks: resolve(__dirname, "tasks.html"),
        // Experimental friend circle (author-owned, P2P snapshot).
        moments: resolve(__dirname, "moments.html"),
        // Experimental QRoost shared directories.
        qroost: resolve(__dirname, "qroost.html"),
      },
    },
  },
});
