/**
 * Removes the German examples from the system prompt of
 * @mrclrchtr/supi-prompt-suggestions, which small models copy.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const MARKER = "You write the next message the user sends to their coding assistant";
const PATCHED = Symbol.for("suggestion-language");

const REPLACEMENTS = [
  ['"Ja, mach.", "Nein, committe direkt."', '"Yes, do it.", "No, commit directly."'],
  ['"Führ das selbst aus.", ', ""],
  ['"Tests laufen lassen."', '"Run the tests."'],
] as const;

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    const registry: ExtensionContext["modelRegistry"] & { [PATCHED]?: true } = ctx.modelRegistry;
    if (registry[PATCHED]) return;
    registry[PATCHED] = true;

    // The suggestion request bypasses before_provider_request, so wrap the registry call.
    const original = registry.streamSimple.bind(registry);
    registry.streamSimple = (model, context, options) => {
      const prompt = context.systemPrompt;
      if (!prompt?.startsWith(MARKER)) return original(model, context, options);
      const systemPrompt = REPLACEMENTS.reduce((text, [from, to]) => text.replace(from, to), prompt);
      return original(model, { ...context, systemPrompt }, options);
    };
  });
}
