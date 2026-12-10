// The /orbit surface is the OpenRouter-compatible one: clients built against
// OpenRouter send routing hints that this gateway has no use for and upstreams
// reject. `provider.require_parameters` is sent by Me Prepara on every structured
// request; OpenCode's Responses lane answers 400 "provider: cannot be represented
// by openai-responses", so the field must be stripped before dispatch. These
// tests pin that stripping without turning the body into a whitelist.
import { describe, it, expect } from "vitest";
import {
  ORBIT_GATEWAY_ONLY_BODY_FIELDS,
  stripOrbitGatewayFields,
  wantsStrictSchemaValidation,
} from "@/shared/constants/orbitApi.js";

describe("stripOrbitGatewayFields", () => {
  it("removes provider and orbit while preserving client parameters", () => {
    const body = {
      model: "oc/mimo-v2.6-flash-free",
      messages: [{ role: "user", content: "oi" }],
      response_format: { type: "json_object" },
      temperature: 0.2,
      max_tokens: 64,
      provider: { require_parameters: true },
      orbit: { validate_json_schema: true },
    };
    const clean = stripOrbitGatewayFields(body);
    expect(clean).not.toHaveProperty("provider");
    expect(clean).not.toHaveProperty("orbit");
    // Everything the upstream understands survives untouched.
    expect(clean.model).toBe(body.model);
    expect(clean.messages).toEqual(body.messages);
    expect(clean.response_format).toEqual(body.response_format);
    expect(clean.temperature).toBe(0.2);
    expect(clean.max_tokens).toBe(64);
  });

  it("keeps unknown body fields: this is not a whitelist", () => {
    const clean = stripOrbitGatewayFields({
      model: "m",
      messages: [],
      // A field this module has no opinion about must still reach the provider.
      seed: 7,
      metadata: { trace: "abc" },
    });
    expect(clean.seed).toBe(7);
    expect(clean.metadata).toEqual({ trace: "abc" });
  });

  it("returns the original object when there is nothing to strip", () => {
    const body = { model: "m", messages: [] };
    expect(stripOrbitGatewayFields(body)).toBe(body);
  });

  it("keeps strict validation readable before stripping", () => {
    // The route reads the flag from the original body, then strips it.
    const body = { orbit: { validate_json_schema: true }, provider: {} };
    expect(wantsStrictSchemaValidation(body)).toBe(true);
    expect(stripOrbitGatewayFields(body)).toEqual({});
  });

  it("never throws on malformed bodies", () => {
    for (const body of [null, undefined, "text", 7, []]) {
      expect(stripOrbitGatewayFields(body)).toBe(body);
    }
  });

  it("documents exactly which fields are gateway-only", () => {
    expect(ORBIT_GATEWAY_ONLY_BODY_FIELDS).toEqual(["provider"]);
    expect(Object.isFrozen(ORBIT_GATEWAY_ONLY_BODY_FIELDS)).toBe(true);
  });
});
