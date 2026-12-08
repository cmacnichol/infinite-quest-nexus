import { playModeOptions } from "@infinite-quest/client-core";

/**
 * Fills a turn-control `<select>` from the shared Play Mode options.
 * Returns true when the other Play Mode is locked (so callers can show the locked note).
 */
export function renderPlayModeSelect(select, { current, activeTurnNumber = 0, includeActionOnly, value = current }) {
  const options = playModeOptions({ current, activeTurnNumber, includeActionOnly });
  select.replaceChildren(...options.map((mode) => {
    const option = select.ownerDocument.createElement("option");
    option.value = mode.value;
    option.textContent = mode.label;
    option.disabled = mode.disabled;
    return option;
  }));
  const allowed = options.some((mode) => mode.value === value);
  select.value = allowed ? value : "flexible_action";
  return options.some((mode) => mode.disabled);
}
