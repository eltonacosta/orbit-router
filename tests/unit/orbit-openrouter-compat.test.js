// The orbit API exists so OpenRouter-shaped clients (Me Prepara among them) can
// read this router's catalog without /v1 changing. These tests pin the contract
// those clients depend on: the field names and the conservatism of the signals.

import { describe, it, expect } from "vitest";
import {
  buildSupportedParameters,
  catalogBaseId,
  supportsNativeJsonSchema,
  supportsResponseFormat,
  withOpenRouterFields,
} from "open-sse/providers/openRouterCompat.js";

const CAPS_DEFAULT = { tools: true, reasoning: false, contextWindow: 200000, maxOutput: 64000 };

describe("openRouterCompat.supported_parameters", () => {
  it("announces structured_outputs where the schema is actually delivered", () => {
    // openai forwards response_format to the upstream as-is.
    expect(supportsNativeJsonSchema("openai", CAPS_DEFAULT)).toBe(true);
    // claude embeds the schema in the prompt and flags the structured-outputs beta.
    expect(supportsNativeJsonSchema("claude", CAPS_DEFAULT)).toBe(true);
    // an openai-compatible node gets the json_object + prompt fallback, so the
    // model still receives the schema (this is the OpenCode free lane behavior).
    expect(supportsNativeJsonSchema("openai-compatible-chat-abc", CAPS_DEFAULT)).toBe(true);
  });

  it("withholds structured_outputs from gemini, whose translator drops the field", () => {
    expect(supportsNativeJsonSchema("gemini", CAPS_DEFAULT)).toBe(false);
    expect(supportsResponseFormat("gemini")).toBe(false);
  });

  it("withholds structured_outputs from a responses-API compatible node", () => {
    // Its translator rebuilds the body from a fixed field list and drops
    // response_format, and the json_object fallback runs after translation — so
    // the schema never reaches the model.
    expect(supportsNativeJsonSchema("openai-compatible-responses-abc", CAPS_DEFAULT)).toBe(false);
    expect(supportsResponseFormat("openai-compatible-responses-abc")).toBe(false);
    // The chat variant does carry it.
    expect(supportsResponseFormat("openai-compatible-chat-abc")).toBe(true);
  });

  it("advertises only every-seat parameters for a combo", () => {
    // A combo is served by any seat, so a parameter is truthful only when all of
    // them honor it. response_format is withheld here because one Gemini seat
    // would drop it; tools survives because buildModelsList uses every().
    const parameters = buildSupportedParameters({
      provider: null,
      capabilities: { tools: true, reasoning: true },
      allSeats: true,
    });
    expect(parameters).toEqual(["tools", "reasoning"]);
    expect(parameters).not.toContain("response_format");
    expect(parameters).not.toContain("structured_outputs");
  });

  it("suppresses structured_outputs when the transport is unknown", () => {
    expect(supportsNativeJsonSchema("provider-that-does-not-exist", CAPS_DEFAULT)).toBe(false);
  });

  it("publishes the OpenRouter keys a client reads to enable structured requests", () => {
    const parameters = buildSupportedParameters({ provider: "openai", capabilities: CAPS_DEFAULT });
    expect(parameters).toContain("structured_outputs");
    expect(parameters).toContain("response_format");
    expect(parameters).toContain("tools");
  });

  it("does not advertise temperature, which the router strips for whole families", () => {
    // Claude models and several GitHub models reject it upstream; the gateway
    // drops it silently, so claiming support would be misleading.
    const parameters = buildSupportedParameters({ provider: "claude", capabilities: CAPS_DEFAULT });
    expect(parameters).not.toContain("temperature");
  });

  it("keeps a stable order so responses diff cleanly", () => {
    const parameters = buildSupportedParameters({ provider: "openai", capabilities: { ...CAPS_DEFAULT, reasoning: true } });
    expect(parameters).toEqual(["structured_outputs", "response_format", "tools", "reasoning"]);
  });

  it("does not publish pricing: this gateway does not bill per token", () => {
    // The price of a call belongs to whoever funds it (the caller's own provider
    // credential). Publishing a derived number stated something the router
    // cannot know — the first implementation reported a paid rate for a free
    // gateway model. Absence is the truthful answer.
    const entry = withOpenRouterFields({ id: "openai/gpt-x" }, { provider: "openai", capabilities: CAPS_DEFAULT });
    expect(entry).not.toHaveProperty("pricing");
    expect(entry.supported_parameters).toContain("structured_outputs");
    // Existing keys survive untouched.
    expect(entry.id).toBe("openai/gpt-x");
  });

  it("normalizes the catalog id the same way the models.dev sync does", () => {
    // Kept for callers that need to match models.dev rows.
    expect(catalogBaseId("zai-org/GLM-4.6V:free")).toBe("glm-4.6v");
    expect(catalogBaseId("glm-4.6v")).toBe("glm-4.6v");
  });
});
