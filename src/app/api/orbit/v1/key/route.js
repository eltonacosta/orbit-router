import { extractApiKey, isValidApiKey } from "@/sse/services/auth.js";
import { getSettings } from "@/lib/localDb";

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
 * Extract a key the same way the dashboard guard does, so a client that
 * validates `?key=…` or `x-goog-api-key` is not told the key is missing after
 * the guard already accepted it.
 */
function extractKey(request) {
  const fromShared = extractApiKey(request);
  if (fromShared) return fromShared;
  const googleKey = request.headers.get("x-goog-api-key");
  if (googleKey) return googleKey;
  try {
    return new URL(request.url).searchParams.get("key") || null;
  } catch {
    return null;
  }
}

/**
 * GET /orbit/v1/key - OpenRouter-compatible credential check.
 *
 * OpenRouter clients call this when a key is saved to decide whether it is
 * active. /v1 has no equivalent, so those clients marked this router's keys as
 * suspended even when chat worked. The response mirrors OpenRouter's envelope:
 * `{ data: { label, usage, limit, is_free_tier } }`.
 *
 * No secret is echoed back. Validation uses the same path as /v1: the API key
 * setting decides whether an anonymous call is allowed, and a presented key is
 * verified against the stored keys.
 */
export async function GET(request) {
  const apiKey = extractKey(request);
  const settings = await getSettings();

  if (!apiKey) {
    if (settings.requireApiKey) {
      return Response.json(
        { error: { message: "Missing API key", type: "authentication_error", code: 401 } },
        { status: 401, headers: CORS_HEADERS },
      );
    }
    return Response.json(
      { data: { label: "local", usage: 0, limit: null, is_free_tier: true } },
      { headers: CORS_HEADERS },
    );
  }

  const valid = await isValidApiKey(apiKey);
  if (!valid) {
    return Response.json(
      { error: { message: "Invalid API key", type: "authentication_error", code: 401 } },
      { status: 401, headers: CORS_HEADERS },
    );
  }

  return Response.json(
    {
      data: {
        // A stable label, not a slice of the key: the response may be retained by
        // proxies or logs, and no part of a credential belongs there.
        label: "orbit-api-key",
        usage: 0,
        limit: null,
        is_free_tier: true,
      },
    },
    { headers: CORS_HEADERS },
  );
}
