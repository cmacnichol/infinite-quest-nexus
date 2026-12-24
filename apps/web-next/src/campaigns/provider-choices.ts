import { problemText } from "../ui/blocks.js";
import { createButton, createField, createSelect, setSelectOptions, type ChoiceOption, type FieldControl } from "../ui/controls.js";

export type ProviderChoice = Readonly<{
  id: string; name: string; providerType: string; providerRole: string;
  enabled?: boolean | undefined; isDefault?: boolean | undefined; defaultModel?: string | undefined; configuration?: Readonly<Record<string, unknown>> | undefined;
}>;

/** The profiles for one kind of work, after a first choice that names none. The saved one stays in the list when it is off or gone. */
export function providerChoices(providers: readonly ProviderChoice[], role: "text" | "image", saved: string | null, none: string): ChoiceOption[] {
  const listed = providers.filter((provider) => provider.providerRole === role && (provider.enabled !== false || provider.id === saved));
  return [
    { value: "", label: none },
    ...(saved && !listed.some((provider) => provider.id === saved) ? [{ value: saved, label: "Saved provider unavailable" }] : []),
    ...listed.map((provider) => ({ value: provider.id, label: `${provider.name}${provider.enabled === false ? " (turned off)" : provider.isDefault ? " (default)" : ""}` }))
  ];
}

/**
 * Who does the campaign's supporting work: the default Auxiliary model, named as it is now, the story model, or a profile. A saved
 * profile that cannot be used stays in the list, because the story model works in its place and not the default.
 * `meaning` says which model the default is. In the closed list a long model name would be cut off.
 */
export function auxiliaryModelChoices(providers: readonly ProviderChoice[], saved: string): Readonly<{ options: ChoiceOption[]; unavailable: boolean; meaning: string }> {
  const usable = providers.filter((provider) => provider.providerRole === "auxiliary" && provider.enabled !== false);
  const standard = usable.find((provider) => provider.isDefault) ?? (usable.length === 1 ? usable[0] : undefined);
  const unavailable = saved !== "default" && saved !== "story" && !usable.some((provider) => provider.id === saved);
  return { unavailable, meaning: standard ? `Default now uses ${standard.defaultModel || standard.name}.` : "Default now uses the story model, because there is no default Auxiliary model.", options: [
    { value: "default", label: `Default: ${standard?.name ?? "story model"}` },
    { value: "story", label: "Story model" },
    ...usable.map((provider) => ({ value: provider.id, label: provider.name })),
    ...(unavailable ? [{ value: saved, label: `${providers.find((provider) => provider.id === saved)?.name ?? "Saved profile"} (unavailable)` }] : [])
  ] };
}

/** Only enabled embedding profiles can be chosen. Another saved one is named, but it is not kept. */
export function embeddingProviderChoices(providers: readonly ProviderChoice[], saved: string | null): ChoiceOption[] {
  const usable = providers.filter((provider) => provider.providerRole === "embedding" && provider.enabled === true);
  const choices = usable.map((provider) => ({ value: provider.id, label: `${provider.name}${provider.isDefault ? " (default)" : ""}` }));
  if (!saved || usable.some((provider) => provider.id === saved)) {
    return [{ value: "", label: usable.length ? "Select an embedding provider" : "No embedding providers yet" }, ...choices];
  }
  const provider = providers.find((item) => item.id === saved);
  return [
    { value: "", label: "Choose an eligible embedding provider", disabled: true },
    { value: saved, label: provider ? `${provider.name} (cannot be used here)` : "Saved provider unavailable", disabled: true },
    ...choices
  ];
}

/** The model saved on an enabled embedding profile, or "" when it has none that can embed. */
export function embeddingProfileModel(providers: readonly ProviderChoice[], providerId: string): string {
  const provider = providers.find((item) => item.id === providerId && item.providerRole === "embedding" && item.enabled === true);
  const model = String(provider?.defaultModel ?? "").trim();
  return model.startsWith("@preset/") ? "" : model;
}

/** A model name that can be typed, or chosen from what the provider offers. */
export function createModelField(document: Document, options: Readonly<{
  label: string;
  value: string;
  /** Names the kind of models, as in "Load image models". */
  kind: string;
  provider(): string | null;
  load(providerId: string): Promise<Readonly<{ models: readonly Readonly<{ id: string; displayName: string }>[] }>>;
  live(): boolean;
}>): Readonly<{ element: HTMLElement; field: FieldControl; providerChanged(): void }> {
  const element = document.createElement("div"), status = document.createElement("p");
  element.className = "model-field";
  const field = createField(document, options.label, { value: options.value, maxLength: 500 });
  const list = createSelect(document, `Offered ${options.kind} models`, [], "");
  status.setAttribute("role", "status");
  list.hidden = true;
  let request = 0;
  const providerChanged = () => {
    request += 1;
    list.hidden = true;
    status.textContent = "";
    load.disabled = !options.provider();
  };
  const load = createButton(document, `Load ${options.kind} models`, { onClick: async () => {
    const provider = options.provider(), current = ++request;
    if (!provider) return;
    const live = () => options.live() && request === current && options.provider() === provider;
    load.disabled = true;
    status.textContent = "Loading models…";
    try {
      const { models } = await options.load(provider);
      if (!live()) return;
      status.textContent = models.length ? "" : "This provider offers no models.";
      list.hidden = !models.length;
      // A name that the provider does not offer stays in the field, and the list then shows nothing.
      const known = models.some((model) => model.id === field.value);
      setSelectOptions(list, [...(known ? [] : [{ value: "", label: "Choose a model", disabled: true }]), ...models.map((model) => ({ value: model.id, label: model.displayName }))], known ? field.value : "");
    } catch (error) {
      if (live()) status.textContent = problemText(error);
    } finally { if (options.live() && request === current) load.disabled = !options.provider(); }
  } });
  list.addEventListener("change", () => {
    if (!list.value || list.value === field.value) return;
    field.value = list.value;
    field.dispatchEvent(new document.defaultView!.Event("input", { bubbles: true }));
  });
  element.append(field, load, list, status);
  providerChanged();
  return { element, field, providerChanged };
}
