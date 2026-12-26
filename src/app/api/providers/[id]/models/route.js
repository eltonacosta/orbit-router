import { NextResponse } from "next/server";
import { getProviderConnectionById, updateProviderConnection } from "@/models";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { supportsLiveCatalog } from "@/shared/utils/selectableModels";
import { withModelCapabilities, discoverConnectionModels } from "@/lib/modelCatalog/discovery";
import { getProviderCatalog } from "@/lib/modelCatalog/sync";
import { PROVIDERS } from "open-sse/config/providers.js";
import { discoverModalModels } from "open-sse/services/modalModels.js";
import { parseVultrModels, parseVultrFreeModels } from "open-sse/services/vultrModels.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

const parseOpenAIStyleModels = (data) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || [];
};

const createOpenAIModelsConfig = (url) => ({
  url,
  method: "GET",
  headers: { "Content-Type": "application/json" },
  authHeader: "Authorization",
  authPrefix: "Bearer ",
  parseResponse: parseOpenAIStyleModels
});

export const createRegistryModelsConfig = (providerId) => {
  const provider = PROVIDERS[providerId];
  if (!provider) return null;

  let url = provider.validateUrl;
  if (typeof url !== "string" || !/\/models\/?(?:\?|$)/i.test(url)) {
    if (typeof provider.baseUrl !== "string" || !provider.baseUrl) return null;
    try {
      const derivedUrl = new URL(provider.baseUrl);
      derivedUrl.search = "";
      derivedUrl.hash = "";

      const currentPath = derivedUrl.pathname.replace(/\/+$/, "");
      const standardModelsPath = currentPath.replace(
        /\/(?:chat\/completions|responses|messages|completions)$/i,
        "/models"
      );

      if (standardModelsPath !== currentPath) {
        derivedUrl.pathname = standardModelsPath;
      } else {
        const segments = currentPath.split("/").filter(Boolean);
        let versionIndex = -1;
        for (let index = segments.length - 1; index >= 0; index -= 1) {
          if (/^v\d+(?:beta\d*)?$/i.test(segments[index])) {
            versionIndex = index;
            break;
          }
        }
        derivedUrl.pathname = versionIndex >= 0
          ? `/${[...segments.slice(0, versionIndex + 1), "models"].join("/")}`
          : "/v1/models";
      }

      url = derivedUrl.toString();
    } catch {
      return null;
    }
  }

  const configuredAuth = provider.auth?.apiKey || provider.auth;
  const authHeader = configuredAuth?.header || "Authorization";
  const scheme = configuredAuth?.scheme?.toLowerCase();

  return {
    ...createOpenAIModelsConfig(url),
    headers: {
      "Content-Type": "application/json",
      ...(provider.headers || {}),
    },
    authHeader,
    authPrefix: scheme === "raw" ? "" : "Bearer ",
  };
};

const ORBIT_MODEL_ENDPOINTS = {
  "verboo-code": createOpenAIModelsConfig("https://code.verboo.ai/router/v1/models"),
  "digital-ocean": createOpenAIModelsConfig("https://inference.do-ai.run/v1/models"),
  runanywhere: createOpenAIModelsConfig("https://inference.runanywhere.ai/v1/models"),
  vultr: { ...createOpenAIModelsConfig("https://api.vultrinference.com/v1/models"), parseResponse: parseVultrModels },
  "vultr-free": { ...createOpenAIModelsConfig("https://api.vultrinference.com/v1/models"), parseResponse: parseVultrFreeModels },
};

async function listModalModels(connection) {
  const { models, errors } = await discoverModalModels(connection, {
    persist: (routes) => updateProviderConnection(connection.id, {
      providerSpecificData: {
        ...(connection.providerSpecificData || {}),
        ...routes,
      },
    }),
  });
  if (!models.length) {
    return {
      error: errors.length
        ? `Failed to fetch models: ${errors.join("; ")}`
        : "No models returned by the configured endpoints",
      status: 502,
    };
  }

  return {
    models,
    ...(errors.length ? { warning: `Some endpoints failed — ${errors.join("; ")}` } : {}),
  };
}

async function discoverOrbitModels(connection) {
  const { provider, accessToken, apiKey, providerSpecificData } = connection;
  if (provider === "modal") return listModalModels(connection);
  const config = Object.hasOwn(ORBIT_MODEL_ENDPOINTS, provider)
    ? ORBIT_MODEL_ENDPOINTS[provider]
    : createRegistryModelsConfig(provider);
  if (!config) return { error: `Provider ${provider} does not support models listing`, status: 400 };
  const token = providerSpecificData?.copilotToken || accessToken || apiKey;
  if (!token) return { error: "No valid token found", status: 401 };
  const proxy = await resolveConnectionProxyConfig(providerSpecificData || {});
  if (proxy?.source === "error") return { error: "Could not resolve connection proxy", status: 502 };
  const init = {
    method: config.method,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: { ...config.headers, [config.authHeader]: `${config.authPrefix}${token}` },
  };
  const response = proxy?.connectionProxyEnabled || proxy?.vercelRelayUrl || proxy?.strictProxy
    ? await proxyAwareFetch(config.url, init, proxy)
    : await fetch(config.url, init);
  if (!response.ok) return { error: `Failed to fetch models: ${response.status}`, status: response.status };
  return { models: config.parseResponse(await response.json()) };
}

/**
 * GET /api/providers/[id]/models - Get models list from provider
 */
async function listModels({ params }, forceRefresh) {
  try {
    const { id } = await params;
    const connection = await getProviderConnectionById(id);

    if (!connection) {
      return NextResponse.json({ error: "Connection not found" }, { status: 404 });
    }

    if (connection.isActive === false) {
      return NextResponse.json({ error: "No active catalog for this account" }, { status: 400 });
    }

    if (isOpenAICompatibleProvider(connection.provider)) {
      const baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for OpenAI compatible provider" }, { status: 400 });
      }
      const url = `${baseUrl.replace(/\/$/, "")}/models`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${connection.apiKey}`,
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, models)
      });
    }

    if (isAnthropicCompatibleProvider(connection.provider)) {
      let baseUrl = connection.providerSpecificData?.baseUrl;
      if (!baseUrl) {
        return NextResponse.json({ error: "No base URL configured for Anthropic compatible provider" }, { status: 400 });
      }

      baseUrl = baseUrl.replace(/\/$/, "");
      if (baseUrl.endsWith("/messages")) {
        baseUrl = baseUrl.slice(0, -9);
      }

      const url = `${baseUrl}/models`;
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": connection.apiKey,
          "anthropic-version": "2023-06-01",
          "Authorization": `Bearer ${connection.apiKey}`
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.log(`Error fetching models from ${connection.provider}:`, errorText);
        return NextResponse.json(
          { error: `Failed to fetch models: ${response.status}` },
          { status: response.status }
        );
      }

      const data = await response.json();
      const models = data.data || data.models || [];

      return NextResponse.json({
        provider: connection.provider,
        connectionId: connection.id,
        models: withModelCapabilities(connection.provider, models)
      });
    }

    const scheduled = supportsLiveCatalog(connection) && (forceRefresh || globalThis.__routerModelSync);
    let result = scheduled
      ? await getProviderCatalog(connection.provider, forceRefresh)
      : await discoverConnectionModels(connection);
    if (!scheduled && result.status === 400 && result.error === "Model listing unavailable for this connection") {
      // Orbit-specific and registry-derived endpoints are account-scoped;
      // they are not in upstream's scheduled catalog provider set.
      result = await discoverOrbitModels(connection);
    }
    if (result.error) return NextResponse.json({ error: result.error }, { status: result.status || 502 });
    const { provider } = connection;
    const prefix = ["nous", "qoder", "qoder-cn"].includes(provider);
    const models = withModelCapabilities(provider, result.models);
    return NextResponse.json({
      provider, connectionId: id,
      models: prefix ? models.map((model) => ({ ...model, id: `${provider}/${model.id}` })) : models,
      syncedAt: result.syncedAt,
      unsaved: result.unsaved,
      warning: result.warning,
    });
  } catch (error) {
    console.warn("Failed to fetch provider models", error.name);
    return NextResponse.json({ error: "Failed to fetch provider models" }, { status: 500 });
  }
}

export function GET(request, context) {
  return listModels(context, false);
}

export function POST(request, context) {
  return listModels(context, true);
}
