import type { MountedAppShell } from "./app-shell-lifecycle";
import { createButton, type ButtonControl } from "./ui/controls";
import { mountMenu, type MenuHandle, type MenuItem } from "./ui/menu";

/** A campaign command. One marked `ownButton` stands beside the Campaign Tools menu instead of inside it. */
export type CampaignCommand = MenuItem & { readonly ownButton?: boolean };

export interface ShellMenus {
  setCampaignCommands: MountedAppShell["setCampaignCommands"];
  setStoryContext: MountedAppShell["setStoryContext"];
  dispose(): void;
}

const PROFILE_ICON_PATH = "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-7 8a7 7 0 0 1 14 0";

function profileIcon(document: Document): SVGElement {
  const namespace = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(namespace, "svg") as SVGElement;
  for (const [name, value] of [["viewBox", "0 0 24 24"], ["width", "20"], ["height", "20"], ["aria-hidden", "true"], ["slot", "start"]] as const) {
    icon.setAttribute(name, value);
  }
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", PROFILE_ICON_PATH);
  icon.append(path);
  return icon;
}

/** The header menus. Story owns the meaning of the campaign commands. */
export function mountShellMenus(root: HTMLElement, openPreferences: () => void): ShellMenus {
  const host = root.querySelector<HTMLElement>("[data-shell-campaign-menu]");
  const profileHost = root.querySelector<HTMLElement>("[data-shell-profile-menu]");
  if (!host || !profileHost) throw new Error("The shell menu hosts are missing.");
  const document = root.ownerDocument;
  let menu: MenuHandle | null = null;
  const profileMenu = mountMenu(document, "Profile", [{ id: "preferences", label: "User Profile" }], () => {
    openPreferences();
  });
  const ownButtons = new Map<string, ButtonControl>();
  let campaignId: string | null = null;
  let disposed = false;
  let selectCampaignCommand: (id: string) => void = () => undefined;
  const onProfileOpen = (): void => menu?.close();
  const onCampaignOpen = (): void => profileMenu.close();
  profileHost.hidden = false;
  profileMenu.element.querySelector("wa-button")?.prepend(profileIcon(document));
  profileHost.append(profileMenu.element);
  profileMenu.element.addEventListener("wa-show", onProfileOpen);

  return {
    setCampaignCommands(commands: readonly CampaignCommand[], onSelect: (id: string) => void): void {
      if (disposed) return;
      selectCampaignCommand = onSelect;
      const items = commands.filter((command) => !command.ownButton);
      if (!menu) {
        menu = mountMenu(document, "Campaign Tools", items, (id) => selectCampaignCommand(id));
        menu.element.addEventListener("wa-show", onCampaignOpen);
        host.replaceChildren(menu.element);
      } else {
        menu.update(items);
      }
      for (const command of commands) {
        if (!command.ownButton) continue;
        let button = ownButtons.get(command.id);
        if (!button) {
          button = createButton(document, command.label, { onClick: () => selectCampaignCommand(command.id) });
          button.dataset.shellCommand = command.id;
          ownButtons.set(command.id, button);
          host.insertBefore(button, menu.element);
        }
        button.disabled = command.disabled === true;
      }
      host.hidden = campaignId === null || commands.length === 0;
    },
    setStoryContext(nextCampaignId: string | null): void {
      if (disposed || campaignId === nextCampaignId) return;
      campaignId = nextCampaignId;
      menu?.close();
      host.hidden = campaignId === null || menu === null;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      profileMenu.element.removeEventListener("wa-show", onProfileOpen);
      profileMenu.dispose();
      profileHost.replaceChildren();
      profileHost.hidden = true;
      menu?.element.removeEventListener("wa-show", onCampaignOpen);
      menu?.dispose();
      host.replaceChildren();
    }
  };
}
