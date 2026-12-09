// OpenRouter-shaped metadata for this router's catalog.
//
// Clients built against OpenRouter (Me Prepara among them) decide whether a model
// can produce structured output by reading `supported_parameters` from /models.
// /v1/models publishes this router's own `capabilities` object instead, so those
// clients classify every model as unusable. This module derives the OpenRouter
// vocabulary from the same capability tables and transport declarations, without
// changing /v1.
//
// Signal discipline: `structured_outputs` means the upstream can be sent a JSON
// Schema (whether it enforces it natively or the gateway flattens it into an
// instruction prompt the model follows). It does NOT mean the upstream compiles
// the grammar in strict mode. Withholding it for every prompt-based transport
// would hide the OpenCode free lane, which announces and honors structured
// requests; claiming strict decoding everywhere would overstate the guarantee.
// The conservative choice is to announce the capability only where the gateway
// actually transports the schema, and to say so precisely here.

import { PROVIDERS } from "./index.js";

/** Transport formats that carry `response_format` to the upstream. */
const JSON_TRANSPORT_FORMATS = new Set(["openai", "claude"]);

const OPENAI_COMPATIBLE_PREFIX = "openai-compatible-";
const ANTHROPIC_COMPATIBLE_PREFIX = "anthropic-compatible-";
/** Models that take a structured reply and cannot be asked for a JSON one. */
const NON_JSON_FORMATS = new Set(["gemini"]);

/**
 * The transport format that governs a provider.
 *
 * Registry providers declare `format` in their transport block (default
 * "openai"). User-created compatible nodes have no registry entry and are split
 * by their API type:
 *
 * - `openai-compatible-chat-*` speaks /chat/completions and gets the json_object
 *   fallback, so the schema is delivered.
 * - `openai-compatible-responses-*` speaks /responses. Its translator rebuilds
 *   the body from a fixed field list and never copies `response_format`, and the
 *   fallback runs after translation — so the schema is silently discarded. It
 *   must be reported as a format that does not carry the field.
 */
function transportFormat(provider) {
  if (!provider) return null;
  if (provider.startsWith(OPENAI_COMPATIBLE_PREFIX)) {
    return provider.includes("openai-compatible-responses-") ? "openai-responses" : "openai";
  }
  if (provider.startsWith(ANTHROPIC_COMPATIBLE_PREFIX)) return "claude";
  return PROVIDERS[provider]?.format || null;
}

/**
 * Whether `response_format` reaches the upstream for this provider.
 *
 * @param {string} provider - resolved provider id
 * @returns {boolean}
 */
export function supportsResponseFormat(provider) {
  const format = transportFormat(provider);
  if (!format || NON_JSON_FORMATS.has(format)) return false;
  return JSON_TRANSPORT_FORMATS.has(format);
}

/**
 * Whether a JSON Schema can be delivered to the model for this provider.
 *
 * Every transport that accepts `response_format` also carries the schema: the
 * OpenAI family forwards it, the Claude translator embeds it in the prompt and
 * flags the beta, and compatible nodes get the prompt fallback. Gemini drops the
 * field entirely, so it is the one exclusion.
 *
 * @param {string} provider
 * @param {object} capabilities
 * @returns {boolean}
 */
export function supportsNativeJsonSchema(provider, capabilities) {
  if (!supportsResponseFormat(provider)) return false;
  // A provider that cannot follow instructions cannot honor a schema either.
  return capabilities?.tools !== false;
}

/**
 * Build the OpenRouter-style `supported_parameters` array for a model.
 *
 * Order is stable so responses diff cleanly in tests and caches.
 *
 * @param {object} options
 * @param {string} options.provider
 * @param {object} options.capabilities
 * @param {boolean} [options.allSeats] - combo semantics: a parameter is only
 *   advertised when every seat can honor it, because any seat may serve the
 *   request. Without this a Gemini-only combo claimed `response_format`, which
 *   its translator drops.
 * @returns {string[]}
 */
export function buildSupportedParameters({ provider, capabilities, allSeats = false }) {
  const parameters = [];

  if (allSeats) {
    if (capabilities?.tools) parameters.push("tools");
    if (capabilities?.reasoning) parameters.push("reasoning");
    return parameters;
  }

  if (supportsNativeJsonSchema(provider, capabilities)) parameters.push("structured_outputs");
  if (supportsResponseFormat(provider)) parameters.push("response_format");
  if (capabilities?.tools) parameters.push("tools");
  if (capabilities?.reasoning) parameters.push("reasoning");

  // `temperature` is deliberately not advertised. The router strips it for whole
  // families (every Claude model, several GitHub models) because the upstream
  // rejects it; announcing it would invite clients to send a parameter the
  // gateway must silently drop. Absence means "not guaranteed", which is true.
  return parameters;
}

/**
 * Normalize a model id the way the synced catalog keys it: vendor prefix and the
 * OpenRouter-style `:free` suffix removed, lowercased. Kept for callers that need
 * to match models.dev rows; the catalog pricing block no longer uses it.
 *
 * @param {string} model
 * @returns {string}
 */
export function catalogBaseId(model) {
  if (!model) return "";
  const withoutVendor = model.includes("/") ? model.split("/").pop() : model;
  return withoutVendor.toLowerCase().split(":")[0];
}

/**
 * OpenRouter's `pricing` block is deliberately **omitted**.
 *
 * This gateway does not bill per token: it forwards the caller's own provider
 * credentials, so the price of a call belongs to whoever funds it, not to the
 * router. Publishing a number here would be a statement this service cannot
 * make — the previous implementation derived it from a cost table and could
 * report a paid rate for a free gateway model. Absence is the truthful answer,
 * and clients that only read `pricing` fall back to their own accounting.
 *
 * If per-model pricing is ever wanted, read it from models.dev at that point
 * (src/lib/db/repos/pricingRepo.js is the existing chain) rather than reviving
 * a static derivation here.
 */

/**
 * Merge OpenRouter-compatible fields into a model entry produced by
 * buildModelsList. Existing capabilities and limits are preserved; the
 * capability vocabulary is added. Pricing is intentionally not emitted.
 *
 * @param {object} model - entry from buildModelsList
 * @param {object} options
 * @param {string} options.provider - resolved provider id
 * @param {object} options.capabilities
 * @param {boolean} [options.allSeats] - combo: only advertise parameters every
 *   seat supports
 * @returns {object}
 */
export function withOpenRouterFields(model, { provider, capabilities, allSeats = false }) {
  return {
    ...model,
    supported_parameters: buildSupportedParameters({ provider, capabilities, allSeats }),
  };
}
