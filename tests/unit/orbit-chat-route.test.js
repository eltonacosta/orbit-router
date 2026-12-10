// Route-level contract for the /orbit surface:
//
// 1. Gateway-only fields never reach the chat handler.
// 2. The rebuilt Request does not carry the original Content-Length (it would
//    describe the pre-strip body and break any forward that trusts it).
// 3. Client parameters survive the rebuild untouched.
// 4. The strict-validation flag is readable before stripping and never leaks.
//
// The legacy /v1 route is a different file and is not exercised here.
// handleChat is mocked: this file pins the wiring, not the upstream pipeline.
import { describe, it, expect, vi, beforeEach } from "vitest";

const handleChat = vi.fn();

vi.mock("@/sse/handlers/chat.js", () => ({
  handleChat: (...args) => handleChat(...args),
}));
vi.mock("open-sse/translator/index.js", () => ({ initTranslators: async () => {} }));

const { POST } = await import("@/app/api/orbit/v1/chat/completions/route.js");

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  handleChat.mockReset();
  handleChat.mockResolvedValue(
    jsonResponse({ choices: [{ message: { role: "assistant", content: "ok" } }] }),
  );
});

async function postedBody(payload, headers = { "content-type": "application/json" }) {
  const request = new Request("http://localhost/orbit/v1/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  await POST(request);
  const forwarded = handleChat.mock.calls[0]?.[0];
  expect(forwarded).toBeInstanceOf(Request);
  return forwarded;
}

describe("POST /orbit/v1/chat/completions — gateway-only fields", () => {
  it("removes provider and orbit before calling the handler", async () => {
    const forwarded = await postedBody({
      model: "oc/mimo-v2.6-flash-free",
      messages: [{ role: "user", content: "oi" }],
      response_format: { type: "json_object" },
      temperature: 0.2,
      provider: { require_parameters: true },
      orbit: { validate_json_schema: false },
    });
    const body = await forwarded.json();
    expect(body).not.toHaveProperty("provider");
    expect(body).not.toHaveProperty("orbit");
    // Client parameters survive.
    expect(body.model).toBe("oc/mimo-v2.6-flash-free");
    expect(body.messages).toEqual([{ role: "user", content: "oi" }]);
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.temperature).toBe(0.2);
  });

  it("drops the original content-length/transfer-encoding from the rebuilt request", async () => {
    const forwarded = await postedBody({
      model: "m",
      messages: [{ role: "user", content: "x" }],
      provider: { require_parameters: true },
    });
    expect(forwarded.headers.get("content-length")).toBeNull();
    expect(forwarded.headers.get("transfer-encoding")).toBeNull();
    // The body is still readable and complete.
    expect((await forwarded.json()).model).toBe("m");
  });

  it("passes the original request through when there is nothing to strip", async () => {
    const payload = { model: "m", messages: [{ role: "user", content: "x" }] };
    const original = new Request("http://localhost/orbit/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    await POST(original);
    expect(handleChat.mock.calls[0]?.[0]).toBe(original);
  });

  it("keeps a client-supplied provider_options-like unknown field intact", async () => {
    const forwarded = await postedBody({
      model: "m",
      messages: [{ role: "user", content: "x" }],
      provider_options: { only: ["x"] },
      seed: 7,
    });
    const body = await forwarded.json();
    expect(body.provider_options).toEqual({ only: ["x"] });
    expect(body.seed).toBe(7);
  });

  it("does not leak the validation flag to the upstream body", async () => {
    const forwarded = await postedBody({
      model: "m",
      messages: [{ role: "user", content: "x" }],
      orbit: { validate_json_schema: true },
    });
    expect(await forwarded.text()).not.toContain("validate_json_schema");
  });
});
