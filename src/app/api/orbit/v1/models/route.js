import { buildModelsList } from "@/app/api/v1/models/route.js";
import { getKeyAccessContext, filterModelsListForKey } from "@/sse/services/keyAccess.js";
import { resolveModelCapabilities } from "open-sse/providers/capabilities.js";
import { withOpenRouterFields } from "open-sse/providers/openRouterCompat.js";
import { ALIAS_TO_ID } from "@/shared/constants/providers";
import { getProviderNodes } from "@/lib/localDb";

export const dynamic = "force-dynamic";

const LLM_KIND = "llm";
const INTERNAL_MODELS_FETCH_HEADER = "x-9r-internal-models-fetch";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

export async function OPTIONS() {
  return new Response(null, { headers: CORS_HEADERS });
}

/**
 * Provider-node catalog entries are published under a user-defined prefix
 * (`fk/model`), not the registry id (`openai-compatible-chat-<uuid>`). The node
 * list is the only place that maps one to the other, and its type tells which
 * transport family the entry belongs to.
 */
async function buildNodeIndex() {
  try {
    const nodes = await getProviderNodes();
    return new Map(
      nodes
        .filter((node) => node?.prefix && node?.id)
        .map((node) => [node.prefix, { id: node.id, type: node.type }]),
    );
  } catch {
    return new Map();
  }
}

/**
 * Resolve the capability/transport scope for a catalog entry.
 * Combos aggregate several providers: no single transport governs the chain,
 * so they keep only the conservative `response_format` capability.
 */
function resolveScope(model, nodeIndex) {
  const alias = model?.owned_by || String(model?.id || "").split("/")[0];
  if (alias === "combo" || model?.owned_by === "combo") return { provider: null, isCombo: true };
  const node = nodeIndex.get(alias);
  if (node) return { provider: node.id, isCombo: false };
  const providerId = ALIAS_TO_ID[alias] || alias;
  return { provider: providerId, isCombo: false };
}

/**
 * GET /orbit/v1/models - OpenRouter-compatible model catalog.
 *
 * Same source as /v1/models (buildModelsList) plus the field OpenRouter clients
 * read to decide what a model can do: `supported_parameters`. Pricing is
 * intentionally omitted — this gateway forwards the caller's own provider
 * credential and does not bill per token. Nothing here changes /v1 behavior.
 */
export async function GET(request) {
  try {
    const skipDynamicFetch = request?.headers?.get(INTERNAL_MODELS_FETCH_HEADER) === "1";
    const [nodeIndex, keyAccess] = await Promise.all([
      buildNodeIndex(),
      getKeyAccessContext(request),
    ]);
    const models = await filterModelsListForKey(
      keyAccess,
      await buildModelsList([LLM_KIND], { skipDynamicFetch }),
    );

    const data = models.map((model) => {
      const { provider, isCombo } = resolveScope(model, nodeIndex);
      // The provider-scoped id, stripped of the catalog alias prefix.
      const modelId = String(model.id).split("/").slice(1).join("/");

      if (isCombo) {
        // Any seat can serve the request, so a parameter is only truthful when
        // every seat supports it. buildModelsList already aggregated the seats'
        // capabilities (every-seat semantics for tools). `response_format` is
        // withheld: one Gemini seat would silently drop it.
        return withOpenRouterFields(
          model,
          { provider: null, capabilities: model.capabilities || {}, allSeats: true },
        );
      }

      // buildModelsList already resolved capabilities for this pair and put them
      // on the entry. Recompute only when it published none (service-kind
      // entries) so the OpenRouter fields are never built from an empty object.
      const capabilities = model.capabilities || resolveModelCapabilities(provider, modelId).caps;

      return withOpenRouterFields({ ...model, capabilities }, { provider, capabilities });
    });

    return Response.json({ object: "list", data }, { headers: CORS_HEADERS });
  } catch (error) {
    console.log("Error building orbit models list:", error);
    return Response.json(
      { error: { message: error.message, type: "server_error" } },
      { status: 500, headers: CORS_HEADERS },
    );
  }
}
