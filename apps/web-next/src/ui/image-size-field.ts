import { DEFAULT_IMAGE_SIZE, IMAGE_EDGE_MAXIMUM, IMAGE_EDGE_MINIMUM } from "@infinite-quest/contracts";
import { createField, createSelect, setSelectOptions, type ChoiceOption, type SelectControl } from "./controls.js";
import "./image-size-field.css";

const CUSTOM = "custom";
const spoken = (size: string) => size.replace("x", " × ");
const SIZES: readonly ChoiceOption[] = [
  { value: DEFAULT_IMAGE_SIZE, label: `Square, ${spoken(DEFAULT_IMAGE_SIZE)}` },
  { value: "1536x1024", label: `Landscape, ${spoken("1536x1024")}` },
  { value: "1024x1536", label: `Portrait, ${spoken("1024x1536")}` },
  { value: "auto", label: "Automatic, the provider chooses" }
];

export interface ImageSizeField {
  /** The list, and the width and height of another size. */
  readonly element: HTMLElement;
  readonly select: SelectControl;
  /** `auto`, or width and height such as `1024x1024`. */
  value: string;
  /** Offers the size that is set on the provider, by that name. */
  providerSize(size: string | undefined): void;
}

/** A picture size: one of the usual ones, the choice of the provider, or any width and height. */
export function createImageSizeField(document: Document, label: string, value: string, hint = ""): ImageSizeField {
  const element = document.createElement("div"), edges = document.createElement("div");
  element.className = "image-size-field";
  edges.className = "image-size-edges";
  const edge = (name: string) => createField(document, name, { type: "number", min: IMAGE_EDGE_MINIMUM, max: IMAGE_EDGE_MAXIMUM, required: true });
  const width = edge("Width in pixels"), height = edge("Height in pixels");
  const select = createSelect(document, label, SIZES, DEFAULT_IMAGE_SIZE, hint);
  let ofProvider: string | undefined;

  const options = (): ChoiceOption[] => {
    const usual = SIZES.map((option) => option.value === ofProvider ? { ...option, label: `${option.label} (set on the provider)` } : option);
    return [
      ...(ofProvider && !usual.some((option) => option.value === ofProvider) ? [{ value: ofProvider, label: `${spoken(ofProvider)} (set on the provider)` }] : []),
      ...usual,
      { value: CUSTOM, label: "Another size" }
    ];
  };
  const showEdges = () => {
    const custom = select.value === CUSTOM;
    edges.hidden = !custom;
    for (const field of [width, height]) field.disabled = !custom;
  };
  const show = (size: string) => {
    const listed = options().some((option) => option.value === size);
    const pixels = /^(\d+)x(\d+)$/.exec(size);
    if (pixels) { width.value = pixels[1]!; height.value = pixels[2]!; }
    setSelectOptions(select, options(), listed ? size : CUSTOM);
    showEdges();
  };
  const read = () => select.value === CUSTOM ? `${width.value.trim()}x${height.value.trim()}` : select.value ?? DEFAULT_IMAGE_SIZE;
  // Another size starts with the one that was chosen last.
  select.addEventListener("change", () => {
    const pixels = /^(\d+)x(\d+)$/.exec(select.value ?? "");
    if (pixels) { width.value = pixels[1]!; height.value = pixels[2]!; }
    showEdges();
  });
  edges.append(width, height);
  element.append(select, edges);
  show(DEFAULT_IMAGE_SIZE);
  if (value !== DEFAULT_IMAGE_SIZE) show(value);
  return {
    element, select,
    get value() { return read(); },
    set value(size) { show(size); },
    providerSize(size) {
      if (size === ofProvider) return;
      const current = read();
      ofProvider = size;
      show(current);
    }
  };
}
