import { describe, expect, it } from "vitest";
// @ts-expect-error Repository check scripts intentionally have no declaration files.
import { agentSkillCopyViolations } from "../../scripts/agent-skill-copies.mjs";

function check(contents: Record<string, string>, deleted: string[] = []): string[] {
  return agentSkillCopyViolations(
    [...Object.keys(contents), ...deleted],
    (file: string) => contents[file] ?? null
  );
}

describe("agent skill copies", () => {
  it("accepts equal copies and ignores files outside the skill folders", () => {
    expect(check({
      ".agents/skills/triage/SKILL.md": "same",
      ".claude/skills/triage/SKILL.md": "same",
      "docs/agents/skills.md": "other"
    })).toEqual([]);
  });

  it("reports a missing, an extra and a changed copy", () => {
    expect(check({
      ".agents/skills/a/SKILL.md": "a",
      ".claude/skills/b/SKILL.md": "b",
      ".agents/skills/c/SKILL.md": "new",
      ".claude/skills/c/SKILL.md": "old"
    })).toEqual([
      ".claude/skills/a/SKILL.md: missing; copy it from .agents/skills/",
      ".claude/skills/b/SKILL.md: not in .agents/skills/; add it there or remove it here",
      ".claude/skills/c/SKILL.md: differs from .agents/skills/c/SKILL.md"
    ]);
  });

  it("accepts a skill deleted from both folders before the deletion is staged", () => {
    expect(check({}, [".agents/skills/a/SKILL.md", ".claude/skills/a/SKILL.md"])).toEqual([]);
  });
});
