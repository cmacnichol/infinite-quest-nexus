import { describe, expect, it } from "vitest";
import { advisoryProblems } from "../../scripts/check-package-advisories.mjs";

const advisory = (severity: string, id = "GHSA-aaaa-bbbb-cccc", name = "example") => ({
  severity, github_advisory_id: id, module_name: name, title: "Something is wrong", patched_versions: ">=2.0.0",
  findings: [{ version: "1.0.0", paths: [".>parent>example"] }]
});
const report = (...advisories: ReturnType<typeof advisory>[]) => ({
  advisories: Object.fromEntries(advisories.map((entry, index) => [String(index), entry])),
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } }
});
const accepted = { id: "GHSA-aaaa-bbbb-cccc", package: "example", reason: "No fix yet.", impact: "Not affected." };

describe("package advisory check", () => {
  it("names each high or critical advisory with its fix and its path", () => {
    const problems = advisoryProblems(report(advisory("high"), advisory("critical", "GHSA-dddd-eeee-ffff", "other")), []);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("high: example GHSA-aaaa-bbbb-cccc, fixed in >=2.0.0");
    expect(problems[0]).toContain(".>parent>example");
  });

  it("passes for moderate and low advisories", () => {
    expect(advisoryProblems(report(advisory("moderate"), advisory("low")), [])).toEqual([]);
  });

  it("accepts a reviewed advisory only for the reviewed package", () => {
    expect(advisoryProblems(report(advisory("high")), [accepted])).toEqual([]);
    expect(advisoryProblems(report(advisory("high"), advisory("high", accepted.id, "other")), [accepted])).toHaveLength(1);
  });

  it("asks for the reason and the impact, and for the removal of old entries", () => {
    expect(advisoryProblems(report(advisory("high")), [{ ...accepted, impact: " " }])[0]).toContain("needs id, package, reason and impact");
    expect(advisoryProblems(report(), [accepted])[0]).toContain("Remove it");
  });

  it("does not take an unusable report for a clean one", () => {
    expect(() => advisoryProblems({ error: "offline" }, [])).toThrow("no usable report");
  });
});
