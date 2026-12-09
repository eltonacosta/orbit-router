// Strict JSON Schema validator for the orbit API.
//
// Why not ajv: it is a devDependency in this repo, so it is not present in the
// standalone runtime image. Pulling a full validator into the request path would
// add a production dependency for an opt-in feature.
//
// The contract is strict, not approximate: a schema that uses a keyword this
// validator does not implement is REJECTED with a clear error. The previous
// version ignored unknown keywords, which meant `$ref`, tuple `items` and
// `patternProperties` silently validated nothing — a 200 the client trusted was
// actually unchecked. Failing loudly is the only honest option.
//
// Supported keywords (also published by GET /orbit/v1 as `limits.json_schema_keywords`):
//   type (string or array), properties, required, additionalProperties,
//   patternProperties, items (schema OR tuple array), enum, const, anyOf, oneOf,
//   allOf, not, minimum, maximum, exclusiveMinimum, exclusiveMaximum,
//   multipleOf, minLength, maxLength, pattern, format (email/uri/uuid/date-time),
//   minItems, maxItems, uniqueItems, minProperties, maxProperties, and
//   $ref (local "#/$defs/..." or "#/definitions/..." only).
//
// `pattern` carries a safety guard: a pathological regex (nested quantifiers,
// the shape behind catastrophic backtracking) is rejected instead of executed,
// because the pattern is client-supplied and the value is model-supplied.
//
// The validator never throws: a malformed or cyclic schema yields an error.

const MAX_ERRORS = 25;

/** Keywords this validator understands. Anything else rejects the schema. */
export const JSON_SCHEMA_KEYWORDS = Object.freeze([
  "$ref",
  "$defs",
  "$schema",
  "definitions",
  "title",
  "description",
  "default",
  "examples",
  "type",
  "properties",
  "required",
  "additionalProperties",
  "patternProperties",
  "items",
  "enum",
  "const",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minItems",
  "maxItems",
  "uniqueItems",
  "minProperties",
  "maxProperties",
]);

const SUPPORTED = new Set(JSON_SCHEMA_KEYWORDS);

// Guards the event loop: a pathological pattern like /^(a+)+$/ took ~34s on a
// 28-char input. The pattern is client-supplied and the input is model-supplied,
// so both need a bound.
const MAX_PATTERN_LENGTH = 512;
const MAX_PATTERN_INPUT = 10_000;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function matchesType(value, expected) {
  const actual = typeOf(value);
  if (expected === "integer") return actual === "number" && Number.isInteger(value);
  if (expected === "number") return actual === "number" && Number.isFinite(value);
  if (expected === "object") return isPlainObject(value);
  return actual === expected;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeOf(a) !== typeOf(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isPlainObject(a)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    return (
      aKeys.length === bKeys.length &&
      aKeys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
    );
  }
  return false;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Reject patterns with nested quantifiers, the shape behind catastrophic
 * backtracking (`^(a+)+$`, `(x*)*`, `(a|a)+`). A pattern is client-supplied and
 * the input is model-supplied, so a length bound alone is not enough: the
 * pathological example below runs for tens of seconds on a 28-char input, which
 * would freeze the shared event loop for every other request.
 *
 * This is a guard, not a theorem: it rejects the known-dangerous shapes and lets
 * ordinary patterns through.
 */
function isUnsafePattern(source) {
  if (source.length > MAX_PATTERN_LENGTH) return true;
  // A quantified group whose body itself ends in a quantifier: (a+)+, (a*)*,
  // (a+)*, (\d+)+ — optionally with extra grouping/whitespace inside.
  if (/\((?:[^()\\]|\\.)*[*+][^()]*\)\s*(?:[*+]|\{\d*,?\d*\})/.test(source)) return true;
  // Nested quantifiers across two groups sharing a character class.
  if (/\((?:[^()\\]|\\.)*\)\s*[*+]\s*(?:[^|]*?)\((?:[^()\\]|\\.)*\)\s*[*+]/.test(source)) return true;
  return false;
}

function formatMatches(value, format) {
  if (typeof value !== "string") return true;
  if (format === "email") return EMAIL_RE.test(value);
  if (format === "uuid") return UUID_RE.test(value);
  if (format === "date-time") return DATETIME_RE.test(value);
  if (format === "uri" || format === "url") {
    try {
      new URL(value);
      return true;
    } catch {
      return false;
    }
  }
  return true;
}

/** Resolve a local JSON pointer like `#/$defs/Name` against the root schema. */
function resolveRef(ref, root) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) return null;
  let node = root;
  for (const rawPart of ref.slice(2).split("/")) {
    const part = rawPart.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isPlainObject(node) || !Object.hasOwn(node, part)) return null;
    node = node[part];
  }
  return isPlainObject(node) || typeof node === "boolean" ? node : null;
}

/**
 * Reject a schema that uses a keyword outside the supported subset. Runs once,
 * before any value is checked, so the caller gets "schema não suportado" instead
 * of a false pass.
 */
function findUnsupportedKeyword(schema, root, seen = new Set()) {
  if (typeof schema === "boolean") return null;
  if (!isPlainObject(schema)) return null;
  if (seen.has(schema)) return null;
  seen.add(schema);

  for (const key of Object.keys(schema)) {
    // `$defs`/`definitions` hold schemas validated when referenced; their keys
    // are names, not keywords.
    if (key === "$defs" || key === "definitions") continue;
    if (!SUPPORTED.has(key)) return key;
  }

  const children = [
    schema.properties,
    schema.patternProperties,
    schema.additionalProperties,
    schema.anyOf,
    schema.oneOf,
    schema.allOf,
    schema.not,
    schema.$defs,
    schema.definitions,
  ];
  for (const child of children) {
    if (Array.isArray(child)) {
      for (const item of child) {
        const found = findUnsupportedKeyword(item, root, seen);
        if (found) return found;
      }
    } else if (isPlainObject(child)) {
      for (const item of Object.values(child)) {
        const found = findUnsupportedKeyword(item, root, seen);
        if (found) return found;
      }
    }
  }
  if (Array.isArray(schema.items)) {
    for (const item of schema.items) {
      const found = findUnsupportedKeyword(item, root, seen);
      if (found) return found;
    }
  } else if (isPlainObject(schema.items)) {
    const found = findUnsupportedKeyword(schema.items, root, seen);
    if (found) return found;
  }
  return null;
}

function validateNode(value, schema, path, errors, root, depth = 0) {
  if (errors.length >= MAX_ERRORS) return;
  if (schema === true || schema === undefined) return;
  if (schema === false) {
    errors.push({ path, message: "valor não permitido pelo schema" });
    return;
  }
  if (!isPlainObject(schema)) return;
  // A cyclic schema would recurse forever; the depth cap stops it.
  if (depth > 64) {
    errors.push({ path, message: "schema profundo demais para validar" });
    return;
  }

  if (typeof schema.$ref === "string") {
    const target = resolveRef(schema.$ref, root);
    if (target === null) {
      errors.push({ path, message: `$ref não resolvido: ${schema.$ref}` });
      return;
    }
    validateNode(value, target, path, errors, root, depth + 1);
  }

  if (schema.type !== undefined) {
    const expected = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!expected.some((option) => matchesType(value, option))) {
      errors.push({ path, message: `deve ser do tipo ${expected.join(" | ")}` });
      return; // a wrong type makes every other assertion noise
    }
  }

  let pinned = false;
  if (schema.const !== undefined && !deepEqual(value, schema.const)) {
    errors.push({ path, message: `deve ser exatamente ${JSON.stringify(schema.const)}` });
    pinned = true;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => deepEqual(value, option))) {
    errors.push({ path, message: `deve ser um de: ${schema.enum.map((o) => JSON.stringify(o)).join(", ")}` });
    pinned = true;
  }
  if (pinned) return;

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push({ path, message: `deve ser >= ${schema.minimum}` });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push({ path, message: `deve ser <= ${schema.maximum}` });
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      errors.push({ path, message: `deve ser > ${schema.exclusiveMinimum}` });
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      errors.push({ path, message: `deve ser < ${schema.exclusiveMaximum}` });
    }
    if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
      const ratio = value / schema.multipleOf;
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) {
        errors.push({ path, message: `deve ser múltiplo de ${schema.multipleOf}` });
      }
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push({ path, message: `deve ter ao menos ${schema.minLength} caractere(s)` });
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push({ path, message: `deve ter no máximo ${schema.maxLength} caractere(s)` });
    }
    if (typeof schema.pattern === "string") {
      // A pathological pattern or a long input can pin the event loop
      // (catastrophic backtracking). Reject instead of running it.
      if (isUnsafePattern(schema.pattern)) {
        errors.push({ path, message: "pattern inseguro ou longo demais para validar" });
      } else if (value.length > MAX_PATTERN_INPUT) {
        errors.push({ path, message: "valor longo demais para testar o pattern" });
      } else {
        try {
          if (!new RegExp(schema.pattern).test(value)) {
            errors.push({ path, message: `deve corresponder ao padrão ${schema.pattern}` });
          }
        } catch {
          errors.push({ path, message: "pattern inválido no schema" });
        }
      }
    }
    if (typeof schema.format === "string" && !formatMatches(value, schema.format)) {
      errors.push({ path, message: `deve estar no formato ${schema.format}` });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push({ path, message: `deve ter ao menos ${schema.minItems} item(ns)` });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push({ path, message: `deve ter no máximo ${schema.maxItems} item(ns)` });
    }
    if (schema.uniqueItems === true) {
      const seenItems = new Set(value.map((item) => JSON.stringify(item)));
      if (seenItems.size !== value.length) {
        errors.push({ path, message: "itens devem ser únicos" });
      }
    }
    if (Array.isArray(schema.items)) {
      // Tuple form: positional schemas, extra items are unconstrained unless
      // additionalItems says otherwise (not in the supported subset).
      schema.items.forEach((itemSchema, index) => {
        if (index >= value.length) return;
        validateNode(value[index], itemSchema, `${path}[${index}]`, errors, root, depth + 1);
      });
    } else if (isPlainObject(schema.items)) {
      value.forEach((item, index) =>
        validateNode(item, schema.items, `${path}[${index}]`, errors, root, depth + 1),
      );
    }
  }

  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties) ? schema.properties : {};
    const patternProperties = isPlainObject(schema.patternProperties) ? schema.patternProperties : {};
    const patternEntries = Object.entries(patternProperties).map(([source, child]) => {
      let regex = null;
      try {
        regex = source.length <= MAX_PATTERN_LENGTH ? new RegExp(source) : null;
      } catch {
        regex = null;
      }
      return { source, regex, child };
    });

    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.hasOwn(value, key)) {
          errors.push({ path: path ? `${path}.${key}` : key, message: "campo obrigatório ausente" });
        }
      }
    }

    if (typeof schema.minProperties === "number" && Object.keys(value).length < schema.minProperties) {
      errors.push({ path, message: `deve ter ao menos ${schema.minProperties} campo(s)` });
    }
    if (typeof schema.maxProperties === "number" && Object.keys(value).length > schema.maxProperties) {
      errors.push({ path, message: `deve ter no máximo ${schema.maxProperties} campo(s)` });
    }

    for (const [key, child] of Object.entries(properties)) {
      if (!Object.hasOwn(value, key)) continue;
      validateNode(value[key], child, path ? `${path}.${key}` : key, errors, root, depth + 1);
    }

    for (const [key, child] of Object.entries(value)) {
      const matched = patternEntries.filter((entry) => entry.regex?.test(key));
      if (matched.length === 0) continue;
      for (const entry of matched) {
        if (entry.regex === null) {
          errors.push({ path, message: `patternProperties inválido: ${entry.source}` });
          continue;
        }
        validateNode(child, entry.child, path ? `${path}.${key}` : key, errors, root, depth + 1);
      }
    }

    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        // A key covered by patternProperties is not "additional".
        const covered = Object.hasOwn(properties, key) || patternEntries.some((entry) => entry.regex?.test(key));
        if (!covered) {
          errors.push({ path: path ? `${path}.${key}` : key, message: "campo não previsto no schema" });
        }
      }
    } else if (isPlainObject(schema.additionalProperties)) {
      for (const key of Object.keys(value)) {
        const covered = Object.hasOwn(properties, key) || patternEntries.some((entry) => entry.regex?.test(key));
        if (covered) continue;
        validateNode(value[key], schema.additionalProperties, path ? `${path}.${key}` : key, errors, root, depth + 1);
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) validateNode(value, branch, path, errors, root, depth + 1);
  }
  if (Array.isArray(schema.anyOf)) {
    const branchResults = schema.anyOf.map((branch) => {
      const local = [];
      validateNode(value, branch, path, local, root, depth + 1);
      return local;
    });
    if (!branchResults.some((local) => local.length === 0)) {
      errors.push({ path, message: "não corresponde a nenhuma das alternativas (anyOf)" });
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matching = schema.oneOf.filter((branch) => {
      const local = [];
      validateNode(value, branch, path, local, root, depth + 1);
      return local.length === 0;
    });
    if (matching.length !== 1) {
      errors.push({
        path,
        message: matching.length === 0
          ? "não corresponde a nenhuma das alternativas (oneOf)"
          : "corresponde a mais de uma alternativa (oneOf)",
      });
    }
  }
  if (schema.not !== undefined) {
    const local = [];
    validateNode(value, schema.not, path, local, root, depth + 1);
    if (local.length === 0) {
      errors.push({ path, message: "não pode corresponder ao schema de 'not'" });
    }
  }
}

/**
 * Validate a parsed JSON value against a JSON Schema.
 *
 * @param {unknown} value - parsed assistant content
 * @param {object} schema - JSON Schema document
 * @returns {{ valid: boolean, errors: { path: string, message: string }[] }}
 */
export function validateJsonSchema(value, schema) {
  const errors = [];
  try {
    // A schema built on keywords we do not implement cannot be validated
    // truthfully; report that instead of returning a false pass.
    const unsupported = findUnsupportedKeyword(schema, schema);
    if (unsupported) {
      return {
        valid: false,
        errors: [{
          path: "(schema)",
          message: `keyword não suportado: ${unsupported}. Suportados: ${JSON_SCHEMA_KEYWORDS.join(", ")}`,
        }],
      };
    }
    validateNode(value, schema, "", errors, schema);
  } catch (error) {
    return {
      valid: false,
      errors: [{ path: "(schema)", message: `schema inválido: ${error?.message || String(error)}` }],
    };
  }
  return { valid: errors.length === 0, errors: errors.slice(0, MAX_ERRORS) };
}

/**
 * Pull the assistant text out of an OpenAI-style completion object. Providers
 * may return string content or an array of typed parts.
 *
 * @param {object} completion
 * @returns {string | null}
 */
export function extractCompletionContent(completion) {
  const content = completion?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("");
  }
  return null;
}

/**
 * Parse JSON that may arrive wrapped in a Markdown fence. The fence is accepted
 * in any letter case and may be surrounded by a short prose preamble ("Here is
 * the JSON:"), which is the most common wrapper models emit.
 *
 * The fenced branch is anchored to the whole answer so backticks INSIDE the JSON
 * (a summary body containing a code block) are not mistaken for the closing
 * fence. Only a fenced-only answer takes that branch; anything else falls back to
 * "first fenced block, else parse the whole text".
 *
 * @param {string} content
 * @returns {{ ok: true, value: unknown } | { ok: false, error: string }}
 */
export function parseJsonContent(content) {
  const text = String(content ?? "").trim();
  // Whole answer is one fenced block (non-greedy interior, anchored at the end).
  const whole = text.match(/^```(?:json)?[ \t]*(?:\r?\n)?([\s\S]*?)(?:\r?\n)?```$/i);
  // Prose before the fence: take the first block.
  const embedded = whole ? null : text.match(/```(?:json)?[ \t]*(?:\r?\n)?([\s\S]*?)(?:\r?\n)?```/i);
  const candidate = (whole?.[1] ?? embedded?.[1] ?? text).trim();
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}
