import { hasToken, isBlockedByNonCharacterRule, isGenericPersonPhrase, isGroupPhrase, isPronounForm, isSingleWord } from "./campaign-cast-name-matching.js";
import { normalizeEntityTerm } from "./entity-references.js";

/** Whether a suggested name can belong to a new character. `known` holds every name in the campaign and its world. */
export function isNewSceneName(name: string, known: readonly string[], rules: readonly string[]): boolean {
  const key = normalizeEntityTerm(name);
  if (!key || known.some(item => normalizeEntityTerm(item) === key) || isBlockedByNonCharacterRule(name, rules, known)) return false;
  // "Mara" beside a known "Mara Venn" would take that person's mentions, and the story could not mention "Captain" as one person.
  return !isSingleWord(name) ? !isGenericPersonPhrase(name) && !isGroupPhrase(name)
    : !hasToken(known, key) && !isPronounForm(name) && !isGroupPhrase(name) && !isGenericPersonPhrase(name) && !isGenericPersonPhrase(name.toLocaleLowerCase("en-US"));
}
