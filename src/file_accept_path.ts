/// Shared "accept this file into a folder I choose" flow.
///
/// The three-way receive policy controls whether to ask at all; once the user
/// has an offer in front of them, accepting always asks where to save it. The
/// dialog is opened before the offer is resolved so a cancelled picker leaves
/// the offer pending and the sender waiting, exactly as before.
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { t } from "./i18n";

export type AcceptPathResult = {
  accepted: boolean;
  dir: string | null;
  error: string | null;
};

/// Pick a folder and resolve the offer there. Cancelling returns
/// `{ accepted: false, dir: null, error: null }` without touching the offer.
export async function acceptIntoChosenFolder(id: string, title: string): Promise<AcceptPathResult> {
  let picked: string | null | undefined;
  try {
    picked = await open({ directory: true, multiple: false, title });
  } catch {
    return { accepted: false, dir: null, error: t("无法选择保存位置") };
  }
  if (typeof picked !== "string" || !picked.trim()) {
    return { accepted: false, dir: null, error: null };
  }
  try {
    await invoke("v1_resolve_file_offer", { id, accept: true, dir: picked });
    return { accepted: true, dir: picked, error: null };
  } catch {
    return { accepted: false, dir: null, error: t("无法更新文件确认状态") };
  }
}
