/// Entry for the standalone files window (files.html).
/// Query: ?scope=all or ?scope=conversation&kind=<self|direct|group>&id=<conversation id>.
import { runFilesWindow } from "./files_window";
import { initTheme } from "./theme";
import { installNativeMenuGuard } from "./native_menu_guard";

void initTheme();
installNativeMenuGuard();
void runFilesWindow();
