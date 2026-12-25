const PROHIBITED_IDENTITY_KEYS = new Set(["user_id", "userId", "owner_user_id", "ownerUserId"]);
const PROHIBITED_SECRET_TOKENS = new Set(["credential", "credentials", "token", "secret", "password"]);
const PROHIBITED_WHOLE_SECRET_KEYS = new Set(["apikey"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function semanticKeyTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .split(/[^a-zA-Z0-9]+/gu)
    .filter((token) => token.length > 0)
    .map((token) => token.toLowerCase());
}

function isProhibitedCharacterWorkspaceKey(key: string): boolean {
  if (PROHIBITED_IDENTITY_KEYS.has(key)) return true;
  const tokens = semanticKeyTokens(key);
  return tokens.some((token) => PROHIBITED_SECRET_TOKENS.has(token)) ||
    tokens.some((token, index) => token === "api" && tokens[index + 1] === "key") ||
    (tokens.length === 1 && PROHIBITED_WHOLE_SECRET_KEYS.has(tokens[0] ?? ""));
}

/**
 * Puts back what `sanitizeCharacterWorkspaceValue` left out of a draft on its way through the browser's storage. `source` is
 * the draft from the server. An entry of a list is found by its ID, or by having the same content apart from what was left out.
 */
export function withOmittedValues(kept: unknown, source: unknown): unknown {
  if (Array.isArray(kept)) {
    if (!Array.isArray(source)) return kept;
    const unused = [...source];
    return kept.map((entry) => {
      const id = isRecord(entry) ? entry.id : undefined;
      const text = JSON.stringify(entry);
      const index = unused.findIndex((other) => typeof id === "string"
        ? isRecord(other) && other.id === id
        : JSON.stringify(sanitizeCharacterWorkspaceValue(other)) === text);
      return index < 0 ? entry : withOmittedValues(entry, unused.splice(index, 1)[0]);
    });
  }
  if (!isRecord(kept) || !isRecord(source)) return kept;
  return Object.fromEntries([
    ...Object.entries(kept).map(([key, child]) => [key, withOmittedValues(child, source[key])]),
    ...Object.entries(source).filter(([key]) => isProhibitedCharacterWorkspaceKey(key) && !Object.hasOwn(kept, key))
  ]);
}

/** Recursively removes application identity and credential-shaped fields at browser boundaries. */
export function sanitizeCharacterWorkspaceValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeCharacterWorkspaceValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !isProhibitedCharacterWorkspaceKey(key))
      .map(([key, child]) => [key, sanitizeCharacterWorkspaceValue(child)])
  );
}
