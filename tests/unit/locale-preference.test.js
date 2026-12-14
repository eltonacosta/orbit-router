import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPreferredLocale, savePreferredLocale } from "../../src/i18n/preference.js";
import { getCurrentLocale, initRuntimeI18n, reloadTranslations, translate } from "../../src/i18n/runtime.js";

describe("dashboard locale preference", () => {
  let observeMutations;

  function fakeElement(attributes, skip = false) {
    return {
      getAttribute: (name) => attributes[name] ?? null,
      setAttribute: (name, value) => { attributes[name] = value; },
      closest: () => skip ? {} : null,
    };
  }

  beforeEach(() => {
    const values = new Map();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
      },
    });
    vi.stubGlobal("document", {
      cookie: "",
      body: {},
      documentElement: {},
      createTreeWalker: () => ({ nextNode: () => null }),
    });
    vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
    vi.stubGlobal("MutationObserver", class {
      constructor(callback) { observeMutations = callback; }
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => vi.unstubAllGlobals());

  it("loads the chosen translations when the browser comes back without a locale cookie", async () => {
    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "pt-BR" }));
    fetch.mockResolvedValueOnce(Response.json({ Settings: "Configurações" }));

    await savePreferredLocale("pt-BR");
    expect(fetch).toHaveBeenCalledWith("/api/locale", expect.objectContaining({
      method: "POST", body: JSON.stringify({ locale: "pt-BR" }),
    }));
    expect(document.cookie).toBe("");
    await initRuntimeI18n();
    expect(fetch).toHaveBeenLastCalledWith("/i18n/literals/pt-BR.json");
    expect(getCurrentLocale()).toBe("pt-BR");
    expect(translate("Settings")).toBe("Configurações");
    expect(translate("  Settings  ")).toBe("  Configurações  ");
    expect(document.documentElement.lang).toBe("pt-BR");
  });

  it("prefers the last saved language when an older cookie remains", async () => {
    document.cookie = "locale=en";
    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "pt-BR" }));
    await savePreferredLocale("pt-BR");
    expect(getPreferredLocale()).toBe("pt-BR");
  });

  it("keeps the existing cookie preference when no browser preference is saved", () => {
    document.cookie = "other=1; locale=es-MX";
    expect(getPreferredLocale()).toBe("es");
  });

  it("uses the cookie when localStorage is blocked", async () => {
    Object.defineProperty(window, "localStorage", { get: () => { throw new Error("Storage is blocked"); } });
    document.cookie = "locale=es";
    fetch.mockResolvedValueOnce(Response.json({ success: true, locale: "es" }));
    await expect(savePreferredLocale("es")).resolves.toBeUndefined();
    expect(getPreferredLocale()).toBe("es");
  });

  it("does not save a rejected language change", async () => {
    document.cookie = "locale=es";
    fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
    await expect(savePreferredLocale("pt-BR")).rejects.toThrow("Locale update failed (500)");
    expect(getPreferredLocale()).toBe("es");
  });

  it("localizes attributes, keeps branded copy and restores the latest source on locale changes", async () => {
    document.cookie = "locale=es";
    fetch.mockResolvedValueOnce(Response.json({ "Open menu": "Abrir menú", Close: "Cerrar" }));
    const button = fakeElement({ "aria-label": "Open menu", title: "9Router" });
    const skipped = fakeElement({ placeholder: "Open menu" }, true);
    document.body.querySelectorAll = () => [button, skipped];
    await initRuntimeI18n();

    expect(button.getAttribute("aria-label")).toBe("Abrir menú");
    expect(button.getAttribute("title")).toBe(translate("9Router"));
    expect(button.getAttribute("title")).not.toBe("9Router");
    expect(skipped.getAttribute("placeholder")).toBe("Open menu");

    button.setAttribute("aria-label", "Close");
    observeMutations([{ type: "attributes", target: button, attributeName: "aria-label" }]);
    expect(button.getAttribute("aria-label")).toBe("Cerrar");

    document.cookie = "locale=en";
    await reloadTranslations();
    expect(button.getAttribute("aria-label")).toBe("Close");
    expect(document.documentElement.lang).toBe("en");
  });

  it("defaults to English when the cookie is malformed", () => {
    document.cookie = "locale=%ZZ";
    expect(getPreferredLocale()).toBe("en");
  });
});
