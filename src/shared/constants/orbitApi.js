// Orbit-compatible API surface.
//
// A parallel, additive API that speaks the OpenAI/OpenRouter wire contract more
// literally than /v1 does (supported_parameters in the catalog, GET /key, strict
// JSON Schema validation). It exists so clients that read those fields can use
// this router without changing anything under /v1, which keeps upstream merges
// conflict-free: /v1 keeps its historical behavior.
//
// Public paths are what clients must use and what discovery advertises; the
// `/api/...` form is the internal route the rewrite targets. Keep both derived
// from one prefix so they cannot drift.

export const ORBIT_PUBLIC_PREFIX = "/orbit";
export const ORBIT_API_PREFIX = `/api${ORBIT_PUBLIC_PREFIX}`;

/** Paths a client calls (and what `GET /orbit/v1` advertises). */
export const ORBIT_PATHS = {
  root: `${ORBIT_PUBLIC_PREFIX}/v1`,
  chatCompletions: `${ORBIT_PUBLIC_PREFIX}/v1/chat/completions`,
  models: `${ORBIT_PUBLIC_PREFIX}/v1/models`,
  key: `${ORBIT_PUBLIC_PREFIX}/v1/key`,
};

/** Internal route paths the rewrite maps to. */
export const ORBIT_INTERNAL_PATHS = {
  root: `${ORBIT_API_PREFIX}/v1`,
  chatCompletions: `${ORBIT_API_PREFIX}/v1/chat/completions`,
  models: `${ORBIT_API_PREFIX}/v1/models`,
  key: `${ORBIT_API_PREFIX}/v1/key`,
};

/**
 * Top-level prefixes the dashboard guard must let through, in both the public
 * and internal form. The LLM API authenticates with its own API key inside the
 * handler, exactly like /v1.
 */
export const ORBIT_PUBLIC_PREFIXES = [ORBIT_PUBLIC_PREFIX, ORBIT_API_PREFIX];

/**
 * Catalog paths served without an API key (mirrors /v1/models). Both forms are
 * listed because the guard runs before the rewrite on published paths and after
 * it on internal ones.
 */
export const ORBIT_PUBLIC_CATALOG_PATHS = [
  `${ORBIT_PUBLIC_PREFIX}/v1/models`,
  `${ORBIT_API_PREFIX}/v1/models`,
];

/** API-root discovery paths served without an API key. */
export const ORBIT_PUBLIC_API_ROOTS = [
  `${ORBIT_PUBLIC_PREFIX}/v1`,
  `${ORBIT_API_PREFIX}/v1`,
];

/**
 * Opt-in strict JSON Schema validation for structured responses.
 *
 * The legacy /v1 path turns `json_schema` into a prompt for upstreams without
 * native support (see open-sse/executors/default.js). That keeps compatibility
 * but leaves the client to validate. The orbit path accepts the same flag used
 * by OpenAI-compatible gateways:
 *
 *   "orbit": { "validate_json_schema": true }
 *
 * Validation never changes what the upstream receives; it only turns a schema
 * violation into an explicit error instead of a silently malformed success.
 * The route strips the extension before dispatch — it is a gateway instruction,
 * and strict providers reject unknown top-level fields.
 */
export const ORBIT_EXTENSION_KEY = "orbit";
export const ORBIT_VALIDATE_SCHEMA_FIELD = "validate_json_schema";

export function wantsStrictSchemaValidation(body) {
  const extension = body?.[ORBIT_EXTENSION_KEY];
  return extension?.[ORBIT_VALIDATE_SCHEMA_FIELD] === true;
}

/**
 * Fields the Orbit surface strips before dispatch.
 *
 * The gateway owns routing (one provider per model), so it does not honor
 * OpenRouter's per-request routing/privacy hints: `order`/`only`/`sort` pin an
 * upstream provider and `data_collection`/`zdr` are privacy controls. Dragging
 * them through would either be silently ignored by the upstream or rejected —
 * OpenCode's Responses lane answers 400 "provider: cannot be represented by
 * openai-responses". This is a deliberate narrowing of the compatibility
 * surface; the legacy /v1 keeps forwarding the field.
 *
 * Frozen: this is a contract, not a tuning knob.
 */
export const ORBIT_GATEWAY_ONLY_BODY_FIELDS = Object.freeze(["provider"]);

/**
 * Rebuild the chat body without gateway-only instructions.
 *
 * Returns the original object when nothing needs removing so the route can skip
 * the extra serialization. Unknown fields are preserved on purpose: this must
 * not become a whitelist that silently drops client parameters.
 *
 * @param {unknown} body
 * @returns {unknown}
 */
export function stripOrbitGatewayFields(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  let clean = body;
  for (const field of ORBIT_GATEWAY_ONLY_BODY_FIELDS) {
    if (field in clean) {
      if (clean === body) clean = { ...body };
      delete clean[field];
    }
  }
  if (ORBIT_EXTENSION_KEY in clean) {
    if (clean === body) clean = { ...body };
    delete clean[ORBIT_EXTENSION_KEY];
  }
  return clean;
}
