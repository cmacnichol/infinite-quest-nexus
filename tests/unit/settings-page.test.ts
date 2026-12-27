import { expect, it } from "vitest";
import { safeReturnTo } from "../../apps/web-next/src/navigation/return-to.js";
import { movedSettingsPath, parseSettingsRoute, settingsPath } from "../../apps/web-next/src/settings/sections.js";
import { fromDisplayUnit, toDisplayUnit } from "../../apps/web-next/src/settings/instance-editor.js";
const at = (address: string) => new URL(address, "https://example.test"), id = "11111111-1111-4111-8111-111111111111", story = `/app/story/${id}?turn=4`;
it("opens only the sections that Settings has, and Providers without one", () => {
  for (const section of ["providers", "prompts", "characters", "sharing", "performance", "diagnostics"] as const) expect(parseSettingsRoute(at(settingsPath(section)))).toEqual({ section });
  for (const address of ["/app/settings", "/app/settings/", "/app/settings?section=personal"]) expect(parseSettingsRoute(at(address))).toEqual({ section: "providers" });
  expect(parseSettingsRoute(at("/app/story"))).toBeNull();
});
it.each([
  [`section=campaign&campaignId=${id}`, `/app/campaigns/${id}/story`], [`section=campaign&campaignId=${id}#memory`, `/app/campaigns/${id}/story#memory`], [`section=campaign&campaignId=${id}#assignments`, `/app/campaigns/${id}/story`],
  [`section=campaign&campaignId=${id}#chronicle`, `/app/campaigns/${id}/chronicle`], [`section=campaign&campaignId=${id}#unknown`, `/app/campaigns/${id}/story`], [`section=campaign&campaignId=${id}#constructor`, `/app/campaigns/${id}/story`],
  [`section=campaign&campaignId=${id}&returnTo=${encodeURIComponent(story)}#characters`, `/app/campaigns/${id}/characters?${new URLSearchParams({ returnTo: story })}`],
  [`section=campaign&campaignId=${id}&returnTo=//elsewhere.example`, `/app/campaigns/${id}/story`],
  [`section=prompts&campaignId=${id}&prompt=story_system`, `/app/campaigns/${id}/prompts?prompt=story_system`],
  ["section=campaign", "/app/campaigns"], ["section=campaign&campaignId=../api", "/app/campaigns"], ["section=transfer", "/app/data-transfer"]
])("leads /app/settings?%s to its new place", (query, place) => {
  expect(movedSettingsPath(at(`/app/settings?${query}`))).toBe(place);
});
it("leaves every other address alone", () => {
  for (const address of ["/app/settings", "/app/settings?section=prompts", "/app/settings?section=providers", `/app/story/${id}?section=campaign`]) expect(movedSettingsPath(at(address))).toBeNull();
});
it("leads back to a story or to the older campaign list, and never to another address", () => {
  for (const address of [`/story/${id}`, `/old/story/${id}`, `/app/story/${id}`, story, "/old/#campaigns", "/nexus/#campaigns"]) expect(safeReturnTo(address)).toBe(address);
  for (const address of [null, "https://elsewhere.example/story", "//elsewhere.example", "/\\elsewhere.example", "/story/../api/v1", "/api/v1/session", "/story/%2f%2fevil", `${story}&next=//elsewhere.example`]) expect(safeReturnTo(address)).toBeNull();
});
it("converts readable units exactly with no rounding or unsafe integer acceptance", () => {
  expect(toDisplayUnit(1048577, 1048576)).toBe("1.00000095367431640625");
  expect(fromDisplayUnit("1.00000095367431640625", 1048576)).toBe(1048577);
  expect(fromDisplayUnit("0.001", 1000)).toBe(1);
  expect(() => fromDisplayUnit("0.0001", 1000)).toThrow();
  expect(() => fromDisplayUnit("9007199254740992", 1)).toThrow();
  expect(() => fromDisplayUnit("1e3", 1)).toThrow();
});
import { readableRangeValue } from "../../apps/web-next/src/settings/instance-editor.js";
import type { SettingsFieldDescriptor } from "../../packages/contracts/src/instance-settings.js";
it("describes exact byte ranges in readable binary units", () => {
  const field = { unit: "bytes" } as SettingsFieldDescriptor;
  expect(readableRangeValue(field, 1)).toBe("1 byte");
  expect(readableRangeValue(field, 65536)).toBe("64 KiB");
  expect(readableRangeValue(field, 21474836480)).toBe("20 GiB");
  expect(readableRangeValue(field, 1048577)).toBe("1,048,577 bytes");
});
import { displayUnit } from "../../apps/web-next/src/settings/instance-editor.js";
it.each([61, 301, 1800, 86401])("round-trips arbitrary valid retention value %s without a repeating decimal", (seconds) => {
  const field = { key: seconds < 300 ? "archivePreviewTtlSeconds" : "systemArchiveArtifactTtlSeconds", unit: "seconds" } as SettingsFieldDescriptor;
  const unit = displayUnit(field);
  expect(fromDisplayUnit(toDisplayUnit(seconds, unit.factor), unit.factor)).toBe(seconds);
  // The input unit must allow the next whole second even when the saved value divides 60.
  expect(fromDisplayUnit(String(seconds + 1), unit.factor)).toBe(seconds + 1);
});
