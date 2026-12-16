/// Entry for the standalone notes/todos window (notes.html).
import { runNotesWindow } from "./notes_window";
import { initTheme } from "./theme";
import { installNativeMenuGuard } from "./native_menu_guard";

void initTheme();
installNativeMenuGuard();
void runNotesWindow();
