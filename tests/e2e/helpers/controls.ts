import { expect, type ElementHandle, type Locator } from "@playwright/test";

/**
 * Lists and tick boxes for tests that run in both interfaces: Nexus has plain controls and Web-Next has Web Awesome ones.
 * `list` is the control itself or, for a `wa-select`, what a test finds by role or label: the parts inside it.
 */
async function listElement(list: Locator) {
  const handle = await list.first().evaluateHandle((element) =>
    element.matches("select, wa-select") ? element : (element.getRootNode() as ShadowRoot).host);
  return { element: handle.asElement() as ElementHandle<HTMLElement>, plain: await handle.evaluate((element) => element.localName === "select") };
}

/** Chooses an option by its value, or by its text with `label`. */
export async function chooseOption(list: Locator, option: string | { label: string }): Promise<void> {
  const { element, plain } = await listElement(list);
  if (plain) { await element.selectOption(option); return; }
  const value = typeof option === "string" ? option : await element.evaluate((select, label) =>
    [...select.querySelectorAll("wa-option")].find((item) => item.textContent!.trim() === label)?.getAttribute("value"), option.label);
  // The middle of the control can be its label or its hint.
  await (await element.waitForSelector('[part~="combobox"]')).click();
  await (await element.waitForSelector(`wa-option[value="${value}"]`)).click();
  // The closed list fades out over what is below it, and would take the next click. Some pages replace the control instead.
  await element.evaluate(async (select) => {
    const popup = select.shadowRoot!.querySelector<HTMLElement & { active: boolean }>("wa-popup");
    while (select.isConnected && popup?.active) await new Promise(requestAnimationFrame);
  });
  expect(await element.evaluate((select) => (select as HTMLElement & { value: string | null }).value)).toBe(value);
}

/** The value of the chosen option, empty when nothing is chosen. */
export async function chosenValue(list: Locator): Promise<string> {
  return (await listElement(list)).element.evaluate((element) => (element as HTMLElement & { value: string | null }).value ?? "");
}

/** The options of the lists in `scope`. */
export const optionsOf = (scope: Locator) => scope.locator("option, wa-option");

/** Ticks or clears a tick box. Playwright's own `check()` refuses a Web Awesome one, because its drawing lies over the input. */
export async function tick(box: Locator, on: boolean): Promise<void> {
  if (await box.isChecked() !== on) await box.click({ force: true });
  await expect(box).toBeChecked({ checked: on });
}
