import { handleChat } from "@/sse/handlers/chat.js";
import { initTranslators } from "open-sse/translator/index.js";
import { extractCompletionContent, parseJsonContent, validateJsonSchema } from "open-sse/utils/jsonSchema.js";
import { stripOrbitGatewayFields, wantsStrictSchemaValidation } from "@/shared/constants/orbitApi.js";

let initialized = false;

async function ensureInitialized() {
  if (!initialized) {
    await initTranslators();
    initialized = true;
  }
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

export async function OPTIONS() {
  return new Response(null, { headers: CORS_HEADERS });
}

/**
 * Some providers wrap `json_object` answers in a Markdown fence. Rewriting the
 * body keeps the OpenAI wire format intact for the client; only the text of the
 * first choice is replaced.
 */
function withContent(completion, content) {
  const choices = Array.isArray(completion?.choices) ? [...completion.choices] : [];
  if (!choices.length) return completion;
  choices[0] = {
    ...choices[0],
    message: { ...(choices[0].message || {}), content },
  };
  return { ...completion, choices };
}

function schemaErrorBody(message, details) {
  return {
    error: {
      message,
      type: "invalid_response_error",
      code: "json_schema_validation_failed",
      param: "response_format",
      details,
    },
  };
}

/**
 * Rebuild the request without the Orbit gateway-only fields.
 *
 * They are gateway instructions, not upstream parameters. Several providers
 * reject unknown top-level fields outright (Groq 400, Mistral 422
 * `extra_forbidden`, OpenCode's Responses lane 400 "provider: cannot be
 * represented by openai-responses"), and the OpenAI translator forwards unknown
 * keys verbatim, so leaving them in the body would make the compatibility
 * surface fail exactly the requests it exists to serve.
 *
 * Content-Length/Transfer-Encoding are dropped: they describe the ORIGINAL body
 * and would make a forwarded request fail ("request body length does not match
 * content-length header"). The handler parses the body we pass, so the headers
 * are recomputed by whoever sends it.
 */
function withoutGatewayFields(request, body) {
  const clean = stripOrbitGatewayFields(body);
  if (clean === body) return request;
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  headers.delete("transfer-encoding");
  return new Request(request.url, {
    method: request.method,
    headers,
    body: JSON.stringify(clean),
  });
}

/**
 * POST /orbit/v1/chat/completions
 *
 * Delegates the whole pipeline to the legacy handler — auth, combos, account
 * fallback, translation and streaming are unchanged. Two things are added:
 *
 * 1. The `orbit.validate_json_schema` extension. When enabled, a response that
 *    is not valid JSON, or does not satisfy the requested schema, becomes an
 *    explicit error instead of a success carrying malformed content.
 * 2. Stripping gateway-only fields (`orbit`, `provider`) before dispatch. This
 *    gateway owns routing, and the upstreams it fronts reject the OpenRouter
 *    routing hint; see `ORBIT_GATEWAY_ONLY_BODY_FIELDS`. The legacy /v1 route
 *    keeps its exact behavior; a client can alternate between both freely.
 */
export async function POST(request) {
  await ensureInitialized();

  const body = await request.clone().json().catch(() => null);
  const strict = wantsStrictSchemaValidation(body);
  const schema = body?.response_format?.json_schema?.schema;

  // Gateway-only instructions never reach the provider; strict validation is opt-in.
  const response = await handleChat(withoutGatewayFields(request, body));
  if (!strict || !schema) return response;

  // Only a completed JSON success is checkable. Streaming, errors and empty
  // bodies pass through untouched so the client sees the real upstream outcome.
  const contentType = response.headers.get("content-type") || "";
  if (!response.ok || !contentType.includes("application/json")) return response;

  const completion = await response.clone().json().catch(() => null);
  if (!completion) return response;

  // A tool call is a legitimate answer with no assistant text: it is not JSON to
  // validate, so it must pass through rather than become a schema failure.
  if (completion?.choices?.[0]?.message?.tool_calls?.length) return response;

  const content = extractCompletionContent(completion);
  if (content === null) return response;

  const parsed = parseJsonContent(content);
  const jsonError = parsed.ok
    ? null
    : `A resposta não é JSON válido: ${parsed.error}`;
  const validation = parsed.ok ? validateJsonSchema(parsed.value, schema) : null;

  if (!jsonError && validation?.valid) {
    // Normalize fenced output: the schema already guarantees the value, and a
    // client parsing message.content gets the same bytes it asked for.
    const looksFenced = /^```(?:json)?/i.test(content.trim());
    if (!looksFenced) return response;
    return Response.json(withContent(completion, JSON.stringify(parsed.value)), {
      status: response.status,
      headers: CORS_HEADERS,
    });
  }

  const details = jsonError
    ? [{ path: "", message: jsonError }]
    : validation.errors;

  return Response.json(
    schemaErrorBody(
      "A resposta do modelo não satisfaz o JSON Schema solicitado.",
      details,
    ),
    { status: 502, headers: CORS_HEADERS },
  );
}
