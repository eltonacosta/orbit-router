import { handleChat } from "@/sse/handlers/chat.js";
import { initTranslators } from "open-sse/translator/index.js";
import { extractCompletionContent, parseJsonContent, validateJsonSchema } from "open-sse/utils/jsonSchema.js";
import { ORBIT_EXTENSION_KEY, wantsStrictSchemaValidation } from "@/shared/constants/orbitApi.js";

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
 * Rebuild the request without the orbit extension.
 *
 * The extension is a gateway instruction, not an upstream parameter. Several
 * providers reject unknown top-level fields outright (Groq 400, Mistral 422
 * `extra_forbidden`), and the OpenAI translator forwards unknown keys verbatim,
 * so leaving `orbit` in the body would make the option break exactly the
 * requests it is meant to validate.
 *
 * Rebuilding also avoids the double parse: handleChat receives the body we
 * already read instead of parsing the stream again.
 */
function withoutOrbitExtension(request, body) {
  if (!body || typeof body !== "object") return request;
  const clean = { ...body };
  delete clean[ORBIT_EXTENSION_KEY];
  return new Request(request.url, {
    method: request.method,
    headers: request.headers,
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
 * 2. Nothing else. The legacy /v1 route keeps its exact behavior; a client can
 *    alternate between both endpoints freely.
 */
export async function POST(request) {
  await ensureInitialized();

  const body = await request.clone().json().catch(() => null);
  const strict = wantsStrictSchemaValidation(body);
  const schema = body?.response_format?.json_schema?.schema;

  // Always strip the extension; only the validation step is opt-in.
  const response = await handleChat(withoutOrbitExtension(request, body));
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
