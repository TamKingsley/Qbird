/// Entry for the desktop-sticky note window (sticky.html?id=<note id>).
import { runStickyWindow } from "./sticky_window";
import { initTheme } from "./theme";
import { installNativeMenuGuard } from "./native_menu_guard";

void initTheme();
installNativeMenuGuard();
void runStickyWindow();
