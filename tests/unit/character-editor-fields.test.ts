import { describe, expect, it } from "vitest";
import { PROFILE_FIELDS, SUPPORTING_FIELDS, editorFieldsFor, subjectFromLegacyContext, type CharacterEditorContext } from "../../packages/client-core/src/index.js";

const paths = (fields: readonly { path: string }[]) => fields.map((field) => field.path);
const profile = PROFILE_FIELDS.map((field) => field.path);
const supporting = SUPPORTING_FIELDS.map((field) => field.path);
// Expected lists mirror the retired private descriptors()/fields() helpers.
const legacy: Record<CharacterEditorContext, string[]> = {
  "world-draft": profile,
  "campaign-main": profile,
  "campaign-preset": [...profile, ...supporting.filter((path) => path.startsWith("state.") || path === "appearance.description")],
  "campaign-supporting": [profile[0]!, profile[1]!, ...supporting],
};

describe("editorFieldsFor", () => {
  it.each(Object.keys(legacy) as CharacterEditorContext[])("matches legacy context %s exactly", (context) => {
    const { host, origin } = subjectFromLegacyContext(context);
    expect(paths(editorFieldsFor(host, origin))).toEqual(legacy[context]);
  });
  it("review creates Added Character fields", () => {
    expect(paths(editorFieldsFor("review", "added"))).toEqual(paths(editorFieldsFor("campaign", "discovered")));
  });
});
