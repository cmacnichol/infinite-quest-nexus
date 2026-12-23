import type { InstanceSettingsApi } from "@infinite-quest/client-core";

const KEY = "nexus-settings-restart";
type Operation = { operationId: string; readonly revision: string };

/** Restarts the application with the saved settings, and follows that across a reload of the page. */
export function createRestart(view: Window, api: InstanceSettingsApi, page: { changed(): void; reload(): Promise<void> }) {
  let operation: Operation | null = null, message = "", timer = 0, disposed = false;
  const remember = (next: Operation | null) => {
    operation = next;
    try { if (next) view.sessionStorage.setItem(KEY, JSON.stringify(next)); else view.sessionStorage.removeItem(KEY); } catch { /* Without storage it is followed until the page is left. */ }
  };
  const finish = (text: string) => { remember(null); message = text; page.changed(); };

  async function poll(submit = false): Promise<void> {
    const intent = operation, current = () => !disposed && operation === intent;
    if (!intent || disposed || !api.restart || !api.restartStatus) return;
    try {
      const result = submit ? await api.restart(intent.revision, intent.operationId) : await api.restartStatus(intent.operationId);
      if (!current()) return;
      if (result.revision !== intent.revision || (!submit && result.operationId !== intent.operationId)) { finish("Restart operation mismatch. Reload settings to investigate."); return; }
      // Another restart was already on its way. That one is followed.
      if (result.operationId !== intent.operationId) { intent.operationId = result.operationId; remember(intent); }
      if (result.status === "ready") {
        const settings = await api.get(), ready = await view.fetch("/health/ready", { cache: "no-store" });
        if (!current()) return;
        if (ready.ok) {
          finish(settings.activeRevision === result.revision ? `Saved revision ${result.revision} is active and ready.` : `Restart completed for revision ${result.revision}. The active revision has since changed.`);
          await page.reload();
          return;
        }
      }
      if (result.status === "failed") { finish(`Restart failed${result.error ? `: ${result.error}` : "."}`); return; }
      message = result.status === "draining" ? "Waiting for active work to finish…" : "Restarting and waiting for the selected revision to become ready…";
    } catch (error) {
      if (!current()) return;
      const { status } = error as { status?: number };
      if (!submit && status === 404) { void poll(true); return; }
      if (status !== undefined && status >= 400 && status < 500) { finish("Restart request was rejected. Reload settings to investigate."); return; }
      message = "Waiting for the application to reconnect…";
    }
    page.changed();
    timer = view.setTimeout(() => { void poll(); }, 2000);
  }

  return {
    get busy() { return operation !== null; },
    get message() { return message; },
    start(revision: string): void {
      if (operation || !api.restart || !api.restartStatus) return;
      remember({ operationId: crypto.randomUUID(), revision });
      message = "Starting restart…";
      page.changed();
      void poll(true);
    },
    /** Follows a restart that was started before the page was loaded again. */
    resume(): void {
      try {
        const stored = JSON.parse(view.sessionStorage.getItem(KEY) ?? "null") as Partial<Operation> | null;
        if (typeof stored?.operationId === "string" && typeof stored.revision === "string") operation = { operationId: stored.operationId, revision: stored.revision };
      } catch { /* Storage may be unavailable. */ }
      if (operation) void poll();
    },
    dispose(): void { disposed = true; view.clearTimeout(timer); }
  };
}
