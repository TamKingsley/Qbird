/// Entry for the standalone chat-records window (records.html).
/// Conversation arrives via query: ?kind=<self|direct|group>&id=<conversation id>.
import { runRecordsWindow } from "./records_window";
import { initTheme } from "./theme";
import { installNativeMenuGuard } from "./native_menu_guard";

void initTheme();
installNativeMenuGuard();
void runRecordsWindow();
