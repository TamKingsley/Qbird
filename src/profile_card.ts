import { invoke } from "@tauri-apps/api/core";
import { t } from "./i18n";
import { profileName, shortFingerprint } from "./profile_card_utils";

export type ProfileCardOptions = {
  peer: string;
  displayName: string;
  remark: string | null;
  verified: boolean;
  presence: string;
  anchor: HTMLElement;
  onRemarkSaved: (name: string) => void;
  onOpenGroup: (id: string, name: string) => void;
  onSendMessage: () => void;
};

type SharedGroup = { id: string; name: string };

let card: HTMLElement | null = null;
let cardAnchor: HTMLElement | null = null;

export function closeProfileCard(): void {
  if (!card) return;
  card.remove();
  card = null;
  cardAnchor = null;
}

document.addEventListener(
  "pointerdown",
  (event) => {
    const target = event.target as Node;
    if (card && !card.contains(target) && !cardAnchor?.contains(target)) closeProfileCard();
  },
  true,
);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeProfileCard();
});
window.addEventListener("blur", closeProfileCard);

function place(box: HTMLElement, anchor: HTMLElement): void {
  const rect = anchor.getBoundingClientRect();
  const width = 300;
  const height = box.offsetHeight || 360;
  const left = Math.min(
    Math.max(8, rect.left - width - 10),
    Math.max(8, window.innerWidth - width - 8),
  );
  const top = Math.min(Math.max(8, rect.top - 40), Math.max(8, window.innerHeight - height - 8));
  box.style.left = `${left}px`;
  box.style.top = `${top}px`;
}

export function openProfileCard(options: ProfileCardOptions): void {
  closeProfileCard();
  const box = document.createElement("div");
  box.className = "profile-card";
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", t("联系人名片"));

  const name = profileName(options.remark, options.displayName);
  const identity = document.createElement("div");
  identity.className = "profile-card-identity";
  const avatar = document.createElement("span");
  avatar.className = "av av-58";
  avatar.textContent = name.slice(0, 1);
  const who = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = name;
  const id = document.createElement("small");
  id.textContent = `${t("QBird ID")} ${shortFingerprint(options.peer)}`;
  const status = document.createElement("small");
  status.textContent = `${options.verified ? t("已添加") : t("待确认")} · ${options.presence}`;
  who.append(title, id, status);
  identity.append(avatar, who);
  box.append(identity);

  const remarkSection = document.createElement("div");
  remarkSection.className = "profile-card-section";
  const remarkHead = document.createElement("div");
  remarkHead.className = "side-section-head";
  const remarkLabel = document.createElement("span");
  remarkLabel.textContent = t("备注与分组");
  remarkHead.append(remarkLabel);
  const remarkRow = document.createElement("div");
  remarkRow.className = "probe-row";
  const input = document.createElement("input");
  input.type = "text";
  input.maxLength = 64;
  input.value = options.remark ?? "";
  input.setAttribute("aria-label", t("备注"));
  const save = document.createElement("button");
  save.className = "outline";
  save.textContent = t("保存");
  const notice = document.createElement("small");
  notice.setAttribute("role", "status");
  save.addEventListener("click", () => {
    const value = input.value.trim();
    void invoke("v1_set_contact_profile", {
      peer: options.peer,
      remark: value || null,
      category: null,
    })
      .then(() => {
        notice.textContent = t("已保存");
        options.onRemarkSaved(profileName(value, options.displayName));
      })
      .catch(() => {
        notice.textContent = t("保存失败");
      });
  });
  remarkRow.append(input, save);
  remarkSection.append(remarkHead, remarkRow, notice);
  box.append(remarkSection);

  const groups = document.createElement("div");
  groups.className = "profile-card-section";
  const groupsHead = document.createElement("div");
  groupsHead.className = "side-section-head";
  const groupsLabel = document.createElement("span");
  groupsLabel.textContent = t("共同群");
  groupsHead.append(groupsLabel);
  const groupsList = document.createElement("div");
  groupsList.className = "profile-card-groups";
  groupsList.textContent = t("读取中…");
  groups.append(groupsHead, groupsList);
  box.append(groups);

  const footer = document.createElement("div");
  footer.className = "profile-card-footer";
  const send = document.createElement("button");
  send.className = "outline";
  send.textContent = t("发消息");
  send.addEventListener("click", () => {
    closeProfileCard();
    options.onSendMessage();
  });
  const voice = document.createElement("button");
  voice.className = "outline";
  voice.textContent = t("语音通话（即将推出）");
  voice.disabled = true;
  voice.title = t("即将推出");
  const video = document.createElement("button");
  video.className = "outline";
  video.textContent = t("视频通话（即将推出）");
  video.disabled = true;
  video.title = t("即将推出");
  footer.append(send, voice, video);
  box.append(footer);

  document.body.append(box);
  card = box;
  cardAnchor = options.anchor;
  place(box, options.anchor);
  input.focus();

  void invoke<SharedGroup[]>("v1_shared_groups", { peer: options.peer })
    .then((list) => {
      if (card !== box) return;
      groupsList.replaceChildren();
      if (!list.length) {
        const empty = document.createElement("small");
        empty.textContent = t("没有共同群");
        groupsList.append(empty);
        return;
      }
      const head = document.createElement("small");
      head.textContent = `${list.length} ${t("个群")}`;
      groupsList.append(head);
      for (const group of list) {
        const button = document.createElement("button");
        button.className = "linkish";
        button.textContent = group.name;
        button.addEventListener("click", () => {
          closeProfileCard();
          options.onOpenGroup(group.id, group.name);
        });
        groupsList.append(button);
      }
    })
    .catch(() => {
      if (card === box) groupsList.textContent = t("无法读取共同群");
    });
}
