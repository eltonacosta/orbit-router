import { ORBIT_PATHS } from "@/shared/constants/orbitApi.js";
import { JSON_SCHEMA_KEYWORDS } from "open-sse/utils/jsonSchema.js";

export const dynamic = "force-dynamic";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

export async function OPTIONS() {
  return new Response(null, { headers: CORS_HEADERS });
}

/**
 * GET /orbit/v1 - Capability discovery.
 *
 * Tells a client which endpoints exist on this gateway so it can decide at
 * runtime (instead of assuming) whether the OpenRouter-compatible surface is
 * available. Everything listed here is additive; /v1 remains the stable API.
 *
 * The advertised paths are the public `/orbit/...` ones — what the client can
 * call — not the internal `/api/orbit/...` rewrite target.
 */
export async function GET() {
  return Response.json(
    {
      object: "orbit.api",
      version: 1,
      compatibility: {
        openai_chat_completions: true,
        openrouter_models_metadata: true,
        openrouter_key_endpoint: true,
        strict_json_schema_validation: true,
      },
      endpoints: {
        chat_completions: ORBIT_PATHS.chatCompletions,
        models: ORBIT_PATHS.models,
        key: ORBIT_PATHS.key,
      },
      extensions: {
        // Opt-in per request: validation never alters the legacy contract, and
        // the extension is stripped before dispatch so it never reaches the
        // upstream provider.
        validate_json_schema: "body.orbit.validate_json_schema = true",
      },
      limits: {
        // The validator implements a JSON Schema subset; a schema using anything
        // outside it is rejected rather than silently accepted.
        json_schema_keywords: JSON_SCHEMA_KEYWORDS,
      },
    },
    { headers: CORS_HEADERS },
  );
}
