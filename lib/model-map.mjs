// Which CLI model id a requested model name runs (models.json is the single source of truth, ADR 0003).
//
// OCP lists one model per family. When a model is replaced, its id moves to `legacyAliases`, and
// OCP_LEGACY_MODELS decides what a request for such an id gets (#572):
//   redirect (default) - the newest model of that family, so old client configs keep working;
//   pass               - the id itself goes to the CLI, for a client that pins a version on purpose;
//   reject             - 400, as for an unknown model.
// The aliases (`opus`, `sonnet`, `haiku`) mean "the latest" in every mode.
//
// A leaf module: nothing here reads the environment or a file.

export const LEGACY_MODES = ["redirect", "pass", "reject"];

// An unrecognised value is an error, not the default: a typo must not quietly run another model.
export function parseLegacyModels(value) {
  const v = String(value ?? "").trim();
  if (!v) return "redirect";
  if (!LEGACY_MODES.includes(v)) throw new Error(`OCP_LEGACY_MODELS: unknown value "${v}" (allowed: ${LEGACY_MODES.join(", ")})`);
  return v;
}

// Requested name -> CLI model id. A name that is not a key is refused by the caller.
export function buildModelMap({ models, aliases, legacyAliases }, mode) {
  const legacy = Object.entries(legacyAliases);
  return Object.fromEntries([
    ...models.map((m) => [m.id, m.id]),
    ...Object.entries(aliases),
    ...(mode === "reject" ? [] : mode === "pass" ? legacy.map(([id]) => [id, id]) : legacy),
  ]);
}
