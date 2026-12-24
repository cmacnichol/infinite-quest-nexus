/**
 * Five ways a Web Awesome control differs from a native one, closed here once so pages can use it as usual:
 *
 * - `focus()` and `click()` fail on a control that was just created, because it draws itself a moment later.
 * - `aria-*` set on a `wa-button` stays on the outer element, while a screen reader reads the button inside it.
 * - `aria-label` set on a `wa-checkbox` stays outside in the same way, so the reader says only the text beside the box.
 * - `aria-invalid` set on a field or a checkbox stays on the outer element too, so a screen reader does not say that it has an error.
 * - A `wa-select` remembers its options, so right after they are replaced it does not know the value it was given.
 */
type LitControl = HTMLElement & { hasUpdated: boolean; performUpdate(): void };
type LitControlClass = { prototype: LitControl; addInitializer(initializer: (control: LitControl) => void): void };

const FORWARDED = ["aria-label", "aria-pressed", "aria-expanded", "aria-haspopup", "aria-current", "aria-describedby"] as const;
const CHECKBOX_FORWARDED = ["aria-label", "aria-invalid"] as const;

/** Draws a control and the controls it is made of. The input of a list is inside a `wa-popup`, which shows nothing until it is drawn too. */
function drawNow(control: LitControl): void {
  control.performUpdate();
  for (const part of control.shadowRoot?.querySelectorAll<LitControl>("*") ?? []) if (part.hasUpdated === false) drawNow(part);
}

function drawBeforeFocus(controlClass: LitControlClass): void {
  const { prototype } = controlClass;
  for (const method of ["focus", "click"] as const) {
    const original = prototype[method] as (options?: FocusOptions) => void;
    prototype[method] = function (this: LitControl, options?: FocusOptions) {
      if (!this.isConnected) return;
      if (!this.hasUpdated) drawNow(this);
      original.call(this, options);
    };
  }
}

function forwardAria(host: LitControl): void {
  const inner = host.shadowRoot?.querySelector<HTMLElement>('[part~="button"]');
  if (!inner) return;
  for (const name of FORWARDED) {
    const value = host.getAttribute(name);
    if (name === "aria-describedby") {
      // An id cannot be resolved from inside the button, so the elements themselves are handed over.
      const described = (value ?? "").split(/\s+/u).filter(Boolean).flatMap((id) => host.ownerDocument.getElementById(id) ?? []);
      inner.ariaDescribedByElements = described.length ? described : null;
    } else if (value === null) inner.removeAttribute(name);
    else if (inner.getAttribute(name) !== value) inner.setAttribute(name, value);
  }
}

function forwardToCheckbox(host: LitControl): void {
  const box = host.shadowRoot?.querySelector<HTMLElement>('input[type="checkbox"]');
  for (const name of CHECKBOX_FORWARDED) {
    const value = host.getAttribute(name);
    if (value === null) box?.removeAttribute(name);
    else box?.setAttribute(name, value);
  }
}

const markedInvalid = new WeakSet<HTMLElement>();

/** Hands the mark to the element that takes the text. Taking it away leaves what a list says about itself. */
function forwardInvalid(host: LitControl): void {
  const inner = host.shadowRoot?.querySelector<HTMLElement>('[part~="input"], [part~="textarea"], [part~="display-input"]');
  if (!inner) return;
  if (host.getAttribute("aria-invalid") === "true") {
    markedInvalid.add(host);
    if (inner.getAttribute("aria-invalid") !== "true") inner.setAttribute("aria-invalid", "true");
  } else if (markedInvalid.delete(host)) inner.setAttribute("aria-invalid", "false");
}

/** Repeats `forward` whenever the control is drawn or one of the attributes changes. */
function keepForwarded(name: string, attributes: readonly string[], forward: (host: LitControl) => void): void {
  const controlClass = customElements.get(name) as unknown as LitControlClass | undefined;
  controlClass?.addInitializer((host) => {
    (host as LitControl & { addController(controller: { hostUpdated(): void }): void }).addController({ hostUpdated: () => forward(host) });
    new MutationObserver(() => forward(host)).observe(host, { attributes: true, attributeFilter: [...attributes] });
  });
}

function readOptionsEachTime(selectClass: { prototype: HTMLElement & { getAllOptions(): Element[] } }): void {
  selectClass.prototype.getAllOptions = function () { return [...this.querySelectorAll("wa-option")]; };
}

/** Call once per control class, after it is defined and before the page creates any control. */
export function installControlBehavior(names: readonly string[]): void {
  for (const name of names) {
    const controlClass = customElements.get(name) as unknown as LitControlClass | undefined;
    if (controlClass) drawBeforeFocus(controlClass);
  }
  const select = customElements.get("wa-select") as unknown as Parameters<typeof readOptionsEachTime>[0] | undefined;
  if (select) readOptionsEachTime(select);
  keepForwarded("wa-button", FORWARDED, forwardAria);
  keepForwarded("wa-checkbox", CHECKBOX_FORWARDED, forwardToCheckbox);
  for (const name of ["wa-input", "wa-textarea", "wa-select"]) keepForwarded(name, ["aria-invalid"], forwardInvalid);
}
