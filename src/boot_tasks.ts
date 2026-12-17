/// Entry for the standalone task-center window (tasks.html).
import { runTaskCenter } from "./task_center";
import { initTheme } from "./theme";
import { installNativeMenuGuard } from "./native_menu_guard";

void initTheme();
installNativeMenuGuard();
void runTaskCenter();
