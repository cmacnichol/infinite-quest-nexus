/**
 * Names what a check refused in a model's answer: the rule and the field, such as `invalid_type proposals[].value`.
 * It never repeats a value or a key that the model made up, because those can be story text.
 */
export function answerIssues(error: { issues: readonly { code?: string | undefined; path: readonly PropertyKey[]; message: string }[] }, limit = 5): string[] {
  const named = error.issues.map(({ code, path, message }) => {
    const field = path.map(part => typeof part === "number" ? "[]" : `.${String(part)}`).join("").replace(/^\./u, "") || "answer";
    // The message of a custom rule is our own constant text.
    return code === "custom" ? `${message} (${field})` : `${code ?? "invalid"} ${field}`;
  });
  return [...new Set(named)].slice(0, limit);
}
