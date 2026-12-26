"use client";

import { useSyncExternalStore } from "react";
import { DEFAULT_LOCALE } from "./config";
import { getPreferredLocale } from "./preference";
import { APP_CONFIG } from "@/shared/constants/config";

let translationMap = {};
let currentLocale = DEFAULT_LOCALE;
let reloadCallbacks = [];
let translationVersion = 0;
let loadVersion = 0;
let observedBody;
let observer;
const translationCache = new Map();
const translationLoads = new Map();

export const TRANSLATABLE_ATTRIBUTES = ["placeholder", "title", "aria-label", "alt"];
const ATTRIBUTE_SELECTOR = TRANSLATABLE_ATTRIBUTES.map((name) => `[${name}]`).join(",");
const attributeState = new WeakMap();

function applyBrandName(text) {
  return text.replaceAll("9Router", APP_CONFIG.name);
}

// Load translation map
async function loadTranslations(locale) {
  if (locale === "en") {
    return {};
  }
  if (translationCache.has(locale)) return translationCache.get(locale);

  let pending = translationLoads.get(locale);
  if (!pending) {
    pending = fetch(`/i18n/literals/${locale}.json`)
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .then((data) => {
        translationCache.set(locale, data);
        return data;
      })
      .finally(() => translationLoads.delete(locale));
    translationLoads.set(locale, pending);
  }

  try {
    return await pending;
  } catch (err) {
    console.error("Failed to load translations:", err);
    return {};
  }
}

// Translate text - exported for use in components
export function translate(text) {
  if (!text || typeof text !== "string") return text;
  const core = text.trim();
  if (!core) return text;
  const hit = Object.hasOwn(translationMap, core) ? translationMap[core] : null;
  if (!hit) return applyBrandName(text);
  const start = text.indexOf(core);
  return applyBrandName(text.slice(0, start) + hit + text.slice(start + core.length));
}

function processAttribute(element, name) {
  const current = element.getAttribute?.(name);
  const state = attributeState.get(element) || new Map();
  if (current == null || !current.trim()) {
    state.delete(name);
    return;
  }
  if (element.closest?.("[data-i18n-skip]")) return;

  const last = state.get(name);
  const source = last && current === last.translated ? last.source : current;
  const translated = translate(source);
  state.set(name, { source, translated });
  attributeState.set(element, state);
  if (translated !== current) element.setAttribute(name, translated);
}

// Get current locale - exported for use in components
export function getCurrentLocale() {
  return currentLocale;
}

// Register callback for locale changes
export function onLocaleChange(callback) {
  reloadCallbacks.push(callback);
  return () => {
    reloadCallbacks = reloadCallbacks.filter(cb => cb !== callback);
  };
}

const getTranslationVersion = () => translationVersion;
const getServerTranslationVersion = () => 0;

// Components with dynamic messages subscribe explicitly; the DOM observer
// still handles ordinary text and attributes without rerendering the app.
export function useTranslate() {
  useSyncExternalStore(onLocaleChange, getTranslationVersion, getServerTranslationVersion);
  return translate;
}

// Process text node
function processTextNode(node) {
  const current = node.nodeValue;
  if (!current || !current.trim()) return;

  // Skip if parent is script, style, code, or structural elements
  const parent = node.parentElement;
  if (!parent) return;

  // Skip if parent or any ancestor has data-i18n-skip attribute
  let element = parent;
  while (element) {
    if (element.hasAttribute && element.hasAttribute('data-i18n-skip')) {
      return;
    }
    element = element.parentElement;
  }

  if (parent.classList?.contains("material-symbols-outlined")) return;
  const tagName = parent.tagName?.toLowerCase();

  // Skip elements that don't allow text nodes
  const skipTags = [
    "script", "style", "code", "pre",
    "colgroup", "table", "thead", "tbody", "tfoot", "tr",
    "select", "datalist", "optgroup"
  ];

  if (skipTags.includes(tagName)) return;

  // React reuses text nodes and rewrites their value on re-render (a
  // characterData mutation, no childList event). When the current value is
  // neither our last translation nor the recorded original, it is fresh
  // source text — re-capture it as the new original before translating.
  const isOurTranslation = node._translated != null && current === node._translated;
  const isSameAsOriginal = current === node._originalText;
  if (!isOurTranslation && !isSameAsOriginal) {
    node._originalText = current;
  }
  if (node._originalText == null) node._originalText = current;

  // Translate from the recorded original so locale switches stay idempotent
  const translated = translate(node._originalText);
  node._translated = translated;

  // Only update if different to avoid unnecessary DOM mutations
  if (translated !== node.nodeValue) {
    node.nodeValue = translated;
  }
}

// Process all text nodes in element
function processElement(element) {
  if (!element) return;
  
  const walker = document.createTreeWalker(
    element,
    NodeFilter.SHOW_TEXT,
    null,
    false
  );
  
  let node;
  const nodesToProcess = [];
  
  // Collect all nodes first to avoid live collection issues
  while ((node = walker.nextNode())) {
    nodesToProcess.push(node);
  }
  
  // Process collected nodes
  nodesToProcess.forEach(processTextNode);
  const processAttributes = (target) => {
    TRANSLATABLE_ATTRIBUTES.forEach((name) => processAttribute(target, name));
  };
  processAttributes(element);
  element.querySelectorAll?.(ATTRIBUTE_SELECTOR).forEach(processAttributes);
}

// Initialize once per document; route updates and locale changes reuse the observer.
export async function initRuntimeI18n() {
  if (typeof window === "undefined") return;
  if (observedBody === document.body) return;
  observer?.disconnect?.();
  observedBody = document.body;
  observer = new MutationObserver((mutations) => {
    mutations.forEach((mutation) => {
      if (mutation.type === "characterData") {
        processTextNode(mutation.target);
      } else if (mutation.type === "attributes") {
        processAttribute(mutation.target, mutation.attributeName);
      } else {
        mutation.addedNodes.forEach((node) => {
          if (node.nodeType === Node.ELEMENT_NODE) processElement(node);
          else if (node.nodeType === Node.TEXT_NODE) processTextNode(node);
        });
      }
    });
  });
  observer.observe(observedBody, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: TRANSLATABLE_ATTRIBUTES,
  });
  await reloadTranslations();
}

export async function reloadTranslations() {
  if (typeof window === "undefined") return;
  const locale = getPreferredLocale();
  const request = ++loadVersion;
  const map = locale === currentLocale && translationVersion ? null : await loadTranslations(locale);
  if (request !== loadVersion) return;

  if (map) {
    currentLocale = locale;
    translationMap = map;
    translationVersion++;
  }
  document.documentElement.lang = currentLocale;
  processElement(document.body);
  if (map) reloadCallbacks.forEach((callback) => callback());
}
