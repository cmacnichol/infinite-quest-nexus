import type { InstanceSettingsApi } from "@infinite-quest/client-core";
import { createInstanceSettingsApi, createNexusApiClient, createNoopSessionPort } from "@infinite-quest/client-web";
import { mountAppShell } from "../app-shell-lifecycle";
import { safeReturnTo, returnsToStory } from "../navigation/return-to";
import { trackUnsaved } from "../ui/unsaved";
import type { MountedPage } from "../world-library-page";
import { mountInstallationSettings } from "./installation-settings";
import { createOwnerSettingsApis } from "./owner-settings-api";
import { mountPromptEditor } from "./prompt-editor";
import { mountProviderEditor } from "./provider-editor.js";
import type { SettingsRoute } from "./sections";
import { settingsFrame } from "./settings-frame";

/** The settings of the player's account and of the installation. Those of a campaign are on the page of that campaign. */
export function mountSettingsPage(root: HTMLElement, { section }: SettingsRoute, options: { api?: InstanceSettingsApi } = {}): MountedPage {
  const shell = mountAppShell(root, settingsFrame(section), "settings");
  const document = root.ownerDocument, view = document.defaultView!, query = new URL(view.location.href).searchParams;
  const content = root.querySelector<HTMLElement>("[data-settings-section]")!, controller = new AbortController(), unsaved = trackUnsaved(view);

  const returnTo = safeReturnTo(query.get("returnTo"));
  if (returnTo) {
    const back = document.createElement("a");
    back.className = "settings-return";
    back.href = returnTo;
    back.textContent = returnsToStory(returnTo) ? "Return to story" : "Back to campaigns";
    root.querySelector("main")!.prepend(back);
    for (const link of root.querySelectorAll<HTMLAnchorElement>('.section-nav a[href^="/app/settings"]')) link.href += `&${new URLSearchParams({ returnTo })}`;
  }
  root.querySelector<HTMLElement>(".section-nav a[aria-current]")?.scrollIntoView?.({ block: "nearest", inline: "center" });

  const mount = () => {
    if (section === "providers") {
      content.className = "settings-owner-editor";
      return mountProviderEditor(content, createOwnerSettingsApis().providers);
    }
    if (section === "prompts") return mountPromptEditor(content, createOwnerSettingsApis().prompts, { promptKey: query.get("prompt"), unsaved: unsaved.mark });
    return mountInstallationSettings(content, {
      section, api: options.api ?? createInstanceSettingsApi(),
      meta: () => createNexusApiClient({ basePath: "/api/v1", session: createNoopSessionPort() }).meta.get(controller.signal)
    });
  };
  const editor = mount();

  let disposed = false;
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    view.removeEventListener("app-identity-changed", identityChanged);
    controller.abort();
    editor.dispose();
    unsaved.dispose();
    shell.dispose();
  }
  /** Everything on the page belongs to the account that was signed in. */
  function identityChanged(): void {
    dispose();
    const main = document.createElement("main"), message = document.createElement("p"), reload = document.createElement("a");
    main.id = "main-content";
    message.setAttribute("role", "status");
    message.textContent = "Your account changed. Reload Settings to continue.";
    reload.href = "/app/settings";
    reload.textContent = "Reload Settings";
    main.append(message, reload);
    root.replaceChildren(main);
  }
  view.addEventListener("app-identity-changed", identityChanged);
  return { dispose };
}
