const SENSITIVE_WORLD_KEYS = new Set([
  "apikey",
  "customapikey",
  "lmstudioapikey",
  "imageapikey",
  "token",
  "accesstoken",
  "password",
  "authorization",
  "encryptedapikey",
  "credentialnonce",
  "credentialauthtag"
]);

/** Removes credential-shaped keys at any depth. It cannot see inside a string, so call it before serializing. */
export function withoutSensitiveKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutSensitiveKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !SENSITIVE_WORLD_KEYS.has(key.replaceAll(/[^a-z]/gi, "").toLowerCase()))
    .map(([key, entry]) => [key, withoutSensitiveKeys(entry)]));
}
