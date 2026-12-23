/**
 * Three ways a Web Awesome control differs from a native one, closed here once so pages can use it as usual:
 *
 * - `focus()` and `click()` fail on a control that was just created, because it draws itself a moment later.
 * - `aria-*` set on a `wa-button` stays on the outer element, while a screen reader reads the button inside it.
 * - A `wa-select` remembers its options, so right after they are replaced it does not know the value it was given.
 */
type LitControl = HTMLElement & { hasUpdated: boolean; performUpdate(): void };
type LitControlClass = { prototype: LitControl; addInitializer(initializer: (control: LitControl) => void): void };

const FORWARDED = ["aria-label", "aria-pressed", "aria-expanded", "aria-haspopup", "aria-current", "aria-describedby"] as const;

function drawBeforeFocus(controlClass: LitControlClass): void {
  const { prototype } = controlClass;
  for (const method of ["focus", "click"] as const) {
    const original = prototype[method] as (options?: FocusOptions) => void;
    prototype[method] = function (this: LitControl, options?: FocusOptions) {
      if (!this.isConnected) return;
      if (!this.hasUpdated) this.performUpdate();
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
  const button = customElements.get("wa-button") as unknown as LitControlClass | undefined;
  button?.addInitializer((host) => {
    (host as LitControl & { addController(controller: { hostUpdated(): void }): void }).addController({ hostUpdated: () => forwardAria(host) });
    new MutationObserver(() => forwardAria(host)).observe(host, { attributes: true, attributeFilter: [...FORWARDED] });
  });
}
