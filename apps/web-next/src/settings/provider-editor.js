import { bindEditDialogDismissal, requestEditDismissal } from "@infinite-quest/client-web";
import { providerTokenDefaults, openAiReasoningOptions, resolveChatCompletions, assessProviderSchemas, matchingInventory, createSelectionEditorState, pricePerMillionTokens, pricePerToken, providerReadinessForRole, providerSamplingSettings, providerStreamingEnabled, effectiveSchemaPolicy, reduceSelectionEditor, serializeSelectionEditorPatch, takesEnteredPrices } from "@infinite-quest/client-core";
import { nativePresetSupport } from "@infinite-quest/client-web";
import { providerBaseUrlSchema, providerRejectionMessage } from "@infinite-quest/client-core";
import markup from "./provider-editor.html?raw";

export function mountProviderEditor(root, ports) {
  const document = root.ownerDocument;
  const window = document.defaultView;
  const controller = new AbortController();
  const signal = controller.signal;
  root.innerHTML = markup;
  const elements = Object.fromEntries([...root.querySelectorAll("[id]")].map(element => [element.id, element]));
  let providers = [];
  let providerInventoryObservations = [];
  let providerInventoryRequestSequence = 0;
  const providerInventoryRequestEpochs = new Map();
  let editingProviderId = "";
  let discoveredProfileModels = [];
  let discoveredProfileModelsIdentity = "";
  let responseFormatCapabilitySequence = 0;
  let responseFormatCapabilityProfile = null;
  let nativeTextExecutionPlansSupportState = "loading";
  let providerSelectionEditor = null;
  let providerSelectionRequestSequence = 0;
  let providerPresetListController = null;
  let providerPresetDetailController = null;
  let providerSelectionCredentialRevision = 0;
  const SOGNI_DEFAULT_CONFIGURATION = Object.freeze({
    defaultWidth: 1280,
    defaultHeight: 720,
    defaultAspectRatio: "16:9",
    defaultImageCount: 1,
    defaultOutputFormat: "png",
    defaultQuality: "auto",
    pollIntervalMs: 2000,
    maximumPollIntervalMs: 10000,
    generationTimeoutMs: 180000,
    maximumAttempts: 3,
    modelDiscoveryEnabled: true
  });
  const SOGNI_SDK_DEFAULT_CONFIGURATION = Object.freeze({
    ...SOGNI_DEFAULT_CONFIGURATION,
    network: "fast",
    tokenType: "auto",
    contentFilter: "enabled",
    defaultSizePreset: "custom",
    defaultSteps: "",
    defaultGuidance: "",
    defaultSeed: "",
    defaultSampler: "",
    defaultScheduler: "",
    defaultPreviewCount: 0,
    generationTimeoutMs: 600000
  });

  let providerSaveBusy = false;
  let formDestination = "";
  let inventoryRequest = null;
  let editableContext = null;
  let clampedOutput = null;
  let outputEdited = false;
  let contextEdited = false;
  const tokenDefaults = (context) => providerTokenDefaults(elements.providerType.value, elements.providerRole.value, context);
  const defaultContext = () => String(tokenDefaults().contextWindowTokens);
  const rangeDefaults = [elements.providerSogniSteps, elements.providerSogniGuidance, elements.providerSogniPreviewCount]
    .map(input => ({input, min: input.min, max: input.max, step: input.step}));
  const destination = () => JSON.stringify([elements.providerType.value, elements.providerRole.value, elements.providerBaseUrl.value.trim()]);
  const suppliedCredential = () => elements.providerApiKey.value.trim();
  function sameSavedDestination(profile) {
    return profile && profile.providerType === elements.providerType.value && profile.providerRole === elements.providerRole.value
      && profile.baseUrl === elements.providerBaseUrl.value.trim();
  }
  function restoreConfiguredLimits(destinationChanged) {
    if (elements.providerContextTokens.readOnly) {
      elements.providerContextTokens.value = destinationChanged ? defaultContext() : editableContext ?? elements.providerContextTokens.value;
    }
    if (clampedOutput && elements.providerOutputTokens.value === clampedOutput.effective) {
      elements.providerOutputTokens.value = clampedOutput.configured;
    }
    editableContext = null;
    clampedOutput = null;
  }
  function invalidateInventory(destinationChanged) {
    inventoryRequest?.abort();
    inventoryRequest = null;
    clearResponseFormatCapability();
    providerSelectionCredentialRevision++;
    const hadInventory = discoveredProfileModels.length > 0;
    const previousModel = elements.providerDefaultModel.value;
    if (destinationChanged && discoveredProfileModels.some(model => profileModelValue(model) === previousModel)) {
      elements.providerDefaultModel.value = "";
      if (providerSelectionEditor?.mode === "model") setProviderSelectionState({type:"modelDraftChanged", modelId:"", responseFormatPolicy: elements.providerResponseFormatPolicy.value});
    }
    discoveredProfileModels = [];
    discoveredProfileModelsIdentity = "";
    elements.providerModelPickerList.replaceChildren();
    elements.providerModelPickerStatus.textContent = "";
    elements.providerCustomModel.value = "";
    elements.refreshProviderModels.disabled = false;
    elements.refreshProviderModelDialog.disabled = false;
    restoreConfiguredLimits(destinationChanged);
    applyProfileModelContext();
    if (hadInventory) {
      for (const {input, min, max, step} of rangeDefaults) { input.min = min; input.max = max; input.step = step; }
      for (const [select, fallback] of [[elements.providerSogniSampler, ""], [elements.providerSogniScheduler, ""], [elements.providerSogniSizePreset, "custom"]]) {
        const selected = select.value;
        select.replaceChildren(new Option(fallback ? "Custom dimensions" : "Model default", fallback));
        if (!destinationChanged && selected && selected !== fallback) select.add(new Option(selected, selected, true, true));
      }
      applySogniWorkerTypeOptions(null);
    }
    if (providerSelectionEditor) setProviderSelectionState({type:"authorityChanged", ...providerSelectionAuthority(providers.find(p => p.id === editingProviderId))});
  }
  function clearBaseUrlWarning() {
    elements.providerBaseUrl.removeAttribute("aria-invalid");
    elements.providerBaseUrlWarning.hidden = true;
  }
  function validProviderDestination() {
    if (providerBaseUrlSchema.safeParse(elements.providerBaseUrl.value).success) return true;
    elements.providerBaseUrl.setAttribute("aria-invalid", "true");
    elements.providerBaseUrlWarning.textContent = "Use HTTP or HTTPS without credentials, a query or a fragment.";
    elements.providerBaseUrlWarning.hidden = false;
    elements.providerBaseUrl.focus();
    return false;
  }
  function syncDestination() {
    clearBaseUrlWarning();
    const next = destination();
    if (next === formDestination) return;
    formDestination = next;
    elements.providerApiKey.value = "";
    invalidateInventory(true);
  }
  const DEFAULT_LM_STUDIO_BASE_URL = "http://localhost:1234";
  const providerPresetsApi = ports.presets;
  const openManagedModal = dialog => dialog.showModal();
  let baseline = "";
  let opener = null;
  const snapshot = () => JSON.stringify([...elements.providerForm.elements].map(control =>
    control.type === "password" ? Boolean(control.value) : [control.value, control.checked]));
  function openEditDialog(dialog, trigger = document.activeElement) {
    baseline = snapshot();
    opener = trigger;
    dialog.showModal();
  }
  function dismissalOptions() {
    return {
      isBusy: () => providerSaveBusy, isDirty: () => snapshot() !== baseline,
      isCurrent: () => !signal.aborted, returnFocusTo: opener,
      discard: () => { resetProviderForm(); baseline = snapshot(); },
      confirm: () => new Promise(resolve => {
        const decision = elements.discardChangesDialog;
        decision.returnValue = "";
        decision.addEventListener("close", () => resolve(decision.returnValue === "discard" ? "discard" : "stay"), {once:true});
        decision.showModal();
      })
    };
  }
  const releaseCancel = bindEditDialogDismissal(elements.providerDialog, dismissalOptions);
  const dismissEditDialog = dialog => requestEditDismissal({dialog, ...dismissalOptions()});
  function providerMessage(message, type = "") {
    elements.providerStatus.textContent = message;
    elements.providerStatus.className = `status ${type}`;
    elements.providerEditorStatus.textContent = message;
  }
  function reportProviderListReadFailure(message) {
    if (signal.aborted) return;
    const status = elements.providerListStatus;
    status.hidden = false;
    status.textContent = message + " ";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.id = "workflowRetryProviders";
    retry.textContent = "Retry provider profiles";
    retry.onclick = async () => {
      retry.disabled = true;
      try { await loadProviders(); }
      catch { if (!signal.aborted) retry.disabled = false; }
    };
    status.append(retry);
  }
  async function loadProviders() {
    const response = await ports.list(signal);
    if (signal.aborted) return;
    providers = response.providers;
    elements.providerListStatus.replaceChildren();
    elements.providerListStatus.hidden = true;
    renderProviderProfiles();
  }
  function number(value) {
    return Number(value || 0).toLocaleString();
  }
  function money(value, currency) {
    const amount = Number(value);
    if (!Number.isFinite(amount) || !/^[A-Z]{3}$/.test(String(currency || ""))) return "";
    if (amount > 0 && amount < 0.0001) {
      return `<${new Intl.NumberFormat(undefined, { style: "currency", currency, minimumFractionDigits: 4, maximumFractionDigits: 4 }).format(0.0001)}`;
    }
    return new Intl.NumberFormat(undefined, {
      style: "currency",
      currency,
      minimumFractionDigits: amount < 0.01 ? 4 : 2,
      maximumFractionDigits: amount < 0.01 ? 6 : 2
    }).format(amount);
  }
  function modelPricingLabel(model) {
    if (elements.providerType.value === "manifest" && elements.providerRole.value === "text") {
      if (model.id === "auto") return "Price depends on the serving model";
      const listed = model.manifest;
      const rate = (amount, direction) => {
        if (amount == null) return direction + " price unknown";
        const [whole, fraction = ""] = String(amount).split(".");
        return "$" + whole + "." + fraction.padEnd(2, "0") + " / 1M " + direction;
      };
      return [rate(listed?.inputUsdPerMillion, "input"), rate(listed?.outputUsdPerMillion, "output"),
        listed?.features?.join(", ")].filter(Boolean).join(" · ");
    }
    const pricing = model?.pricing;
    if (!pricing || !Array.isArray(pricing.entries) || !pricing.entries.length) return "";
    if (pricing.category === "image") {
      const byUnit = new Map();
      for (const entry of pricing.entries) {
        const key = `${entry.unit || "unit"}:${entry.provider || ""}`;
        const current = byUnit.get(key);
        if (!current || Number(entry.costUsd) < Number(current.costUsd)) byUnit.set(key, entry);
      }
      return [...byUnit.values()].slice(0, 3).map((entry) => {
        const provider = entry.provider ? ` via ${entry.provider}` : "";
        return `${money(entry.costUsd, "USD")} / ${entry.unit}${provider}`;
      }).join(" · ");
    }
    return pricing.entries.map((entry) => {
      const perMillion = Number(entry.costUsd) * 1_000_000;
      const direction = entry.billable === "input_token" ? "input" : entry.billable === "output_token" ? "output" : entry.billable;
      return `${money(perMillion, "USD")} / 1M ${direction}`;
    }).join(" · ");
  }
  function safeWorkflowFailure(label, error) {
    const correlationId = typeof error?.correlationId === "string" && /^[a-z0-9-]{1,80}$/iu.test(error.correlationId)
      ? ` Reference: ${error.correlationId}.`
      : "";
    return `${label}${correlationId}`;
  }
  function providerTypeLabel(providerType) {
    return providerType === "sogni" ? "Sogni Creative Workflow (REST)"
      : providerType === "sogni_sdk" ? "Sogni Supernet SDK"
        : providerType === "anthropic" ? "Anthropic"
          : providerType === "openai" ? "OpenAI"
          : providerType;
  }
  function enabledProviders(role) {
    return providers.filter((provider) => provider.providerRole === role && provider.enabled);
  }
  function providerReadinessCapabilityLabel(status) {
    const labels = {
      "not-applicable": "Not applicable",
      unknown: "Unknown",
      advertised: "Advertised, not verified",
      expired: "Expired",
      malformed: "Malformed evidence",
      "identity-mismatch": "Does not match current model/schema",
      partial: "Partial coverage",
      unsupported: "Not supported",
      verified: "Verified for current schema"
    };
    return labels[status] || "Unknown";
  }

  function renderProviderReadiness() {
    for (const role of ["text", "image", "embedding"]) {
      const card = elements.providers.querySelector(`[data-provider-readiness="${role}"]`);
      if (!card) continue;
      const now = Date.now();
      const readiness = providerReadinessForRole(role, providers, providerInventoryObservations, now, Date.parse);
      const profile = providers.find(item => item.id === readiness.profileId);
      const observation = profile && inventoryObservation(profile);
      card.dataset.readinessState = readiness.state;
      card.querySelector("[data-readiness-health]").textContent = readiness.health.replaceAll("-", " ");
      const unlisted = observation?.status === "available" && profile.defaultModel && !observation.modelIds.includes(profile.defaultModel);
      const failure = observation?.status === "unavailable" && observation.failure;
      card.querySelector("[data-readiness-inventory]").textContent = unlisted ? "unlisted"
        : failure ? "unavailable · " + failure : readiness.inventory.replaceAll("-", " ");
      card.querySelector("[data-readiness-capability]").textContent = providerReadinessCapabilityLabel(readiness.capability);
      if (role === "text") {
        const capability = observation?.responseFormatCapability ?? profile?.responseFormatCapability;
        const gaps = card.querySelector("[data-readiness-gaps]");
        gaps.textContent = "";
        if (capability?.requirements && readiness.capability !== "verified") {
          const coverage = assessProviderSchemas(capability, profile.defaultModel,
            providerStreamingEnabled(profile.configuration ?? {}), now, Date.parse);
          if (coverage.operations.length) {
            const missing = requiredSchemaGaps(capability.requirements, coverage.operations);
            gaps.textContent = modeSummary(coverage) + (missing.length ? " · " + missing.join(", ") : "");
          }
        }
      }
      card.querySelector("[data-readiness-state]").textContent = readiness.state === "ready"
        ? "Ready · current observed evidence"
        : readiness.state === "checking"
          ? "Checking model inventory…"
          : readiness.state === "not-configured"
            ? "Not configured"
            : "Not ready · see evidence above";
      const check = card.querySelector("[data-readiness-check]");
      check.hidden = !readiness.profileId;
      check.classList.toggle("hidden", !readiness.profileId);
      check.disabled = readiness.inventory === "checking";
      check.textContent = check.disabled ? "Checking inventory…" : "Check model inventory";
    }
  }

  function inventoryObservation(profile) {
    return matchingInventory(profile, providerInventoryObservations);
  }

  function inventoryIdentity(profile) {
    return {
      profileId: profile.id, role: profile.providerRole, providerType: profile.providerType,
      baseUrl: profile.baseUrl, modelId: profile.defaultModel, profileUpdatedAt: profile.updatedAt,
      registryDigest: profile.responseFormatCapability?.expectedRegistryDigest ?? null
    };
  }

  function inventoryFailure(error) {
    switch (error?.domainCode) {
      case "provider_request_rejected": {
        const message = providerRejectionMessage(error.details?.rejection);
        const status = error.details?.httpStatus;
        return message && Number.isInteger(status) && status >= 400 && status <= 599 ? "HTTP " + status + ". " + message : "";
      }
      case "model_list_forbidden": return "Access to the model list is forbidden (HTTP 403).";
      case "model_list_not_found": return "The model list endpoint was not found (HTTP 404).";
      case "invalid_model_list": return "The provider returned an invalid model list.";
      default: return "";
    }
  }

  function modelsForRole(models, role) {
    return role === "text" ? models.filter(model => !model.textOutputUnsupported) : models;
  }

  function observeInventory(profile, models, error) {
    const selected = models?.find(item => profileModelValue(item) === profile.defaultModel);
    const capability = selected?.responseFormatCapability ?? inventoryObservation(profile)?.responseFormatCapability;
    providerInventoryObservations = providerInventoryObservations.filter(item => item.profileId !== profile.id);
    const checkedAt = new Date().toISOString();
    // A successful saved-profile discovery records a healthy check on the server.
    if (models) providers = providers.map(item => item.id === profile.id
      ? { ...item, healthStatus: "healthy", lastHealthCheckAt: checkedAt, consecutiveFailures: 0, lastHealthError: null } : item);
    providerInventoryObservations.push({
      ...inventoryIdentity(profile), checkedAt,
      status: models ? "available" : "unavailable", modelIds: models?.map(profileModelValue).filter(Boolean) ?? [],
      failure: inventoryFailure(error),
      ...(capability?.model === profile.defaultModel ? { responseFormatCapability: capability } : {})
    });
  }

  async function refreshProviderReadinessInventory(role) {
    const card = elements.providers.querySelector(`[data-provider-readiness="${role}"]`);
    const readiness = providerReadinessForRole(role, providers, providerInventoryObservations, Date.now(), Date.parse);
    const profile = providers.find((item) => item.id === readiness.profileId);
    if (!card || !profile) return;
    const identity = inventoryIdentity(profile);
    const requestEpoch = ++providerInventoryRequestSequence;
    providerInventoryRequestEpochs.set(profile.id, requestEpoch);
    const previous = inventoryObservation(profile);
    providerInventoryObservations = providerInventoryObservations.filter((item) => item.profileId !== profile.id);
    providerInventoryObservations.push({ ...previous, ...identity, status: "checking", modelIds: [], checkedAt: null });
    renderProviderReadiness();
    try {
      const result = await ports.models(profile.id, signal);
      if (providerInventoryRequestEpochs.get(profile.id) !== requestEpoch) return;
      const currentProfile = providers.find((item) => item.id === profile.id);
      if (!currentProfile || !matchingInventory(currentProfile, [identity])) return;
      observeInventory(profile, Array.isArray(result.models) ? modelsForRole(result.models, role) : null);
    } catch (error) {
      if (providerInventoryRequestEpochs.get(profile.id) !== requestEpoch) return;
      observeInventory(profile, null, error);
    } finally {
      if (providerInventoryRequestEpochs.get(profile.id) === requestEpoch) {
        providerInventoryRequestEpochs.delete(profile.id);
        renderProviderReadiness();
      }
    }
  }
  function renderProviderProfiles() {
    renderProviderReadiness();
    elements.providerProfileList.replaceChildren();
    if (!providers.length) {
      elements.providerProfileList.innerHTML = '<p class="muted">No provider profiles have been added.</p>';
      return;
    }
    for (const provider of providers) {
      const row = document.createElement("div");
      row.className = "provider-profile";
      const details = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = provider.name;
      const summary = document.createElement("span");
      const selection = providerTextSelection(provider);
      const selectionLabel = selection.kind === "openrouter_preset" ? `Preset · ${selection.slug}` : `Model · ${selection.modelId || "not selected"}`;
      summary.textContent = `${provider.providerRole} · ${providerTypeLabel(provider.providerType)} · ${selectionLabel} · ${Number(provider.requestTimeoutMs || 300000) / 60000} min timeout`;
      details.append(title, summary);
      if (provider.providerRole === "intent") {
        const retired = document.createElement("span");
        retired.className = "default-badge";
        retired.textContent = "Retired classifier profile · retained for historical provenance";
        details.append(retired);
        row.append(details);
        elements.providerProfileList.append(row);
        continue;
      }
      const actions = document.createElement("div");
      actions.className = "button-row";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "button secondary";
      edit.textContent = "Edit";
      edit.addEventListener("click", () => beginProviderEdit(provider));
      actions.append(edit);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "button danger";
      remove.textContent = "Delete";
      remove.addEventListener("click", async () => {
        const impact = "Campaign assignments and provider-linked jobs, chains, or derived data may be removed.";
        if (!window.confirm(`Delete provider profile “${provider.name}”? ${impact}`)) return;
        remove.disabled = true;
        try {
          await ports.remove(provider.id, signal);
          if (editingProviderId === provider.id) resetProviderForm();
          await loadProviders();
          providerMessage(`${provider.name} deleted. Campaigns now use another default profile when available.`, "success");
        } catch (error) {
          providerMessage(error.message || String(error), "error");
          remove.disabled = false;
        }
      });
      actions.append(remove);
      const implicitlyDefault = provider.enabled && enabledProviders(provider.providerRole).length === 1;
      if (provider.isDefault || implicitlyDefault) {
        const badge = document.createElement("span");
        badge.className = "default-badge";
        badge.textContent = provider.isDefault ? "My default" : "Default (only profile)";
        details.append(badge);
        row.append(details, actions);
      } else {
        const makeDefault = document.createElement("button");
        makeDefault.type = "button";
        makeDefault.className = "button secondary";
        makeDefault.textContent = "Make default";
        makeDefault.addEventListener("click", async () => {
          makeDefault.disabled = true;
          try {
            await ports.makeDefault(provider.id, signal);
            await loadProviders();
            providerMessage(`${provider.name} is now the default ${provider.providerRole} profile.`, "success");
          } catch { providerMessage("The default profile could not be changed.", "error"); makeDefault.disabled = false; }
        });
        actions.append(makeDefault);
        row.append(details, actions);
      }
      elements.providerProfileList.append(row);
    }
  }
  const providerOverrideFields = Object.freeze({
    temperature: "providerOverrideTemperature",
    top_p: "providerOverrideTopP",
    top_k: "providerOverrideTopK",
    frequency_penalty: "providerOverrideFrequencyPenalty",
    presence_penalty: "providerOverridePresencePenalty",
    repetition_penalty: "providerOverrideRepetitionPenalty",
    min_p: "providerOverrideMinP",
    top_a: "providerOverrideTopA",
    seed: "providerOverrideSeed",
    max_tokens: "providerOverrideMaxTokens",
    max_completion_tokens: "providerOverrideMaxCompletionTokens"
  });

  function providerTextSelection(provider = null) {
    if (provider?.textSelection?.kind === "openrouter_preset" || provider?.textSelection?.kind === "model") return provider.textSelection;
    const value = String(provider?.defaultModel || "");
    const match = /^@preset\/([a-z0-9](?:[a-z0-9._-]*[a-z0-9])?)$/u.exec(value);
    return match ? { kind: "openrouter_preset", slug: match[1] } : { kind: "model", modelId: value };
  }

  function providerSelectionAuthority(provider = null) {
    return {
      profileRevision: provider ? `${provider.id}:${provider.updatedAt || "saved"}` : "new",
      configurationRevision: JSON.stringify(provider?.configuration || {}),
      credentialRevision: `${provider?.hasApiKey === true}:${providerSelectionCredentialRevision}`
    };
  }

  function initializeProviderSelectionEditor(provider = null) {
    abortProviderPresetRequests();
    const authority = providerSelectionAuthority(provider);
    providerSelectionEditor = createSelectionEditorState({
      savedSelection: providerTextSelection(provider),
      responseFormatPolicy: provider?.providerType === "manifest" && (provider.defaultModel === "auto" || provider.configuration?.textResponseFormatPolicy !== "required")
        ? "legacy" : effectiveSchemaPolicy(provider?.configuration ?? {}),
      ...(provider?.configuration?.textExecutionOverrides ? { textExecutionOverrides: provider.configuration.textExecutionOverrides } : {}),
      ...authority
    });
    renderProviderSelectionEditor();
  }

  function activeProviderSelectionDraft() {
    if (!providerSelectionEditor) return null;
    return providerSelectionEditor.mode === "model" ? providerSelectionEditor.modelDraft : providerSelectionEditor.presetDraft;
  }

  function syncProviderSelectionSupport() {
    if (!elements.providerTextSelectionMode) return;
    const eligible = nativeTextExecutionPlansSupportState === "supported" && elements.providerRole.value === "text" && elements.providerType.value === "openrouter";
    const candidate = elements.providerRole.value === "text" && elements.providerType.value === "openrouter";
    elements.providerTextSelectionMode.classList.toggle("hidden", !eligible);
    elements.providerTextSelectionMode.hidden = !eligible;
    const needsV2 = elements.providerRole.value === "text" && ["openai", "anthropic", "manifest"].includes(elements.providerType.value);
    const showSupport = needsV2 || (candidate && !eligible);
    const note = elements.providerTextSelectionSupport;
    note.classList.toggle("hidden", !showSupport);
    note.hidden = !showSupport;
    if (!showSupport) return;
    if (needsV2) {
      note.textContent = nativeAdmissionNote(providerSelectionEditor.modelDraft.responseFormatPolicy);
    } else {
      note.textContent = nativeTextExecutionPlansSupportState === "loading"
        ? "Checking whether this server supports native Model/Preset selection…"
        : "This server does not advertise native text execution plans. The saved selection will be preserved when you save other settings.";
    }
  }

  function nativeAdmissionNote(policy) {
    if (nativeTextExecutionPlansSupportState === "loading") return "Checking native V2 admission…";
    if (nativeTextExecutionPlansSupportState === "unknown") return "Could not check native V2 admission. Reload Settings to check before starting a turn.";
    const enabled = nativeTextExecutionPlansSupportState === "supported";
    const status = enabled ? "Native V2 admission is enabled." : "Native V2 admission is disabled.";
    if (policy === "legacy") return status + " Legacy JSON is selected. New turns will run without a verified schema.";
    if (enabled) return status + " Each operation and delivery mode needs current verification records for this model.";
    return status + " New turns with Require verified schema are blocked. Set NATIVE_TEXT_EXECUTION_PLAN_ADMISSION=true and verify the model, or choose Legacy JSON under Advanced model and provider settings → Structured output.";
  }

  function setProviderSelectionState(event) {
    if (!providerSelectionEditor) return;
    if (event.type === "modeChanged" || event.type === "authorityChanged") abortProviderPresetRequests();
    if (event.type === "presetDraftChanged") abortProviderPresetRequests({ list: false });
    providerSelectionEditor = reduceSelectionEditor(providerSelectionEditor, event);
    renderProviderSelectionEditor();
  }

  function abortProviderPresetRequests({ list = true, detail = true } = {}) {
    if (list) { providerPresetListController?.abort(); providerPresetListController = null; }
    if (detail) { providerPresetDetailController?.abort(); providerPresetDetailController = null; }
  }

  function formatPresetObject(value) {
    const entries = Object.entries(value || {});
    return entries.length ? entries.map(([key, item]) => `${key}: ${Array.isArray(item) ? item.join(" → ") : String(item)}`).join(" · ") : "Provider defaults";
  }

  function renderProviderPresetDetail() {
    const detail = providerSelectionEditor?.detail.value;
    const presetMode = nativeTextExecutionPlansSupportState === "supported" && providerSelectionEditor?.mode === "preset";
    elements.providerPresetDetail.classList.toggle("hidden", !presetMode);
    elements.providerPresetDetail.hidden = !presetMode;
    if (!presetMode) return;
    if (providerSelectionEditor.detail.busy) {
      elements.providerPresetPrompt.textContent = "Loading preset details…";
      return;
    }
    if (providerSelectionEditor.detail.error) {
      elements.providerPresetPrompt.textContent = `Preset details are unavailable (${providerSelectionEditor.detail.error}${providerSelectionEditor.detail.errorField ? `: ${providerSelectionEditor.detail.errorField}` : ""}).`;
      return;
    }
    if (!detail) {
      elements.providerPresetPrompt.textContent = "Choose a preset to inspect its standard prompt.";
      elements.providerPresetVersion.textContent = "Unknown";
      elements.providerPresetModels.textContent = "Unknown";
      elements.providerPresetPolicy.textContent = "Unknown";
      elements.providerPresetLimits.textContent = "Unknown";
      elements.providerPresetParameters.textContent = "Inherited";
      return;
    }
    elements.providerPresetPrompt.textContent = detail.standardPrompt || "No standard prompt configured.";
    elements.providerPresetVersion.textContent = `${detail.version} · ${detail.versionId}`;
    elements.providerPresetModels.textContent = detail.candidateModelIds.length ? detail.candidateModelIds.join(" → ") : "No configured model candidates";
    elements.providerPresetPolicy.textContent = formatPresetObject(detail.providerPolicy);
    const limit = (value) => value === null ? "Unknown" : number(value);
    elements.providerPresetLimits.textContent = `Configured max_tokens: ${limit(detail.limits.configuredMaxTokens)} · configured max_completion_tokens: ${limit(detail.limits.configuredMaxCompletionTokens)} · effective max output: ${limit(detail.limits.effectiveMaxOutputTokens)} · context capacity unknown until execution`;
    elements.providerPresetParameters.textContent = formatPresetObject(detail.parameters);
  }

  function renderProviderOverrides() {
    const eligible = nativeTextExecutionPlansSupportState === "supported" && elements.providerRole.value === "text" && elements.providerType.value === "openrouter";
    elements.providerTextOverrides.classList.toggle("hidden", !eligible);
    elements.providerTextOverrides.hidden = !eligible;
    if (!eligible || !providerSelectionEditor) return;
    const intent = activeProviderSelectionDraft().overrideIntent;
    elements.providerTextOverrideMode.value = intent.mode;
    elements.providerTextOverrideFields.classList.toggle("hidden", intent.mode !== "explicit");
    elements.providerTextOverrideFields.hidden = intent.mode !== "explicit";
    const overrides = intent.mode === "explicit" ? intent.value : intent.mode === "preserve" ? intent.value || {} : {};
    for (const [key, id] of Object.entries(providerOverrideFields)) elements[id].value = overrides.parameters?.[key] ?? "";
    elements.providerOverrideContextTokens.value = overrides.conservativeContextWindowTokens ?? "";
  }

  function renderProviderSelectionEditor() {
    if (!providerSelectionEditor || !elements.providerSelectionModel) return;
    syncProviderSelectionSupport();
    const eligible = nativeTextExecutionPlansSupportState === "supported" && elements.providerRole.value === "text" && elements.providerType.value === "openrouter";
    const illustration = elements.providerRole.value === "image";
    const presetMode = providerSelectionEditor.mode === "preset";
    elements.providerSelectionModel.checked = !presetMode;
    elements.providerSelectionPreset.checked = presetMode;
    elements.providerModelSelectionField.classList.toggle("hidden", presetMode);
    elements.providerModelSelectionField.hidden = presetMode;
    elements.providerPresetSelectionPanel.classList.toggle("hidden", !eligible || !presetMode);
    elements.providerPresetSelectionPanel.hidden = !eligible || !presetMode;
    elements.providerResponseFormatPolicyField.classList.toggle("hidden", illustration || presetMode);
    elements.providerResponseFormatPolicyField.hidden = illustration || presetMode;
    elements.providerResponseFormatCapability.classList.toggle("hidden", illustration || presetMode);
    elements.providerResponseFormatCapability.hidden = illustration || presetMode;
    if (!presetMode) {
      elements.providerDefaultModel.value = providerSelectionEditor.modelDraft.modelId;
      syncTemperatureField();
      elements.providerResponseFormatPolicy.value = providerSelectionEditor.modelDraft.responseFormatPolicy;
      const automatic = elements.providerType.value === "manifest" && elements.providerDefaultModel.value === "auto";
      elements.providerResponseFormatPolicy.disabled = automatic;
      elements.providerResponseFormatPolicyNote.textContent = automatic
        ? "Automatic routing uses Legacy JSON. Set the context window and output limit to fit the models Manifest can select."
        : elements.providerType.value === "manifest"
        ? "Require a schema only after verifying this gateway, named upstream, model and operation. A change of upstream or a fallback blocks the reply."
        : elements.providerType.value === "lmstudio"
        ? "Nexus sends verified schemas through LM Studio Chat Completions. Legacy JSON uses native LM Studio chat."
        : elements.providerType.value === "anthropic"
        ? "Nexus sends Anthropic a verified schema in the form Anthropic accepts and checks the remaining limits itself. Anthropic has no JSON-object mode, so a schema is either required or not used."
        : elements.providerType.value === "openai"
        ? "Nexus sends OpenAI a verified schema as strict structured output, in the form OpenAI accepts, and checks the remaining limits itself. Nexus does not use OpenAI's JSON-object mode, so a schema is either required or not used."
        : compatibleChat()
        ? "Use Legacy JSON until the server and model are verified. Changing the Chat fields can require fresh verification."
        : providerSelectionEditor.modelDraft.responseFormatPolicy === "required"
        ? "Required is the default for new Model work and blocks before dispatch when exact current schema evidence is unavailable."
        : `${providerSelectionEditor.modelDraft.responseFormatPolicy === "legacy" ? "Legacy JSON" : "Automatic schema"} is an explicit historical compatibility override for this Model draft. New selections default to Required.`;
    } else {
      const draftSlug = providerSelectionEditor.presetDraft.slug;
      const selectedExists = providerSelectionEditor.list.presets.some((preset) => preset.slug === draftSlug);
      elements.providerPresetSelect.replaceChildren(new Option("Choose a preset", ""));
      if (draftSlug && !selectedExists) {
        const label = providerSelectionEditor.savedChoiceAvailability === "unavailable" ? `${draftSlug} · unavailable` : `${draftSlug} · saved selection`;
        elements.providerPresetSelect.append(new Option(label, draftSlug));
      }
      for (const preset of providerSelectionEditor.list.presets) elements.providerPresetSelect.append(new Option(`${preset.name} · ${preset.status}`, preset.slug));
      elements.providerPresetSelect.value = draftSlug;
      elements.providerPresetSelect.disabled = providerSelectionEditor.list.busy;
      elements.refreshProviderPresets.disabled = providerSelectionEditor.list.busy;
      elements.loadMoreProviderPresets.classList.toggle("hidden", providerSelectionEditor.list.nextOffset === null);
      elements.loadMoreProviderPresets.hidden = providerSelectionEditor.list.nextOffset === null;
      elements.loadMoreProviderPresets.disabled = providerSelectionEditor.list.busy;
      if (providerSelectionEditor.list.busy) elements.providerPresetStatus.textContent = "Loading OpenRouter presets…";
      else if (providerSelectionEditor.list.error) elements.providerPresetStatus.textContent = `Preset discovery failed (${providerSelectionEditor.list.error}${providerSelectionEditor.list.errorField ? `: ${providerSelectionEditor.list.errorField}` : ""}). Your selection is unchanged.`;
      else if (providerSelectionEditor.savedChoiceAvailability === "unavailable") elements.providerPresetStatus.textContent = `Saved preset ${draftSlug} is unavailable. It remains selected until you explicitly change it.`;
      else if (providerSelectionEditor.list.presets.length) elements.providerPresetStatus.textContent = `${providerSelectionEditor.list.presets.length} of ${providerSelectionEditor.list.totalCount} presets loaded.`;
      else elements.providerPresetStatus.textContent = "No presets loaded. Choose Refresh to query OpenRouter.";
    }
    renderProviderPresetDetail();
    renderProviderOverrides();
  }

  function compatibleChat() {
    return elements.providerType.value === "openai_compatible" && elements.providerRole.value === "text";
  }

  function chatSettings() {
    return {
      preset: elements.providerChatPreset.value,
      tokenLimitField: elements.providerChatToken.value,
      instructionRole: elements.providerChatRole.value,
      sampling: elements.providerChatSampling.checked,
      streamUsageOption: elements.providerChatUsage.checked,
      jsonObject: elements.providerChatJsonObject.checked
    };
  }

  function setChatSettings(chatCompletions) {
    const settings = resolveChatCompletions({ chatCompletions });
    elements.providerChatPreset.value = settings.preset;
    elements.providerChatToken.value = settings.tokenLimitField;
    elements.providerChatRole.value = settings.instructionRole;
    elements.providerChatSampling.checked = settings.sampling;
    elements.providerChatUsage.checked = settings.streamUsageOption;
    elements.providerChatJsonObject.checked = settings.jsonObject;
    elements.providerChatSetup.value = "";
  }

  function applyChatSetup(server) {
    // Only the operator can identify a compatible server. A model ID or URL is insufficient.
    const knownServer = server === "omlx" || server === "lmstudio";
    setChatSettings({ preset: "modern", streamUsageOption: knownServer, jsonObject: server !== "lmstudio" });
    const responseFormatPolicy = server === "omlx" ? "auto" : "legacy";
    elements.providerResponseFormatPolicy.value = responseFormatPolicy;
    setProviderSelectionState({ type: "modelDraftChanged", modelId: elements.providerDefaultModel.value.trim(), responseFormatPolicy });
  }

  function syncChatSummary() {
    if (!compatibleChat()) return;
    const fields = chatSettings();
    const format = elements.providerResponseFormatPolicy.selectedOptions[0]?.textContent;
    elements.providerChatSummary.textContent = [fields.tokenLimitField, fields.instructionRole,
      fields.sampling ? "Send temperature" : "No temperature", fields.streamUsageOption ? "Stream usage" : "No streamed usage", format].join(" · ");
  }

  function configurationWithStreamingChoice(existing) {
    const configuration = { ...existing, streaming: elements.providerStreaming.checked };
    delete configuration.streamingSupport;
    return configuration;
  }

  function providerPresetCandidate() {
    const existing = editingProviderId ? providers.find((item) => item.id === editingProviderId) : null;
    const discoverySelection = { kind: "model", modelId: providerSelectionEditor.modelDraft.modelId };
    return {
      name: elements.providerName.value || "Unsaved OpenRouter provider",
      providerType: "openrouter",
      providerRole: "text",
      baseUrl: elements.providerBaseUrl.value,
      defaultModel: discoverySelection.modelId,
      textSelection: discoverySelection,
      contextWindowTokens: Number(elements.providerContextTokens.value),
      maxOutputTokens: Number(elements.providerOutputTokens.value),
      temperature: Number(elements.providerTemperature.value),
      requestTimeoutMs: Math.round(Number(elements.providerRequestTimeoutMinutes.value) * 60000),
      ...(suppliedCredential() ? { apiKey: suppliedCredential() } : {}),
      enabled: elements.providerEnabled.checked,
      isDefault: elements.providerIsDefault.checked,
      configuration: { ...configurationWithStreamingChoice(existing?.configuration), textResponseFormatPolicy: "required" }
    };
  }

  function providerPresetDiagnostic(error) {
    const code = error?.details?.code;
    const knownCodes = ["authentication", "discovery_unavailable", "preset_missing", "preset_inactive", "preset_config_unsupported", "invalid_response"];
    const diagnostic = knownCodes.includes(code) ? code : error?.statusCode === 401 || error?.statusCode === 403 ? "authentication" : error?.statusCode === 404 ? "preset_missing" : "discovery_unavailable";
    const field = error?.details?.field;
    return { error: diagnostic, ...(diagnostic === "preset_config_unsupported" && typeof field === "string" && field.length <= 64 && /^[a-z_]+(?:\.[a-z_]+){0,2}$/u.test(field) ? { field } : {}) };
  }

  function useSavedProviderPresetApi() {
    const profile = providers.find((item) => item.id === editingProviderId);
    return Boolean(sameSavedDestination(profile) && !suppliedCredential());
  }

  async function loadProviderPresets({ offset = 0, refresh = false } = {}) {
    syncDestination();
    if (!validProviderDestination()) return;
    if (!providerSelectionEditor || providerSelectionEditor.mode !== "preset") return;
    providerPresetListController?.abort();
    const controller = new AbortController();
    providerPresetListController = controller;
    const requestId = `preset-list-${++providerSelectionRequestSequence}`;
    setProviderSelectionState({ type: "requestStarted", requestId, mode: "preset", offset });
    try {
      const page = useSavedProviderPresetApi()
        ? await providerPresetsApi.listSaved(editingProviderId, { offset, limit: 25, refresh }, controller.signal)
        : await providerPresetsApi.listCandidate(providerPresetCandidate(), { offset, limit: 25 }, controller.signal);
      setProviderSelectionState({ type: "listLoaded", requestId, page });
    } catch (error) {
      if (!controller.signal.aborted) setProviderSelectionState({ type: "requestFailed", requestId, ...providerPresetDiagnostic(error) });
    } finally {
      if (providerPresetListController === controller) providerPresetListController = null;
      setProviderSelectionState({ type: "requestFinished", requestId });
    }
  }

  async function loadProviderPresetDetail(slug) {
    syncDestination();
    if (!validProviderDestination()) return;
    if (!providerSelectionEditor || providerSelectionEditor.mode !== "preset" || !slug) return;
    providerPresetDetailController?.abort();
    const controller = new AbortController();
    providerPresetDetailController = controller;
    const requestId = `preset-detail-${++providerSelectionRequestSequence}`;
    setProviderSelectionState({ type: "detailRequestStarted", requestId, slug });
    try {
      const detail = useSavedProviderPresetApi()
        ? await providerPresetsApi.detailSaved(editingProviderId, slug, controller.signal)
        : await providerPresetsApi.detailCandidate(providerPresetCandidate(), slug, controller.signal);
      setProviderSelectionState({ type: "detailLoaded", requestId, detail });
    } catch (error) {
      if (!controller.signal.aborted) setProviderSelectionState({ type: "detailFailed", requestId, ...providerPresetDiagnostic(error) });
    } finally {
      if (providerPresetDetailController === controller) providerPresetDetailController = null;
      setProviderSelectionState({ type: "detailRequestFinished", requestId });
    }
  }

  function currentProviderExplicitOverrides() {
    const parameters = {};
    for (const [key, id] of Object.entries(providerOverrideFields)) {
      const raw = elements[id].value;
      if (raw !== "") parameters[key] = Number(raw);
    }
    const overrides = {};
    if (Object.keys(parameters).length) overrides.parameters = parameters;
    if (elements.providerOverrideContextTokens.value !== "") overrides.conservativeContextWindowTokens = Number(elements.providerOverrideContextTokens.value);
    return overrides;
  }

  function updateProviderOverrideIntent() {
    if (!providerSelectionEditor) return;
    const mode = elements.providerTextOverrideMode.value;
    const intent = mode === "inherit" ? { mode: "inherit" } : mode === "explicit" ? { mode: "explicit", value: currentProviderExplicitOverrides() } : { mode: "preserve", ...(activeProviderSelectionDraft().overrideIntent.value ? { value: activeProviderSelectionDraft().overrideIntent.value } : {}) };
    setProviderSelectionState({ type: providerSelectionEditor.mode === "model" ? "modelOverrideIntentChanged" : "presetOverrideIntentChanged", intent });
  }

  function resetProviderForm() {
    clearBaseUrlWarning();
    invalidateInventory(true);
    clearResponseFormatCapability();
    editingProviderId = "";
    elements.providerForm.reset();
    outputEdited = false;
    contextEdited = false;
    elements.providerName.value = nextAvailableProviderName("Local LM Studio");
    elements.providerType.value = "lmstudio";
    elements.providerRole.value = "text";
    elements.providerBaseUrl.value = DEFAULT_LM_STUDIO_BASE_URL;
    elements.providerContextTokens.value = defaultContext();
    syncOutputDefault();
    elements.providerTemperature.value = "0.8";
    setChatSettings({ preset: "modern" });
    elements.providerChatOverrides.open = false;
    elements.providerResponseFormatPolicy.value = "required";
    elements.providerRequestTimeoutMinutes.value = "5";
    elements.providerTrackingConcurrency.value = "";
    elements.providerPromptCacheLifetime.value = "1h";
    renderModelPrices({});
    applySogniConfiguration(SOGNI_DEFAULT_CONFIGURATION);
    elements.providerAdvancedSettings.open = false;
    elements.providerStreaming.checked = false;
    elements.providerEnabled.checked = true;
    elements.providerType.disabled = false;
    elements.providerRole.disabled = false;
    elements.saveProvider.textContent = "Save provider";
    elements.cancelProviderEdit.classList.remove("hidden");
    discoveredProfileModels = [];
    elements.providerModelPickerList.replaceChildren();
    elements.providerContextTokens.readOnly = false;
    elements.providerContextSource.textContent = "Choose a listed model to apply its advertised context length.";
    elements.providerContextSource.className = "field-note";
    initializeProviderSelectionEditor();
    syncProviderRoleSettings();
    formDestination = destination();
  }

  function clearResponseFormatCapability() {
    responseFormatCapabilitySequence += 1;
    responseFormatCapabilityProfile = null;
    if (!elements.providerResponseFormatCapability) return;
    elements.providerResponseFormatCapability.textContent = "Schema compatibility is unknown until the server returns a capability summary.";
    elements.providerResponseFormatCapability.className = "text-model-setting field-note";
  }

  function storedProfileMatchesResponseFormatIdentity() {
    const profile = providers.find((item) => item.id === editingProviderId);
    if (!profile) return false;
    return profile.providerRole === elements.providerRole.value
      && profile.providerType === elements.providerType.value
      && profile.baseUrl === elements.providerBaseUrl.value
      && (profile.defaultModel || "") === elements.providerDefaultModel.value
      && (profile.configuration?.reasoningEffort ?? "") === elements.providerReasoningEffort.value
      && (!compatibleChat() || JSON.stringify(resolveChatCompletions(profile.configuration)) === JSON.stringify(chatSettings()))
      && providerStreamingEnabled(profile.configuration ?? {}) === elements.providerStreaming.checked
      && effectiveSchemaPolicy(profile.configuration ?? {}) === elements.providerResponseFormatPolicy.value;
  }

  function responseFormatCapabilityIdentity() {
    return [editingProviderId, elements.providerRole.value, elements.providerType.value, elements.providerBaseUrl.value.trim(), elements.providerDefaultModel.value.trim(), elements.providerStreaming.checked, elements.providerResponseFormatPolicy.value, elements.providerReasoningEffort.value, compatibleChat() ? JSON.stringify(chatSettings()) : ""].join("\u001f");
  }

  function safeResponseFormatReason(reason) {
    switch (reason) {
      case "schema_incompatible": return "The current tracker schema is incompatible with this adapter.";
      case "discovery_unavailable": return "Server verification is unavailable.";
      case "non_text_output": return "This model lists only non-text outputs.";
      case "not_advertised": return "The model does not advertise the required parameters.";
      case "no_common_version": return "Streaming and recovery require the same verified Story version.";
      case "policy_mismatch": return "Only a different policy has current verification.";
      case "missing_verification": return "Missing verification.";
      case "missing_metadata": return "Missing model metadata.";
      default: return "";
    }
  }

  const operationLabels = {
    story: "Story", choices: "Choices", continuity_review: "Continuity review", rpg_assessment: "RPG assessment",
    event_trigger_before: "Before triggers", event_trigger_after: "After triggers",
    scene_coverage: "Scene coverage", event_coverage: "Event coverage", cast_discovery: "Character tracking"
  };

  function modeSummary(coverage) {
    return "Game: " + coverage.game + " · Storyteller: " + coverage.storyteller;
  }

  function requiredSchemaGaps(requirements, operations, missingOnly = false) {
    const rows = new Map(operations.map(row => [row.operation + (row.streaming ? ":stream" : ":nonstream"), row]));
    const gaps = [];
    for (const key of new Set([...requirements.game, ...requirements.storyteller])) {
      const row = rows.get(key);
      if (row && (missingOnly || row.state === "verified")) continue;
      const [operation, mode] = key.split(":");
      const delivery = operation === "story" ? (mode === "stream" ? " streaming" : " whole response") : "";
      gaps.push(operationLabels[operation] + delivery);
    }
    return gaps;
  }

  function renderResponseFormatCapability(capability, identity = responseFormatCapabilityIdentity()) {
    if (identity !== responseFormatCapabilityIdentity() || !elements.providerResponseFormatCapability) return;
    const status = elements.providerResponseFormatCapability;
    const assessment = assessProviderSchemas(capability, elements.providerDefaultModel.value.trim(),
      elements.providerStreaming.checked, Date.now(), Date.parse);
    const { state, operations } = assessment;
    const mixed = state === "unsupported" && !capability?.requirements && operations.some(row => row.state === "verified");
    const title = state === "verified" ? "Verified schema coverage" : mixed ? "Mixed schema coverage"
      : state === "unknown" ? "Schema compatibility is unknown" : providerReadinessCapabilityLabel(state);
    const modes = capability?.requirements && operations.length ? " · " + modeSummary(assessment) : "";
    status.className = "text-model-setting field-note" + (state === "verified" ? " success" : " warning");
    status.textContent = title + modes + ".";
    if (state !== "unsupported" && operations.some(row => row.reason === "policy_mismatch"
      && (!row.streaming || elements.providerStreaming.checked))) {
      const policy = elements.providerResponseFormatPolicy.value === "auto" ? "Use schema when verified" : "Require verified schema";
      status.textContent += " Some verification records use a different schema policy. Run the endpoint check again for " + policy + " with the saved streaming setting.";
    }
    if (!operations.length) return;
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Operation details and schema hashes";
    details.append(summary);
    for (const row of operations) {
      const item = document.createElement("div");
      const name = operationLabels[row.operation];
      const delivery = row.streaming ? " streaming" : row.operation === "story" ? " whole response" : "";
      const result = row.state === "unsupported" ? "unavailable" : row.state;
      const reason = safeResponseFormatReason(row.reason);
      const date = row.state === "verified" ? " · expires " + new Date(row.expiresAt).toLocaleString() : "";
      item.textContent = name + delivery + " · " + result + date + (reason ? " · " + reason : "");
      const hash = document.createElement("code");
      hash.textContent = row.schemaVersion + " · " + row.schemaHash;
      item.append(hash);
      details.append(item);
    }
    if (capability.requirements) {
      for (const name of requiredSchemaGaps(capability.requirements, operations, true)) {
        const missing = document.createElement("div");
        missing.textContent = name + " · Missing verification.";
        details.append(missing);
      }
    }
    status.append(details);
  }

  function nextAvailableProviderName(baseName) {
    const existingNames = new Set(providers.map((provider) => provider.name.trim().toLocaleLowerCase()));
    if (!existingNames.has(baseName.toLocaleLowerCase())) return baseName;
    let suffix = 2;
    while (existingNames.has(`${baseName} ${suffix}`.toLocaleLowerCase())) suffix += 1;
    return `${baseName} ${suffix}`;
  }

  function syncNewProfileDefaults() {
    if (!editingProviderId && !contextEdited && !elements.providerContextTokens.readOnly) {
      elements.providerContextTokens.value = defaultContext();
    }
    syncOutputDefault();
  }

  function syncOutputDefault() {
    if (editingProviderId || outputEdited) return;
    const context = Number(elements.providerContextTokens.value);
    if (Number.isSafeInteger(context) && context >= 1024) {
      elements.providerOutputTokens.value = String(tokenDefaults(context).maxOutputTokens);
    }
  }

  function syncReasoningField(selected = elements.providerReasoningEffort.value) {
    const native = elements.providerType.value === "openai";
    const options = native ? openAiReasoningOptions(elements.providerDefaultModel.value.trim()) : [];
    elements.providerReasoningNote.hidden = !native;
    if (native) elements.providerOutputTokens.setAttribute("aria-describedby", "providerReasoningNote");
    else elements.providerOutputTokens.removeAttribute("aria-describedby");
    elements.providerReasoningField.hidden = !options.length;
    elements.providerReasoningField.classList.toggle("hidden", !options.length);
    elements.providerReasoningField.setAttribute("aria-hidden", String(!options.length));
    const select = elements.providerReasoningEffort;
    select.replaceChildren(new Option("Model default", ""), ...options.map(value => new Option(value, value)));
    select.value = options.includes(selected) ? selected : "";
  }

  // A provider type or model that rejects a sampling setting does not offer it. An OpenAI profile sends a
  // temperature only to the models known to take it, so the field follows the chosen model.
  function syncTemperatureField() {
    syncReasoningField();
    const temperatureField = elements.providerTemperature.closest(".text-model-setting");
    const model = elements.providerType.value === "openai" ? elements.providerDefaultModel.value.trim() : undefined;
    syncChatSummary();
    const temperatureHidden = elements.providerRole.value === "image" || (compatibleChat() && !elements.providerChatSampling.checked) || !providerSamplingSettings(elements.providerType.value, model).temperature;
    temperatureField.classList.toggle("hidden", temperatureHidden);
    temperatureField.hidden = temperatureHidden;
    temperatureField.setAttribute("aria-hidden", String(temperatureHidden));
  }

  function syncProviderRoleSettings(options = {}) {
    const sogniRest = elements.providerType.value === "sogni";
    const sogniSdk = elements.providerType.value === "sogni_sdk";
    const sogni = sogniRest || sogniSdk;
    if (sogni) elements.providerRole.value = "image";
    // An Anthropic or OpenAI profile generates text. It has no image or embedding models.
    const anthropic = elements.providerType.value === "anthropic";
    const textOnly = anthropic || elements.providerType.value === "openai";
    if (textOnly && (elements.providerRole.value === "image" || elements.providerRole.value === "embedding")) elements.providerRole.value = "text";
    for (const option of elements.providerRole.options) {
      if (option.value === "image" || option.value === "embedding") option.disabled = textOnly;
    }
    // These providers support explicit policy choices only. Manifest automatic routing always uses Legacy JSON.
    const schemaOnly = textOnly || elements.providerType.value === "manifest";
    for (const option of elements.providerResponseFormatPolicy.options) {
      if (option.value === "auto") option.disabled = schemaOnly;
    }
    if (schemaOnly && elements.providerResponseFormatPolicy.value === "auto") elements.providerResponseFormatPolicy.value = "required";
    // The Model draft holds the policy too, and a later render restores the control from it.
    if (schemaOnly && providerSelectionEditor?.mode === "model" && providerSelectionEditor.modelDraft.responseFormatPolicy === "auto") {
      providerSelectionEditor = reduceSelectionEditor(providerSelectionEditor, {
        type: "modelDraftChanged", modelId: providerSelectionEditor.modelDraft.modelId, responseFormatPolicy: "required"
      });
    }
    const illustration = elements.providerRole.value === "image";
    elements.providerRoleNote.textContent = elements.providerRole.value === "image"
        ? "Illustration providers are independent from story text and use separate credentials."
        : elements.providerRole.value === "embedding"
          ? "Embedding providers index Chronicle memory and do not generate narration. Changing the model also updates campaigns that use it and indexes them again."
          : "Story text providers generate narration.";
    elements.providerStreaming.disabled = sogni;
    if (sogni) elements.providerStreaming.checked = false;
    elements.providerTrackingConcurrencyField.classList.toggle("hidden", elements.providerRole.value !== "text");
    // Only an Anthropic request carries a cache marker with a lifetime.
    elements.providerPromptCacheLifetimeField.classList.toggle("hidden", !anthropic);
    syncModelPrices();
    elements.providerRole.disabled = Boolean(editingProviderId) || sogni;
    for (const field of root.querySelectorAll(".text-model-setting")) {
      field.classList.toggle("hidden", illustration);
      field.hidden = illustration;
      field.setAttribute("aria-hidden", String(illustration));
    }
    syncTemperatureField();
    elements.providerChatSettings.classList.toggle("hidden", !compatibleChat());
    if (illustration) clearResponseFormatCapability();
    elements.providerSogniSettings.classList.toggle("hidden", !sogni);
    elements.providerSogniSettings.setAttribute("aria-hidden", String(!sogni));
    for (const control of elements.providerSogniSettings.querySelectorAll("input, select")) control.disabled = !sogni;
    elements.providerSogniSdkSettings.classList.toggle("hidden", !sogniSdk);
    elements.providerSogniSdkSettings.setAttribute("aria-hidden", String(!sogniSdk));
    for (const control of elements.providerSogniSdkSettings.querySelectorAll("input, select")) control.disabled = !sogniSdk;
    elements.providerSogniRestNote.classList.toggle("hidden", !sogniRest);
    elements.providerSogniSdkNote.classList.toggle("hidden", !sogniSdk);
    elements.providerSogniWebpFormat.hidden = !sogniSdk;
    elements.providerSogniWebpFormat.disabled = !sogniSdk;
    if (sogniRest && elements.providerSogniOutputFormat.value === "webp") elements.providerSogniOutputFormat.value = "png";
    renderProviderSelectionEditor();
  }

  function isIllustrationProviderForm() {
    return elements.providerRole.value === "image";
  }

  function applySogniConfiguration(configuration = {}, providerType = elements.providerType.value) {
    const config = { ...(providerType === "sogni_sdk" ? SOGNI_SDK_DEFAULT_CONFIGURATION : SOGNI_DEFAULT_CONFIGURATION), ...configuration };
    elements.providerSogniWidth.value = String(config.defaultWidth);
    elements.providerSogniHeight.value = String(config.defaultHeight);
    elements.providerSogniAspectRatio.value = config.defaultAspectRatio;
    elements.providerSogniImageCount.value = String(config.defaultImageCount);
    elements.providerSogniOutputFormat.value = config.defaultOutputFormat;
    elements.providerSogniQuality.value = config.defaultQuality;
    elements.providerSogniNetwork.value = config.network || "fast";
    elements.providerSogniTokenType.value = config.tokenType || "auto";
    elements.providerSogniContentFilter.value = config.contentFilter || "enabled";
    const configuredSizePreset = config.defaultSizePreset || "custom";
    elements.providerSogniSizePreset.replaceChildren(new Option("Custom dimensions", "custom"));
    if (configuredSizePreset !== "custom") elements.providerSogniSizePreset.append(new Option(configuredSizePreset, configuredSizePreset));
    elements.providerSogniSizePreset.value = configuredSizePreset;
    elements.providerSogniSteps.value = config.defaultSteps ?? "";
    elements.providerSogniGuidance.value = config.defaultGuidance ?? "";
    elements.providerSogniSeed.value = config.defaultSeed ?? "";
    elements.providerSogniSampler.replaceChildren(new Option("Model default", ""));
    if (config.defaultSampler) elements.providerSogniSampler.append(new Option(config.defaultSampler, config.defaultSampler));
    elements.providerSogniSampler.value = config.defaultSampler || "";
    elements.providerSogniScheduler.replaceChildren(new Option("Model default", ""));
    if (config.defaultScheduler) elements.providerSogniScheduler.append(new Option(config.defaultScheduler, config.defaultScheduler));
    elements.providerSogniScheduler.value = config.defaultScheduler || "";
    elements.providerSogniPreviewCount.value = String(config.defaultPreviewCount || 0);
    elements.providerSogniPollIntervalSeconds.value = String(Number(config.pollIntervalMs) / 1000);
    elements.providerSogniMaximumPollIntervalSeconds.value = String(Number(config.maximumPollIntervalMs) / 1000);
    elements.providerSogniGenerationTimeoutSeconds.value = String(Number(config.generationTimeoutMs) / 1000);
    elements.providerSogniMaximumAttempts.value = String(config.maximumAttempts);
    elements.providerSogniModelDiscoveryEnabled.checked = config.modelDiscoveryEnabled !== false;
  }

  function providerConfigurationFromForm(existingConfig = {}) {
    const configuration = configurationWithStreamingChoice(existingConfig);
    if (elements.providerType.value === "openai" && elements.providerReasoningEffort.value) {
      configuration.reasoningEffort = elements.providerReasoningEffort.value;
    } else delete configuration.reasoningEffort;
    if (compatibleChat()) {
      const settings = chatSettings();
      // Retain the stored representation on unchanged profiles, including legacy profiles with no preset.
      if (!editingProviderId || JSON.stringify(settings) !== JSON.stringify(resolveChatCompletions(existingConfig))) {
        const defaults = resolveChatCompletions({ chatCompletions: { preset: settings.preset } });
        configuration.chatCompletions = Object.fromEntries(Object.entries(settings)
          .filter(([key, value]) => key === "preset" || value !== defaults[key]));
      }
    }
    // Empty, or a profile that is not a text profile: character tracking shares the installation limit.
    const trackingConcurrency = Number(elements.providerTrackingConcurrency.value);
    if (elements.providerRole.value === "text" && elements.providerTrackingConcurrency.value.trim() !== ""
      && Number.isSafeInteger(trackingConcurrency) && trackingConcurrency >= 1 && trackingConcurrency <= 1000) configuration.trackingConcurrency = trackingConcurrency;
    else delete configuration.trackingConcurrency;
    // One hour is the default and is stored as no value, so a profile saved without a change keeps its configuration.
    if (elements.providerType.value === "anthropic" && elements.providerPromptCacheLifetime.value === "5m") configuration.promptCacheLifetime = "5m";
    else delete configuration.promptCacheLifetime;
    const modelPrices = modelPricesFromForm();
    if (modelPrices) configuration.modelPrices = modelPrices;
    else delete configuration.modelPrices;
    if (nativeTextExecutionPlansSupportState === "supported" && elements.providerRole.value === "text" && elements.providerType.value === "openrouter" && providerSelectionEditor) {
      const patch = serializeSelectionEditorPatch(providerSelectionEditor);
      const presetMode = providerSelectionEditor.mode === "preset";
      const hasSavedFormatPolicy = Object.prototype.hasOwnProperty.call(existingConfig, "textResponseFormatPolicy");
      if (!hasSavedFormatPolicy && patch.configuration.textResponseFormatPolicy === "required" && editingProviderId && !presetMode && providerTextSelection(providers.find(item => item.id === editingProviderId)).kind === "model") delete configuration.textResponseFormatPolicy;
      else configuration.textResponseFormatPolicy = presetMode && hasSavedFormatPolicy
        ? existingConfig.textResponseFormatPolicy
        : patch.configuration.textResponseFormatPolicy;
      if (Object.prototype.hasOwnProperty.call(patch.configuration, "textExecutionOverrides")) {
        configuration.textExecutionOverrides = patch.configuration.textExecutionOverrides;
      }
      return configuration;
    }
    const hasExplicitResponseFormatPolicy = Object.prototype.hasOwnProperty.call(existingConfig, "textResponseFormatPolicy");
    if (elements.providerRole.value === "text" && (elements.providerResponseFormatPolicy.value !== "required" || hasExplicitResponseFormatPolicy || elements.providerType.value === "manifest" || (compatibleChat() && !editingProviderId))) {
      configuration.textResponseFormatPolicy = elements.providerResponseFormatPolicy.value;
    } else {
      delete configuration.textResponseFormatPolicy;
    }
    const providerType = elements.providerType.value;
    if (providerType !== "sogni" && providerType !== "sogni_sdk") return configuration;
    const common = {
      ...configuration,
      defaultWidth: Number(elements.providerSogniWidth.value),
      defaultHeight: Number(elements.providerSogniHeight.value),
      defaultAspectRatio: elements.providerSogniAspectRatio.value.trim(),
      defaultImageCount: Number(elements.providerSogniImageCount.value),
      defaultOutputFormat: elements.providerSogniOutputFormat.value,
      defaultQuality: elements.providerSogniQuality.value,
      pollIntervalMs: Math.round(Number(elements.providerSogniPollIntervalSeconds.value) * 1000),
      maximumPollIntervalMs: Math.round(Number(elements.providerSogniMaximumPollIntervalSeconds.value) * 1000),
      generationTimeoutMs: Math.round(Number(elements.providerSogniGenerationTimeoutSeconds.value) * 1000),
      maximumAttempts: Number(elements.providerSogniMaximumAttempts.value),
      modelDiscoveryEnabled: elements.providerSogniModelDiscoveryEnabled.checked
    };
    delete common.sensitiveContentFilter;
    delete common.workflowSafeContentFilterSupported;
    if (providerType === "sogni") return common;
    const sdkConfiguration = {
      ...common,
      network: elements.providerSogniNetwork.value,
      tokenType: elements.providerSogniTokenType.value,
      contentFilter: elements.providerSogniContentFilter.value,
      defaultSizePreset: elements.providerSogniSizePreset.value.trim() || "custom",
      ...(elements.providerSogniSteps.value ? { defaultSteps: Number(elements.providerSogniSteps.value) } : {}),
      ...(elements.providerSogniGuidance.value ? { defaultGuidance: Number(elements.providerSogniGuidance.value) } : {}),
      ...(elements.providerSogniSeed.value ? { defaultSeed: Number(elements.providerSogniSeed.value) } : {}),
      defaultSampler: elements.providerSogniSampler.value.trim(),
      defaultScheduler: elements.providerSogniScheduler.value.trim(),
      defaultPreviewCount: Number(elements.providerSogniPreviewCount.value)
    };
    for (const key of ["defaultSteps", "defaultGuidance", "defaultSeed"]) {
      if (!elements[{ defaultSteps: "providerSogniSteps", defaultGuidance: "providerSogniGuidance", defaultSeed: "providerSogniSeed" }[key]].value) delete sdkConfiguration[key];
    }
    return sdkConfiguration;
  }

  // Prices per model, for a provider type that lists none (`prices: "entered"` in its capability declaration).
  // The form shows US dollars per million tokens; the profile stores US dollars per token, as a model list does.
  function modelPricesApply() {
    return takesEnteredPrices(elements.providerType.value) && (elements.providerRole.value === "text" || elements.providerRole.value === "intent");
  }

  function syncModelPrices() {
    const shown = modelPricesApply();
    elements.providerModelPrices.classList.toggle("hidden", !shown);
    elements.providerModelPrices.setAttribute("aria-hidden", String(!shown));
    for (const control of elements.providerModelPrices.querySelectorAll("input, button")) control.disabled = !shown;
  }

  function cachePriceFields() {
    const writes = elements.providerType.value === "anthropic"
      ? [["cacheWrite5m", "5m cache write"], ["cacheWrite1h", "1h cache write"]]
      : [["cacheWrite", "Cache write"]];
    return [["cacheRead", "Cache read"], ...writes];
  }

  function addModelPriceRow(model = "", price = {}) {
    const row = document.createElement("div");
    row.className = "fieldset-content provider-model-price";
    const field = (label, key, value, required) => {
      const wrapper = document.createElement("label");
      const input = document.createElement("input");
      input.dataset.modelPrice = key;
      input.required = required;
      input.value = value;
      if (key === "model") {
        input.maxLength = 500;
        input.autocomplete = "off";
      } else {
        input.inputMode = "decimal";
        input.pattern = "\\d{1,12}(\\.\\d{1,12})?";
        input.title = "US dollars per million tokens";
        if (!required) input.placeholder = "No price";
      }
      wrapper.append(label, input);
      return wrapper;
    };
    const perMillion = value => typeof value === "string" ? pricePerMillionTokens(value) : "";
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "button secondary";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => { row.remove(); checkModelPriceRows(); }, { signal });
    row.append(
      field("Model", "model", model, true),
      field("Input per 1M tokens", "input", perMillion(price.input), true),
      field("Output per 1M tokens", "output", perMillion(price.output), true),
      ...cachePriceFields().map(([key, label]) => field(`${label} per 1M tokens`, key, perMillion(price[key]), false)),
      remove
    );
    elements.providerModelPriceRows.append(row);
    return row;
  }

  function renderModelPrices(configuration) {
    elements.providerModelPriceRows.replaceChildren();
    const prices = configuration?.modelPrices && typeof configuration.modelPrices === "object" ? configuration.modelPrices : {};
    for (const [model, price] of Object.entries(prices)) addModelPriceRow(model, price);
  }

  /** A model has one price. A second row for it is invalid, so the form cannot be saved with both. */
  function checkModelPriceRows() {
    const seen = new Set();
    for (const input of elements.providerModelPriceRows.querySelectorAll('[data-model-price="model"]')) {
      const model = input.value.trim();
      input.setCustomValidity(model && seen.has(model) ? "This model already has a price." : "");
      seen.add(model);
    }
  }

  function modelPricesFromForm() {
    if (!modelPricesApply()) return null;
    const prices = {};
    for (const row of elements.providerModelPriceRows.querySelectorAll(".provider-model-price")) {
      const value = key => row.querySelector(`[data-model-price="${key}"]`).value.trim();
      const model = value("model");
      const input = pricePerToken(value("input")), output = pricePerToken(value("output"));
      if (!model || !input || !output) continue;
      const price = { input, output };
      for (const [key] of cachePriceFields()) {
        const entered = value(key) ? pricePerToken(value(key)) : null;
        if (entered) price[key] = entered;
      }
      prices[model] = price;
    }
    return Object.keys(prices).length ? prices : null;
  }

  function beginProviderEdit(provider) {
    clearBaseUrlWarning();
    invalidateInventory(true);
    const returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    clearResponseFormatCapability();
    editingProviderId = provider.id;
    elements.providerName.value = provider.name;
    elements.providerType.value = provider.providerType;
    elements.providerRole.value = provider.providerRole;
    elements.providerBaseUrl.value = provider.baseUrl;
    elements.providerApiKey.value = "";
    elements.providerDefaultModel.value = provider.defaultModel || "";
    elements.providerContextTokens.value = String(provider.contextWindowTokens);
    elements.providerOutputTokens.value = String(provider.maxOutputTokens);
    elements.providerTemperature.value = String(provider.temperature);
    syncReasoningField(provider.configuration?.reasoningEffort ?? "");
    setChatSettings(provider.configuration?.chatCompletions);
    elements.providerChatOverrides.open = false;
    elements.providerResponseFormatPolicy.value = effectiveSchemaPolicy(provider.configuration ?? {});
    elements.providerRequestTimeoutMinutes.value = String(Number(provider.requestTimeoutMs || 300000) / 60000);
    elements.providerTrackingConcurrency.value = provider.configuration?.trackingConcurrency ? String(provider.configuration.trackingConcurrency) : "";
    elements.providerPromptCacheLifetime.value = provider.configuration?.promptCacheLifetime === "5m" ? "5m" : "1h";
    renderModelPrices(provider.configuration);
    applySogniConfiguration(provider.configuration, provider.providerType);
    elements.providerStreaming.checked = providerStreamingEnabled(provider.configuration ?? {});
    elements.providerEnabled.checked = provider.enabled;
    elements.providerIsDefault.checked = provider.isDefault;
    elements.providerType.disabled = true;
    elements.providerRole.disabled = true;
    elements.saveProvider.textContent = "Save changes";
    elements.cancelProviderEdit.classList.remove("hidden");
    discoveredProfileModels = [];
    const savedCapability = inventoryObservation(provider)?.responseFormatCapability ?? provider.responseFormatCapability;
    responseFormatCapabilityProfile = savedCapability?.model === provider.defaultModel ? savedCapability : null;
    elements.providerModelPickerList.replaceChildren();
    initializeProviderSelectionEditor(provider);
    elements.providerAdvancedSettings.open = false;
    syncProviderRoleSettings();
    formDestination = destination();
    openEditDialog(elements.providerDialog, returnFocusTo);
    elements.providerName.focus();
    providerMessage(`Editing ${provider.name}. Leave the API key blank to keep the stored credential.`);
    renderResponseFormatCapability(responseFormatCapabilityProfile);

  }
  async function saveProvider(event) {
    event.preventDefault();
    if (providerSaveBusy) return;
    syncDestination();
    if (!validProviderDestination()) return;
    const savedProfile = providers.find(item => item.id === editingProviderId);
    if (savedProfile?.hasApiKey && !sameSavedDestination(savedProfile) && !suppliedCredential()) {
      providerMessage("Enter a new API key for the changed endpoint, or restore the saved endpoint.", "error");
      elements.providerApiKey.focus();
      return;
    }
    providerSaveBusy = true;
    const providerControls = [...elements.providerForm.querySelectorAll("input, select, textarea, button")];
    const disabledBeforeSave = providerControls.map((control) => control.disabled);
    providerControls.forEach((control) => { control.disabled = true; });
    providerMessage("Saving provider profile…");
    let provider;
    const wasEditing = Boolean(editingProviderId);
    try {
      const existingConfig = editingProviderId ? (providers.find((item) => item.id === editingProviderId)?.configuration || {}) : {};
      const preservedSelection = providerSelectionEditor ? serializeSelectionEditorPatch(providerSelectionEditor) : null;
      const nativeSelection = nativeTextExecutionPlansSupportState === "supported" && elements.providerRole.value === "text" && elements.providerType.value === "openrouter" && providerSelectionEditor
        ? serializeSelectionEditorPatch(providerSelectionEditor)
        : null;
      provider = await ports.save(editingProviderId, {
          name: elements.providerName.value,
          ...(!editingProviderId ? { providerType: elements.providerType.value, providerRole: elements.providerRole.value } : {}),
          baseUrl: elements.providerBaseUrl.value,
          apiKey: suppliedCredential() || undefined,
          isDefault: elements.providerIsDefault.checked,
          defaultModel: nativeSelection?.defaultModel ?? preservedSelection?.defaultModel ?? elements.providerDefaultModel.value,
          ...(nativeSelection ? { textSelection: nativeSelection.textSelection } : {}),
          ...(!isIllustrationProviderForm() ? {
            contextWindowTokens: elements.providerContextTokens.value,
            maxOutputTokens: elements.providerOutputTokens.value,
            temperature: elements.providerTemperature.value
          } : {}),
          requestTimeoutMs: Math.round(Number(elements.providerRequestTimeoutMinutes.value) * 60000),
          enabled: elements.providerEnabled.checked,
          configuration: providerConfigurationFromForm(existingConfig)
      }, signal);
    } catch (error) {
      providerMessage(safeWorkflowFailure("Provider profile could not be saved.", error), "error");
      providerControls.forEach((control, index) => { control.disabled = disabledBeforeSave[index] ?? false; });
      providerSaveBusy = false;
      return;
    }

    providerInventoryRequestEpochs.set(provider.id, ++providerInventoryRequestSequence);
    providerInventoryObservations = providerInventoryObservations.filter((item) => item.profileId !== provider.id);
    resetProviderForm();
    try {
      await loadProviders();
    } catch (error) {
      providerMessage(`${provider.name} was ${wasEditing ? "updated" : "saved"}.`, "success");
      reportProviderListReadFailure("The provider list could not be refreshed. Retry provider profiles to confirm the saved profile.");
      if (elements.providerDialog) elements.providerDialog.close();
      providerControls.forEach((control, index) => { control.disabled = disabledBeforeSave[index] ?? false; });
      providerSaveBusy = false;
      return;
    }

    providerMessage(`${provider.name} ${wasEditing ? "updated" : "saved"}. Credentials, if supplied, were encrypted before database storage.`, "success");
    if (elements.providerDialog) elements.providerDialog.close();
    providerControls.forEach((control, index) => { control.disabled = disabledBeforeSave[index] ?? false; });
    providerSaveBusy = false;
  }
  async function refreshProviderModelsFromForm() {
    syncDestination();
    if (!validProviderDestination()) return;
    inventoryRequest?.abort();
    const request = new AbortController();
    inventoryRequest = request;
    const sequence = ++responseFormatCapabilitySequence;
    const identity = responseFormatCapabilityIdentity();
    elements.refreshProviderModels.disabled = true;
    elements.refreshProviderModelDialog.disabled = true;
    providerMessage("Discovering models from this provider profile…");
    elements.providerModelPickerStatus.textContent = "Discovering active and inactive models from the endpoint…";
    elements.providerModelPickerStatus.className = "status";
    try {
      const useStoredProfile = useSavedProviderPresetApi();
      const existingConfig = editingProviderId ? (providers.find((item) => item.id === editingProviderId)?.configuration || {}) : {};
      const result = useStoredProfile
        ? await ports.models(editingProviderId, request.signal)
        : await ports.discover({
            name: elements.providerName.value || "Unsaved provider",
            providerType: elements.providerType.value,
            providerRole: elements.providerRole.value,
            baseUrl: elements.providerBaseUrl.value,
            apiKey: suppliedCredential() || undefined,
            defaultModel: elements.providerDefaultModel.value,
            ...(!isIllustrationProviderForm() ? {
              contextWindowTokens: elements.providerContextTokens.value,
              maxOutputTokens: elements.providerOutputTokens.value,
              temperature: elements.providerTemperature.value
            } : {}),
            requestTimeoutMs: Math.round(Number(elements.providerRequestTimeoutMinutes.value) * 60000),
            enabled: elements.providerEnabled.checked,
            isDefault: elements.providerIsDefault.checked,
            configuration: providerConfigurationFromForm(existingConfig)
      }, request.signal);
      if (request.signal.aborted || sequence !== responseFormatCapabilitySequence || identity !== responseFormatCapabilityIdentity()) return;
      if (!Array.isArray(result.models)) throw new Error("Invalid inventory");
      discoveredProfileModels = modelsForRole(result.models, elements.providerRole.value);
      discoveredProfileModelsIdentity = identity;
      // Refresh evidence for the saved identity. Only an explicit choice changes the draft.
      const current = elements.providerDefaultModel.value.trim();
      const selected = discoveredProfileModels.find(model => profileModelValue(model) === current);
      if (useStoredProfile && storedProfileMatchesResponseFormatIdentity()) {
        const saved = providers.find(item => item.id === editingProviderId);
        providerInventoryRequestEpochs.delete(saved.id);
        observeInventory(saved, discoveredProfileModels);
        renderProviderReadiness();
        if (selected?.responseFormatCapability?.model === current) {
          responseFormatCapabilityProfile = selected.responseFormatCapability;
          renderResponseFormatCapability(responseFormatCapabilityProfile, identity);
        }
      }
      renderProviderModelPicker();
      elements.providerModelPickerStatus.textContent = inventoryMessage();
      elements.providerModelPickerStatus.className = "status success";
      providerMessage(inventoryMessage(), "success");
    } catch (error) {
      if (request.signal.aborted || sequence !== responseFormatCapabilitySequence || identity !== responseFormatCapabilityIdentity()) return;
      if (useSavedProviderPresetApi() && storedProfileMatchesResponseFormatIdentity()) {
        const saved = providers.find(item => item.id === editingProviderId);
        providerInventoryRequestEpochs.delete(saved.id);
        observeInventory(saved, null, error);
        renderProviderReadiness();
      }
      const message = "Model inventory is unavailable. " + (inventoryFailure(error) || "Check the endpoint and credentials, then refresh.")
        + (discoveredProfileModels.length ? " Showing cached results." : "");
      providerMessage(message, "error");
      elements.providerModelPickerStatus.textContent = message;
      elements.providerModelPickerStatus.className = "status error";
    } finally {
      if (inventoryRequest === request) {
        inventoryRequest = null;
        elements.refreshProviderModels.disabled = false;
        elements.refreshProviderModelDialog.disabled = false;
      }
    }
  }
  function profileModelValue(model) {
    return String(model?.loaded ? model.instanceId || model.id : model?.id || "");
  }
  function chooseProviderModel(value) {
    elements.providerDefaultModel.value = value;
    if (providerSelectionEditor && providerSelectionEditor.mode === "model") {
      const policy = elements.providerType.value === "manifest" && value === "auto" ? "legacy"
        : elements.providerType.value === "manifest" || compatibleChat() || value === providerSelectionEditor.modelDraft.modelId
        ? providerSelectionEditor.modelDraft.responseFormatPolicy
        : "required";
      setProviderSelectionState({ type: "modelDraftChanged", modelId: value, responseFormatPolicy: policy });
    }
    clearResponseFormatCapability();
    const model = discoveredProfileModels.find(item => profileModelValue(item) === value);
    if (useSavedProviderPresetApi() && discoveredProfileModelsIdentity === responseFormatCapabilityIdentity()
      && storedProfileMatchesResponseFormatIdentity() && model?.responseFormatCapability?.model === value) {
      renderResponseFormatCapability(model.responseFormatCapability);
    }
    restoreConfiguredLimits(false);
    applyProfileModelContext();
    applySogniSdkModelOptions(model);
    elements.providerModelDialog.close();
    providerMessage(`${value} selected as the profile default. Save the profile to keep this change.`);
  }
  function applySogniWorkerTypeOptions(model) {
    if (elements.providerType.value !== "sogni_sdk") return;
    const selectedType = elements.providerSogniNetwork.value || "fast";
    const workerTypes = model?.workerAvailability?.length ? model.workerAvailability : [
      {
        type: "fast",
        displayName: "Fast GPU workers",
        description: "High-end GPU workers that generate images faster at a higher cost."
      },
      {
        type: "relaxed",
        displayName: "Relaxed Mac workers",
        description: "Mac workers that generate images more slowly at a lower cost."
      }
    ];
    elements.providerSogniNetwork.replaceChildren();
    for (const workerType of workerTypes) {
      const count = Number(workerType.workerCount);
      const countLabel = Number.isFinite(count) ? ` · ${number(count)} available` : "";
      const option = new Option(`${workerType.displayName}${countLabel}`, workerType.type);
      option.title = workerType.description;
      elements.providerSogniNetwork.append(option);
    }
    elements.providerSogniNetwork.value = workerTypes.some((item) => item.type === selectedType) ? selectedType : workerTypes[0]?.type || "fast";
    const selected = workerTypes.find((item) => item.type === elements.providerSogniNetwork.value);
    const selectedCount = Number(selected?.workerCount);
    const availability = Number.isFinite(selectedCount)
      ? ` ${number(selectedCount)} worker${selectedCount === 1 ? "" : "s"} currently available for this model.`
      : "";
    elements.providerSogniWorkerTypeNote.textContent = `${selected?.description || ""}${availability}`.trim();
    elements.providerSogniWorkerTypeNote.title = selected?.description || "";
  }
  function applySogniWorkerAvailability() {
    if (elements.providerType.value !== "sogni_sdk") return;
    const selectedType = elements.providerSogniNetwork.value;
    for (const model of discoveredProfileModels) {
      const availability = model.workerAvailability?.find((item) => item.type === selectedType);
      if (!availability) continue;
      model.workerCount = Number(availability.workerCount || 0);
      model.loaded = model.workerCount > 0;
    }
    const selectedModel = discoveredProfileModels.find((item) => profileModelValue(item) === elements.providerDefaultModel.value || item.id === elements.providerDefaultModel.value);
    applySogniWorkerTypeOptions(selectedModel);
    renderProviderModelPicker();
  }
  function applySogniSdkModelOptions(model) {
    if (elements.providerType.value !== "sogni_sdk") return;
    applySogniWorkerTypeOptions(model);
    if (!model?.imageOptions) return;
    const options = model.imageOptions;
    const selectedPreset = elements.providerSogniSizePreset.value || "custom";
    elements.providerSogniSizePreset.replaceChildren(new Option("Custom dimensions", "custom"));
    for (const preset of options.sizePresets) elements.providerSogniSizePreset.append(new Option(`${preset.label} · ${preset.width}×${preset.height}`, preset.id));
    elements.providerSogniSizePreset.value = options.sizePresets.some((preset) => preset.id === selectedPreset) ? selectedPreset : "custom";
    const configuredPreset = options.sizePresets.find((preset) => preset.id === elements.providerSogniSizePreset.value);
    if (configuredPreset) {
      elements.providerSogniWidth.value = String(configuredPreset.width);
      elements.providerSogniHeight.value = String(configuredPreset.height);
      elements.providerSogniAspectRatio.value = configuredPreset.ratio || elements.providerSogniAspectRatio.value;
    }
    if (options.steps) {
      elements.providerSogniSteps.min = String(options.steps.min);
      elements.providerSogniSteps.max = String(options.steps.max);
      elements.providerSogniSteps.step = String(options.steps.step);
      if (!elements.providerSogniSteps.value) elements.providerSogniSteps.value = String(options.steps.default);
    }
    if (options.guidance) {
      elements.providerSogniGuidance.min = String(options.guidance.min);
      elements.providerSogniGuidance.max = String(options.guidance.max);
      elements.providerSogniGuidance.step = String(options.guidance.step);
      if (!elements.providerSogniGuidance.value) elements.providerSogniGuidance.value = String(options.guidance.default);
    }
    const selectedSampler = elements.providerSogniSampler.value;
    elements.providerSogniSampler.replaceChildren(new Option("Model default", ""));
    for (const sampler of options.samplers) elements.providerSogniSampler.append(new Option(sampler, sampler));
    elements.providerSogniSampler.value = options.samplers.includes(selectedSampler) ? selectedSampler : options.defaultSampler || "";
    const selectedScheduler = elements.providerSogniScheduler.value;
    elements.providerSogniScheduler.replaceChildren(new Option("Model default", ""));
    for (const scheduler of options.schedulers) elements.providerSogniScheduler.append(new Option(scheduler, scheduler));
    elements.providerSogniScheduler.value = options.schedulers.includes(selectedScheduler) ? selectedScheduler : options.defaultScheduler || "";
    elements.providerSogniPreviewCount.max = String(options.maximumPreviews ?? 10);
  }
  function inventoryMessage() {
    const count = discoveredProfileModels.length;
    const summary = count
      ? count + " model entr" + (count === 1 ? "y" : "ies") + " found."
      : `No compatible ${elements.providerRole.value} models were listed. You can enter a custom model ID.`;
    const selected = elements.providerDefaultModel.value.trim();
    const unlisted = selected && !discoveredProfileModels.some(model => profileModelValue(model) === selected);
    return summary + (unlisted ? " The selected ID is unlisted. Your selection is unchanged." : "");
  }

  function modelSupportGroup(model, value, current, now) {
    if (!current || !model.responseFormatCapability) return "Unverified";
    const streaming = elements.providerStreaming.checked;
    const operation = elements.providerModelOperation.value;
    const { operations } = assessProviderSchemas(model.responseFormatCapability, value, streaming, now, Date.parse);
    const rows = operations.filter(row => row.operation === operation && (operation === "story"
      ? row.streaming === streaming || (streaming && model.responseFormatCapability.requirements)
      : !row.streaming));
    if (rows.some(row => row.state === "unsupported")) return "Incompatible";
    const recovery = operation === "story" && streaming && model.responseFormatCapability.requirements;
    const verified = rows.length === (recovery ? 2 : 1)
      && rows.every(row => row.state === "verified" && row.schemaHash === rows[0].schemaHash);
    return verified ? "Verified" : "Unverified";
  }

  function renderProviderModelPicker() {
    const query = elements.providerModelFilter.value.trim().toLowerCase();
    const discoveredModels = discoveredProfileModels;
    const selectedValue = elements.providerDefaultModel.value.trim();
    const orderedModels = [...discoveredModels]
      .sort((left, right) => Number(right.loaded) - Number(left.loaded) || left.displayName.localeCompare(right.displayName))
      .filter((model) => !query || `${model.displayName} ${model.id} ${model.instanceId}`.toLowerCase().includes(query));
    elements.providerModelPickerList.replaceChildren();
    const text = elements.providerRole.value === "text";
    const current = useSavedProviderPresetApi() && discoveredProfileModelsIdentity === responseFormatCapabilityIdentity()
      && storedProfileMatchesResponseFormatIdentity();
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const groups = new Map();
    if (text) {
      for (const label of ["Verified", "Unverified", "Incompatible"]) {
        const group = document.createElement("section");
        group.setAttribute("role", "group");
        group.setAttribute("aria-label", label);
        const heading = document.createElement("h3");
        heading.textContent = label;
        group.append(heading);
        groups.set(label, group);
      }
    }
    for (const model of orderedModels) {
      const value = profileModelValue(model);
      const button = document.createElement("button");
      button.type = "button";
      button.className = `provider-model-choice${selectedValue === value ? " selected" : ""}`;
      const details = document.createElement("span");
      const name = document.createElement("strong");
      name.textContent = model.displayName;
      const meta = document.createElement("span");
      meta.className = "model-meta";
      const pricing = modelPricingLabel(model);
      const capability = model.pricing?.category === "image"
        ? "image generation"
        : model.contextLength ? `${number(model.contextLength)} context` : "context not advertised";
      meta.textContent = `${value} · ${capability}${pricing ? ` · ${pricing}` : ""}`;
      details.append(name, meta);
      const date = model.shutdownDate;
      if (typeof date === "string" && /^\d{4}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date))
        && new Date(date).toISOString().slice(0, 10) === date) {
        const advisory = document.createElement("span");
        advisory.className = "provider-model-retirement";
        advisory.textContent = (date <= today ? "Retired " : "Retiring ") + date;
        details.append(advisory);
      }
      const state = document.createElement("span");
      state.className = `provider-model-state${model.loaded ? " active" : ""}`;
      state.textContent = model.loaded ? "Active" : "Not active";
      button.append(details, state);
      button.addEventListener("click", () => chooseProviderModel(value));
      const automatic = text && elements.providerType.value === "manifest" && value === "auto";
      if (automatic) state.textContent = "Gateway";
      const parent = text && !automatic ? groups.get(modelSupportGroup(model, value, current, now)) : elements.providerModelPickerList;
      parent.append(button);
    }
    for (const group of groups.values()) {
      if (group.childElementCount > 1) elements.providerModelPickerList.append(group);
    }
    if (!orderedModels.length && discoveredModels.length) {
      const empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = "No models match this filter.";
      elements.providerModelPickerList.append(empty);
    }
  }
  async function openProviderModelPicker(forceRefresh = false) {
    syncDestination();
    if (!validProviderDestination()) return;

    const role = elements.providerRole.value;
    elements.providerModelDialogTitle.textContent = role === "image" ? "Choose image model" : role === "embedding" ? "Choose embedding model" : "Choose default model";
    elements.providerModelDialogDescription.textContent = role === "image"
      ? "Only image-capable models are shown when the provider advertises modality data. Active models appear first."
      : role === "embedding"
        ? "Models with unknown capabilities are included. Active models appear first."
        : "Groups show structured output support for the selected operation. Active models appear first in each group.";
    elements.providerModelOperationField.hidden = role !== "text";
    elements.providerModelFilter.value = "";
    elements.providerCustomModel.value = elements.providerDefaultModel.value;
    if (!discoveredProfileModels.length || !elements.providerModelPickerStatus.classList.contains("error")) {
      elements.providerModelPickerStatus.textContent = discoveredProfileModels.length
        ? inventoryMessage() + " Showing cached results."
        : "Refresh the endpoint to browse its model inventory.";
      elements.providerModelPickerStatus.className = "status";
    }
    openManagedModal(elements.providerModelDialog);
    renderProviderModelPicker();
    elements.providerModelFilter.focus();
    if (forceRefresh || !discoveredProfileModels.length) await refreshProviderModelsFromForm();
  }
  function applyCustomProviderModel() {
    const value = elements.providerCustomModel.value.trim();
    if (!value) return;
    chooseProviderModel(value);
  }
  function applyProfileModelContext() {
    const selectedValue = elements.providerDefaultModel.value.trim();
    const model = discoveredProfileModels.find((item) => profileModelValue(item) === selectedValue);
    const advertised = Number(model?.contextLength || 0);
    const minimum = Number(elements.providerContextTokens.min);
    const contextLength = Math.min(advertised, Number(elements.providerContextTokens.max));
    if (contextLength >= minimum) {
      if (editableContext === null) editableContext = elements.providerContextTokens.value;
      elements.providerContextTokens.value = String(contextLength);
      elements.providerContextTokens.readOnly = true;
      elements.providerContextSource.textContent = advertised > contextLength
        ? `Using the profile maximum of ${number(contextLength)} tokens. ${model.displayName} advertises ${number(advertised)}.`
        : `Locked to ${number(contextLength)} tokens advertised by ${model.displayName}.`;
      elements.providerContextSource.className = "field-note api-supplied";
      constrainProviderOutputReserve(contextLength);
    } else {
      elements.providerContextTokens.readOnly = false;
      elements.providerOutputTokens.setCustomValidity("");
      elements.providerContextSource.textContent = advertised > 0
        ? `The advertised ${number(advertised)} tokens are below the profile minimum of ${number(minimum)}. Check the limit or choose another model.`
        : model ? "The endpoint did not advertise a context length for this model; enter it manually."
        : "Choose a listed model to apply its advertised context length.";
      elements.providerContextSource.className = contextLength ? "field-note api-supplied" : "field-note manual-entry";
    }
    syncOutputDefault();
    syncTemperatureField();
  }
  function constrainProviderOutputReserve(contextLength) {
    const maximumOutputTokens = contextLength - 513;
    if (maximumOutputTokens < 128) {
      elements.providerOutputTokens.setCustomValidity("This model does not leave the required 512 tokens of input context.");
      return;
    }
    elements.providerOutputTokens.setCustomValidity("");
    const requestedOutputTokens = Number(elements.providerOutputTokens.value);
    if (!Number.isFinite(requestedOutputTokens) || requestedOutputTokens > maximumOutputTokens) {
      const configured = clampedOutput?.configured ?? elements.providerOutputTokens.value;
      clampedOutput = {configured, effective: String(maximumOutputTokens)};
      elements.providerOutputTokens.value = clampedOutput.effective;
    }
  }
  elements.providerChatSettings.addEventListener("change", (event) => {
    if (event.target === elements.providerChatPreset) setChatSettings({ preset: event.target.value });
    if (event.target === elements.providerChatSetup && event.target.value) applyChatSetup(event.target.value);
    syncTemperatureField();
    clearResponseFormatCapability();
  });
  elements.providerType.addEventListener("change", () => {
    // A new profile's draft model prices belong to the previous provider type.
    if (!editingProviderId) renderModelPrices({});
    if (!editingProviderId && compatibleChat()) applyChatSetup("unknown");
    else if (!editingProviderId && providerSelectionEditor?.mode === "model") {
      setProviderSelectionState({ type: "modelDraftChanged", modelId: "", responseFormatPolicy: elements.providerType.value === "manifest" ? "legacy" : "required" });
    }
    clearResponseFormatCapability();
    const defaults = {
      lmstudio: DEFAULT_LM_STUDIO_BASE_URL,
      openrouter: "https://openrouter.ai/api/v1",
      anthropic: "https://api.anthropic.com",
      openai: "https://api.openai.com/v1",
      manifest: "https://app.manifest.build/v1",
      sogni: "https://api.sogni.ai",
      sogni_sdk: "https://api.sogni.ai"
    };
    const suggested = defaults[elements.providerType.value];
    if (suggested) elements.providerBaseUrl.value = suggested;
    if (elements.providerType.value === "sogni" || elements.providerType.value === "sogni_sdk") {
      if (elements.providerName.value === "Local LM Studio") elements.providerName.value = elements.providerType.value === "sogni_sdk" ? "Sogni Supernet SDK" : "Sogni Creative Workflow";
      elements.providerRequestTimeoutMinutes.value = "0.5";
      applySogniConfiguration({}, elements.providerType.value);
    }
    syncProviderRoleSettings({ applySuggestedDefaults: !editingProviderId });
    syncDestination();
    syncNewProfileDefaults();
  });

  elements.providerSogniSizePreset.addEventListener("change", () => {
    const model = discoveredProfileModels.find((item) => profileModelValue(item) === elements.providerDefaultModel.value || item.id === elements.providerDefaultModel.value);
    const preset = model?.imageOptions?.sizePresets.find((item) => item.id === elements.providerSogniSizePreset.value);
    if (!preset) return;
    elements.providerSogniWidth.value = String(preset.width);
    elements.providerSogniHeight.value = String(preset.height);
    elements.providerSogniAspectRatio.value = preset.ratio || elements.providerSogniAspectRatio.value;
  });

  elements.providerSogniNetwork.addEventListener("change", applySogniWorkerAvailability);
  elements.providerModelPriceRows.addEventListener("input", checkModelPriceRows, { signal });
  elements.addProviderModelPrice.addEventListener("click", () => {
    const current = elements.providerDefaultModel.value.trim();
    const priced = [...elements.providerModelPriceRows.querySelectorAll('[data-model-price="model"]')].some(input => input.value.trim() === current);
    const row = addModelPriceRow(priced ? "" : current);
    checkModelPriceRows();
    row.querySelector(priced || !current ? '[data-model-price="model"]' : '[data-model-price="input"]').focus();
  }, { signal });

  elements.providerReasoningEffort.addEventListener("change", clearResponseFormatCapability);
  elements.providerOutputTokens.addEventListener("input", () => { outputEdited = true; clampedOutput = null; });
  elements.providerContextTokens.addEventListener("input", () => {
    contextEdited = true;
    editableContext = null;
    syncOutputDefault();
  });
  elements.providerRole.addEventListener("change", () => {
    if (!editingProviderId && compatibleChat()) applyChatSetup("unknown");
    syncProviderRoleSettings({ applySuggestedDefaults: !editingProviderId });
    syncDestination();
    syncNewProfileDefaults();
  });
  for (const event of ["input", "change"]) {
    elements.providerBaseUrl.addEventListener(event, syncDestination);
    elements.providerApiKey.addEventListener(event, () => invalidateInventory(false));
    elements.providerStreaming.addEventListener(event, clearResponseFormatCapability);
    elements.providerResponseFormatPolicy.addEventListener(event, clearResponseFormatCapability);
  }
  elements.providerResponseFormatPolicy.addEventListener("change", () => {
    syncChatSummary();
    if (providerSelectionEditor?.mode === "model") {
      setProviderSelectionState({ type: "modelDraftChanged", modelId: elements.providerDefaultModel.value.trim(), responseFormatPolicy: elements.providerResponseFormatPolicy.value });
    }
  });
  elements.providerSelectionModel.addEventListener("change", () => {
    if (!elements.providerSelectionModel.checked || !providerSelectionEditor) return;
    setProviderSelectionState({ type: "modeChanged", mode: "model" });
    clearResponseFormatCapability();
    renderResponseFormatCapability(responseFormatCapabilityProfile);
  });
  elements.providerSelectionPreset.addEventListener("change", () => {
    if (!elements.providerSelectionPreset.checked || !providerSelectionEditor) return;
    setProviderSelectionState({ type: "modeChanged", mode: "preset" });
    const selectedSlug = providerSelectionEditor.presetDraft.slug;
    if (!providerSelectionEditor.list.presets.length) {
      void loadProviderPresets().then(() => {
        if (selectedSlug && providerSelectionEditor?.mode === "preset" && providerSelectionEditor.presetDraft.slug === selectedSlug) {
          void loadProviderPresetDetail(selectedSlug);
        }
      });
    } else if (selectedSlug) {
      void loadProviderPresetDetail(selectedSlug);
    }
  });
  elements.refreshProviderPresets.addEventListener("click", async () => {
    await loadProviderPresets({ refresh: true });
    const slug = providerSelectionEditor?.presetDraft.slug;
    if (slug && providerSelectionEditor.mode === "preset") await loadProviderPresetDetail(slug);
  });
  elements.loadMoreProviderPresets.addEventListener("click", () => {
    if (providerSelectionEditor?.list.nextOffset !== null) void loadProviderPresets({ offset: providerSelectionEditor.list.nextOffset });
  });
  elements.providerPresetSelect.addEventListener("change", () => {
    if (!providerSelectionEditor) return;
    const slug = elements.providerPresetSelect.value;
    setProviderSelectionState({ type: "presetDraftChanged", slug });
    if (slug) void loadProviderPresetDetail(slug);
  });
  elements.providerTextOverrideMode.addEventListener("change", updateProviderOverrideIntent);
  for (const id of [...Object.values(providerOverrideFields), "providerOverrideContextTokens"]) {
    elements[id].addEventListener("input", () => {
      if (elements.providerTextOverrideMode.value === "explicit") updateProviderOverrideIntent();
    });
  }
  if (elements.newProviderButton) {
    elements.newProviderButton.addEventListener("click", () => {
      resetProviderForm();
      openEditDialog(elements.providerDialog);
    });
  }
  elements.providerForm.addEventListener("submit", saveProvider);
  for (const check of elements.providers.querySelectorAll("[data-readiness-check]")) check.addEventListener("click", () => { void refreshProviderReadinessInventory(check.dataset.readinessCheck); });
  elements.cancelProviderEdit.addEventListener("click", () => {
    if (elements.providerDialog) dismissEditDialog(elements.providerDialog);
  });
  elements.providerDialog.addEventListener("close", abortProviderPresetRequests);
  elements.refreshProviderModels.addEventListener("click", async (event) => { event.stopPropagation(); await openProviderModelPicker(true); });
  elements.providerDefaultModel.addEventListener("click", () => { void openProviderModelPicker(); });
  elements.providerDefaultModel.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); void openProviderModelPicker(); }
  });
  elements.closeProviderModelDialog.addEventListener("click", () => elements.providerModelDialog.close());
  elements.refreshProviderModelDialog.addEventListener("click", refreshProviderModelsFromForm);
  elements.providerModelFilter.addEventListener("input", renderProviderModelPicker);
  for (const [operation, label] of Object.entries(operationLabels)) {
    const option = document.createElement("option");
    option.value = operation;
    option.textContent = label;
    elements.providerModelOperation.append(option);
  }
  elements.providerModelOperation.addEventListener("change", renderProviderModelPicker);
  elements.applyCustomProviderModel.addEventListener("click", applyCustomProviderModel);
  elements.providerDefaultModel.addEventListener("change", () => chooseProviderModel(elements.providerDefaultModel.value.trim()));

  elements.providerDialog.addEventListener("click", event => {
    if (event.target !== elements.providerDialog || providerSaveBusy) return;
    const bounds = elements.providerDialog.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dismissEditDialog(elements.providerDialog);
  });
  elements.closeProviderProfile.addEventListener("click", () => dismissEditDialog(elements.providerDialog));
  elements.providerDialog.addEventListener("close", () => { elements.providerApiKey.value = ""; });
  void ports.metadata(signal).then(metadata => {
    if (signal.aborted) return;
    nativeTextExecutionPlansSupportState = nativePresetSupport(metadata).state;
    renderProviderSelectionEditor();
  }).catch(() => { if (!signal.aborted) { nativeTextExecutionPlansSupportState = "unknown"; renderProviderSelectionEditor(); } });
  void loadProviders().catch(() => reportProviderListReadFailure("Provider profiles could not be loaded."));
  return {dispose() {
    controller.abort();
    inventoryRequest?.abort();
    releaseCancel();
    if (elements.discardChangesDialog.open) elements.discardChangesDialog.close();
    abortProviderPresetRequests();
    providerInventoryRequestEpochs.clear();
    responseFormatCapabilitySequence++;
    providers = [];
    elements.providerApiKey.value = "";
    if (elements.providerModelDialog.open) elements.providerModelDialog.close();
    if (elements.providerDialog.open) elements.providerDialog.close();
    root.replaceChildren();
  }};
}
