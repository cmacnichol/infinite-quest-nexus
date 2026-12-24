import { illustrationConfigResponseSchema, illustrationConfigSchema, imageSizeProblem, providerImageDefaults, type IllustrationConfigResponse } from "@infinite-quest/contracts";
import { campaignApi } from "../campaign-editor-api.js";
import { block, problemText } from "../ui/blocks.js";
import { confirmAction } from "../ui/confirm-dialog.js";
import { createButton, createCheckbox, createField, createSelect, focusWhenReady, type ButtonControl, type ChoiceOption } from "../ui/controls.js";
import { createImageSizeField } from "../ui/image-size-field.js";
import { loadPart } from "../ui/load-part.js";
import { createSettingsForm, moreFields } from "../ui/settings-form.js";
import { createModelField, providerChoices, type ProviderChoice } from "./provider-choices.js";
import { sectionHeading, type CampaignSettingsContext } from "./section.js";

export interface CampaignIllustrationPorts {
  providers(): Promise<readonly ProviderChoice[]>;
  models(providerId: string): Promise<Readonly<{ models: readonly Readonly<{ id: string; displayName: string }>[] }>>;
}

const choices = (...pairs: readonly (readonly [string, string])[]): ChoiceOption[] => pairs.map(([value, label]) => ({ value, label }));
const SOURCES = choices(["off", "Off"], ["library_only", "Only pictures from the library"], ["library_then_generate", "The library first, then a new picture"], ["generate_only", "Always a new picture"]);
const SCOPES = choices(["campaign", "This campaign"], ["world", "Campaigns of this world"], ["owner_library", "My whole library"]);
const CONFIDENCE = choices(["strict", "Strict"], ["balanced", "Balanced"], ["broad", "Broad"]);
const QUALITY = choices(["auto", "Automatic"], ["low", "Low"], ["medium", "Medium"], ["high", "High"]);
const FORMATS = choices(["png", "PNG"], ["jpeg", "JPEG"], ["webp", "WebP"]);
const PROMPTS = choices(["ai_refined", "Written by AI"], ["direct", "The text of the segment"]);
/** The provider types that get portraits. The others make their pictures as before. */
const PORTRAIT_PROVIDERS = ["openai_compatible", "openrouter"];
const PORTRAIT_PROBLEMS = {
  refused: "The last picture was made without portraits, because the image provider did not accept them. Nexus tries again after you change and save the picture settings.",
  unsupported: "The last picture was made without portraits, because the image model takes none. Another model may.",
  unavailable: "The last picture was made without portraits, because they could not be read or the provider did not say whether its model takes them."
} as const;
/** A saved value that is not in the list stays there. */
const including = (options: ChoiceOption[], value: string) => options.some((option) => option.value === value) ? options : [...options, { value, label: value }];

async function pictureForms(context: CampaignSettingsContext, ports: CampaignIllustrationPorts): Promise<Node> {
  const { document, campaign, signal } = context;
  const [raw, providers] = await Promise.all([campaignApi.get(campaign.id, "/illustration-config", signal), ports.providers()]);
  const config: IllustrationConfigResponse = illustrationConfigResponseSchema.parse(raw);
  const usable = providers.filter((provider) => provider.enabled !== false && provider.providerRole === "image");
  const fragment = document.createDocumentFragment();

  const campaignProvider = createSelect(document, "Image provider", providerChoices(providers, "image", campaign.imageProviderProfileId, "Use my default provider"), campaign.imageProviderProfileId ?? "",
    "Makes the pictures that you ask for in the story.");
  campaignProvider.dataset.setting = "image-provider";
  const assignment = createSettingsForm(document, {
    title: "Image provider",
    submit: "Save image provider",
    content: [campaignProvider],
    read: () => ({ provider: campaignProvider.value ?? "" }),
    live: context.live,
    onChange: context.unsaved,
    async save(values) {
      const change = { imageProviderProfileId: values.provider || null };
      await campaignApi.saveSettings(campaign.id, "behavior", change, signal);
      Object.assign(campaign, change);
      if (context.live()) providerChanged();
      return "Image provider saved.";
    }
  });

  const select = (label: string, options: ChoiceOption[], value: string, hint = "") => createSelect(document, label, including(options, value), value, hint);
  const number = (label: string, value: number, min: number, max: number, hint = "") => createField(document, label, { type: "number", value: String(value), min, max, required: true, ...(hint ? { hint } : {}) });
  const source = select("Automatic pictures", SOURCES, config.sourcePolicy, "Whether accepted turns get pictures without your asking.");
  source.dataset.setting = "picture-source";
  const provider = createSelect(document, "Provider for automatic pictures", providerChoices(providers, "image", config.providerProfileId, "None"), config.providerProfileId ?? "", "New pictures are made automatically only with a provider that is chosen here.");
  provider.dataset.setting = "segment-provider";
  /** What is used now: the provider for automatic pictures, then the one of the campaign, then the default. */
  const providerInUse = () => {
    const chosen = provider.value || campaign.imageProviderProfileId;
    if (chosen) return usable.find((item) => item.id === chosen);
    return usable.find((item) => item.isDefault) ?? (usable.length === 1 ? usable[0] : undefined);
  };
  const model = createModelField(document, { label: "Image model", value: config.model, kind: "image", provider: () => providerInUse()?.id ?? null, load: ports.models, live: context.live });
  const artStyle = createField(document, "Art style", { value: config.artStyle, maxLength: 500, hint: "Leads the prompt of every new picture. A few words are enough, such as ink and watercolor." });
  const negativePrompt = createField(document, "Keep out of pictures", { value: config.negativePrompt, maxLength: 500, hint: "Short terms with commas between them. OpenRouter passes them on only to GPT Image models." });
  const portraits = createCheckbox(document, "Send portraits with the picture request", config.referencePhotos,
    "Up to four people in a picture then look like their portraits. The portraits go to your image provider, which may charge more for such a picture. This works with GPT Image from OpenAI, with OpenRouter models that take pictures, and with your own server if its model can edit pictures.");
  portraits.dataset.setting = "reference-photos";
  portraits.className = "settings-form-wide";
  const portraitNote = document.createElement("p");
  portraitNote.setAttribute("role", "status");
  portraitNote.className = "settings-form-wide";
  let portraitProblem = config.referencePhotoProblem;
  const noteOnPortraits = () => {
    const type = providerInUse()?.providerType;
    const note = !portraits.checked ? "" : type && !PORTRAIT_PROVIDERS.includes(type) ? "The chosen image provider gets no portraits. Its pictures are made as before."
      : portraitProblem ? PORTRAIT_PROBLEMS[portraitProblem] : "";
    if (portraitNote.textContent !== note) portraitNote.textContent = note;
    portraitNote.hidden = !note;
  };
  portraits.addEventListener("change", noteOnPortraits);
  const size = createImageSizeField(document, "Size", config.size, "What a model can draw differs. Some servers use the nearest size they know.");
  const aspectRatio = createField(document, "Aspect ratio", { value: config.aspectRatio, required: true, hint: "Such as 1:1 or 16:9. OpenRouter and Sogni go by it." });
  aspectRatio.setAttribute("pattern", "\\d{1,3}:\\d{1,3}");
  const quality = select("Quality", QUALITY, config.quality), format = select("File format", FORMATS, config.outputFormat);
  const words = number("Words per segment", config.segmentWordCount, 100, 5000, "A turn is divided into segments. Each one gets its own pictures.");
  const count = number("Pictures per segment", config.imagesPerSegment, 1, 2);
  const prompt = select("Picture prompt", PROMPTS, config.segmentPromptMode, "Either way, the people in the segment are described as they look then. AI also picks one moment to show, with one text request for each segment.");
  const attempts = number("Attempts", config.maxAttempts, 1, 10, "How often a failed picture is tried again.");
  const scope = select("Look for pictures in", config.matchingScope === "shared" ? [...SCOPES, { value: "shared", label: "Shared pictures" }] : SCOPES, config.matchingScope), confidence = select("How well a picture has to fit", CONFIDENCE, config.confidenceProfile);
  const repetition = number("Turns before a picture is used again", config.repetitionWindow, 0, 100);

  const pictures = createSettingsForm(document, {
    title: "Automatic pictures",
    submit: "Save picture settings",
    content: [source, provider, model.element, artStyle, negativePrompt, portraits, portraitNote,
      moreFields(document, "Size, quality and prompt", size.element, aspectRatio, quality, format, words, count, prompt, attempts),
      moreFields(document, "Pictures from the library", scope, confidence, repetition)],
    read: () => ({
      sourcePolicy: source.value ?? "off", providerProfileId: provider.value ?? "", model: model.field.value.trim(), artStyle: artStyle.value, negativePrompt: negativePrompt.value,
      size: size.value, aspectRatio: aspectRatio.value, quality: quality.value ?? "", outputFormat: format.value ?? "", segmentWordCount: words.value, imagesPerSegment: count.value,
      segmentPromptMode: prompt.value ?? "", maxAttempts: attempts.value, matchingScope: scope.value ?? "", confidenceProfile: confidence.value ?? "", repetitionWindow: repetition.value,
      referencePhotos: portraits.checked
    }),
    live: context.live,
    onChange: context.unsaved,
    async save(values) {
      if (["generate_only", "library_then_generate"].includes(values.sourcePolicy)) {
        if (!values.providerProfileId) throw new Error("Choose a provider for automatic pictures first.");
        const problem = providerInUse()?.providerType === "openai_compatible" ? imageSizeProblem(values.model, values.size) : null;
        if (problem) throw new Error(problem);
      }
      // The refinement prompt has its own page. It is sent back as it was.
      const result = illustrationConfigSchema.safeParse({ ...values, providerProfileId: values.providerProfileId || null, refinementPrompt: config.refinementPrompt });
      if (!result.success) throw new Error(result.error.issues[0]!.message);
      await campaignApi.saveSettings(campaign.id, "illustrations", result.data, signal);
      isSaved = true;
      portraitProblem = null;
      noteOnPortraits();
      return "Picture settings saved.";
    }
  });
  let isSaved = config.updatedAt !== null, used = providerInUse()?.id;
  /** Until these settings are saved once, the pictures are as the provider has them. The size of the provider can always be chosen. */
  const useProviderSettings = () => {
    const current = providerInUse(), settings = providerImageDefaults(current?.configuration);
    size.providerSize(settings.size);
    noteOnPortraits();
    // A compatible server draws the size. It never gets an aspect ratio.
    aspectRatio.hidden = current?.providerType === "openai_compatible";
    if (isSaved) return;
    pictures.inherit("imagesPerSegment", () => { count.value = current?.configuration?.defaultImageCount === 2 ? "2" : "1"; });
    pictures.inherit("size", () => { size.value = settings.size ?? config.size; });
    pictures.inherit("aspectRatio", () => { aspectRatio.value = settings.aspectRatio ?? config.aspectRatio; });
    pictures.inherit("quality", () => { quality.value = settings.quality ?? config.quality; });
    pictures.inherit("outputFormat", () => { format.value = settings.outputFormat ?? config.outputFormat; });
  };
  function providerChanged(): void {
    if (used === providerInUse()?.id) return;
    used = providerInUse()?.id;
    model.providerChanged();
    useProviderSettings();
  }
  useProviderSettings();
  provider.addEventListener("change", providerChanged);
  const refinement = document.createElement("a");
  refinement.href = `${context.path("prompts")}${context.path("prompts").includes("?") ? "&" : "?"}prompt=illustration_refinement`;
  refinement.textContent = "Edit the prompt that writes picture prompts";
  const more = document.createElement("p");
  more.className = "campaign-more";
  more.append(refinement);
  fragment.append(assignment.element, pictures.element, more);
  return fragment;
}

/** Pictures for turns that were accepted earlier. */
function earlierTurns(context: CampaignSettingsContext): HTMLElement {
  const { document, campaign, message } = context;
  const queue = async (button: ButtonControl, mode: "missing" | "rebuild") => {
    if (button.disabled) return;
    button.disabled = true;
    try {
      const preview = await campaignApi.post<{ imageCount?: number; configUpdatedAt?: unknown; totalCampaignTurns?: number }>(campaign.id, "/illustration-backfill/preview", { mode });
      if (!context.live()) return;
      const images = Number(preview.imageCount ?? 0);
      if (!images) { message(mode === "missing" ? "No earlier turn is missing a picture." : "There are no earlier pictures to make again."); return; }
      if (!await confirmAction(document, {
        title: `Queue ${images.toLocaleString()} ${images === 1 ? "picture" : "pictures"}?`,
        message: mode === "missing" ? "Earlier turns without pictures get them, with the saved picture settings." : "The pictures of every earlier turn are made again, with the saved picture settings.",
        details: ["Your image provider may charge for each picture."], confirm: "Queue pictures"
      }, button)) return;
      await campaignApi.post(campaign.id, "/illustration-backfill", { mode, idempotencyKey: crypto.randomUUID(), expectedConfigUpdatedAt: preview.configUpdatedAt, expectedTurnCount: preview.totalCampaignTurns });
      message("The pictures are queued. They appear in the story as they are finished.");
    } catch (error) { if (context.live()) message(problemText(error), true); }
    finally { button.disabled = false; await focusWhenReady(button); }
  };
  const missing: ButtonControl = createButton(document, "Add missing pictures", { onClick: () => { void queue(missing, "missing"); } });
  const again: ButtonControl = createButton(document, "Make all pictures again", { onClick: () => { void queue(again, "rebuild"); } });
  return block(document, "Earlier turns", "Makes pictures for turns that are already part of the story. You see how many there are before anything is queued.", missing, again);
}

export function renderCampaignIllustrations(context: CampaignSettingsContext, ports: CampaignIllustrationPorts): DocumentFragment {
  const { document } = context, fragment = document.createDocumentFragment();
  fragment.append(
    sectionHeading(document, "Illustrations", "Pictures for the scenes of this campaign. They never hold up the story."),
    loadPart(document, { name: "the picture settings", live: context.live, load: () => pictureForms(context, ports) }),
    earlierTurns(context)
  );
  return fragment;
}
