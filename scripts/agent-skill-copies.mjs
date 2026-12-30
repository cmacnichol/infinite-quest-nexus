const MASTER = ".agents/skills/";
const COPY = ".claude/skills/";

/**
 * Claude Code reads skills only from `.claude/skills`, Codex only from `.agents/skills`. Links do not work in every
 * Windows checkout, so both folders hold real files, which must stay the same.
 *
 * @param {string[]} files Repository paths.
 * @param {(file: string) => string | null} readText Returns null for a file that is gone from the working tree.
 */
export function agentSkillCopyViolations(files, readText) {
  const names = new Set();
  for (const file of files) {
    const normalized = file.replaceAll("\\", "/");
    for (const folder of [MASTER, COPY]) {
      if (normalized.startsWith(folder)) names.add(normalized.slice(folder.length));
    }
  }

  const violations = [];
  for (const name of [...names].sort()) {
    const master = readText(MASTER + name);
    const copy = readText(COPY + name);
    if (master === copy) continue;
    if (copy === null) violations.push(`${COPY}${name}: missing; copy it from ${MASTER}`);
    else if (master === null) violations.push(`${COPY}${name}: not in ${MASTER}; add it there or remove it here`);
    else violations.push(`${COPY}${name}: differs from ${MASTER}${name}`);
  }
  return violations;
}
