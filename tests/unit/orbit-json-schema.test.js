// Strict validation is opt-in on the orbit path. It must reject malformed or
// schema-violating answers without ever throwing on a broken client schema, and
// it must not silently accept a schema built on keywords it cannot enforce.

import { describe, it, expect } from "vitest";
import {
  extractCompletionContent,
  parseJsonContent,
  validateJsonSchema,
} from "open-sse/utils/jsonSchema.js";

const SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    title: { type: "string", minLength: 1 },
    tags: { type: "array", items: { type: "string" }, minItems: 1 },
  },
  required: ["schemaVersion", "title", "tags"],
  additionalProperties: false,
};

describe("validateJsonSchema", () => {
  it("accepts a payload that satisfies the schema", () => {
    expect(validateJsonSchema({ schemaVersion: 1, title: "Citologia", tags: ["bio"] }, SUMMARY_SCHEMA))
      .toEqual({ valid: true, errors: [] });
  });

  it("reports the path of a missing required field", () => {
    const result = validateJsonSchema({ schemaVersion: 1, tags: ["bio"] }, SUMMARY_SCHEMA);
    expect(result.valid).toBe(false);
    expect(result.errors[0].path).toBe("title");
  });

  it("rejects a type mismatch and does not cascade noise", () => {
    const result = validateJsonSchema({ schemaVersion: "1", title: "x", tags: ["a"] }, SUMMARY_SCHEMA);
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].message).toContain("integer");
  });

  it("enforces additionalProperties: false", () => {
    const result = validateJsonSchema(
      { schemaVersion: 1, title: "x", tags: ["a"], extra: true },
      SUMMARY_SCHEMA,
    );
    expect(result.valid).toBe(false);
    expect(result.errors[0].path).toBe("extra");
  });

  it("validates nested array items with indexed paths", () => {
    const result = validateJsonSchema({ schemaVersion: 1, title: "x", tags: ["ok", 2] }, SUMMARY_SCHEMA);
    expect(result.valid).toBe(false);
    expect(result.errors[0].path).toBe("tags[1]");
  });

  it("supports anyOf without duplicating branch errors", () => {
    const schema = { anyOf: [{ type: "string" }, { type: "number" }] };
    expect(validateJsonSchema("a", schema).valid).toBe(true);
    expect(validateJsonSchema(true, schema).valid).toBe(false);
  });

  it("does not throw on a malformed schema", () => {
    const cyclic = { type: "object", properties: {} };
    cyclic.properties.self = cyclic;
    const result = validateJsonSchema({ self: {} }, cyclic);
    expect(result).toHaveProperty("valid");
  });

  it("returns a single error instead of throwing when the schema is unusable", () => {
    const result = validateJsonSchema({ a: 1 }, { type: "object", get properties() { throw new Error("boom"); } });
    expect(result.valid).toBe(false);
    expect(result.errors[0].path).toBe("(schema)");
  });
});

// A subset validator that ignores what it does not implement reports a pass it
// did not earn. These cases used to be silently accepted.
describe("validateJsonSchema: unsupported keywords fail loudly", () => {
  it("rejects a schema using a keyword outside the supported subset", () => {
    const result = validateJsonSchema("x", { type: "string", contentMediaType: "text/markdown" });
    expect(result.valid).toBe(false);
    expect(result.errors[0].message).toContain("contentMediaType");
  });

  it("rejects if/then/else instead of pretending to validate them", () => {
    const result = validateJsonSchema({ a: 1 }, { if: { type: "object" }, then: { required: ["b"] } });
    expect(result.valid).toBe(false);
    expect(result.errors[0].message).toContain("não suportado");
  });
});

describe("validateJsonSchema: constructs that used to pass by accident", () => {
  it("validates tuple items positionally", () => {
    const schema = { type: "array", items: [{ type: "number" }, { type: "string" }] };
    expect(validateJsonSchema([1, "a"], schema).valid).toBe(true);
    expect(validateJsonSchema([1, 2], schema).valid).toBe(false);
  });

  it("supports patternProperties and does not call them additional", () => {
    const schema = {
      type: "object",
      patternProperties: { "^a": { type: "string" } },
      additionalProperties: false,
    };
    expect(validateJsonSchema({ abc: "x" }, schema).valid).toBe(true);
    expect(validateJsonSchema({ abc: 1 }, schema).valid).toBe(false);
    // A key matching neither properties nor patternProperties is additional.
    expect(validateJsonSchema({ zzz: "x" }, schema).valid).toBe(false);
  });

  it("enforces not", () => {
    expect(validateJsonSchema("x", { not: { type: "string" } }).valid).toBe(false);
    expect(validateJsonSchema(1, { not: { type: "string" } }).valid).toBe(true);
  });

  it("resolves local $ref and reports an unresolvable one", () => {
    const schema = {
      $defs: { Title: { type: "string", minLength: 2 } },
      type: "object",
      properties: { title: { $ref: "#/$defs/Title" } },
    };
    expect(validateJsonSchema({ title: "ab" }, schema).valid).toBe(true);
    expect(validateJsonSchema({ title: "a" }, schema).valid).toBe(false);

    const broken = validateJsonSchema({}, { $ref: "#/$defs/Missing" });
    expect(broken.valid).toBe(false);
  });

  it("enforces numeric and collection bounds", () => {
    expect(validateJsonSchema(2, { type: "number", exclusiveMinimum: 2 }).valid).toBe(false);
    expect(validateJsonSchema(3, { type: "number", multipleOf: 2 }).valid).toBe(false);
    expect(validateJsonSchema(["a", "a"], { type: "array", uniqueItems: true }).valid).toBe(false);
  });
});

describe("validateJsonSchema: regex safety", () => {
  it("does not run a catastrophic pattern (potential event-loop DoS)", () => {
    const started = Date.now();
    const result = validateJsonSchema("a".repeat(28) + "b", { type: "string", pattern: "^(a+)+$" });
    // The guard rejects the oversized/unsafe test instead of running it; the
    // important assertion is that this returns quickly at all.
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result).toHaveProperty("valid");
  });

  it("rejects a pattern longer than the supported bound", () => {
    const result = validateJsonSchema("x", { type: "string", pattern: "a".repeat(600) });
    expect(result.valid).toBe(false);
    expect(result.errors[0].message).toContain("pattern");
  });
});

describe("parseJsonContent", () => {
  it("parses bare JSON", () => {
    expect(parseJsonContent('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
  });

  it("parses JSON wrapped in a markdown fence", () => {
    expect(parseJsonContent('```json\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
  });

  it("accepts an uppercase fence", () => {
    // The route's own fence detector is case-insensitive; the parser must agree.
    expect(parseJsonContent('```JSON\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
  });

  it("keeps internal backticks intact", () => {
    const body = '{"contentMd":"```js\\nconst a = 1;\\n```"}';
    const parsed = parseJsonContent("```json\n" + body + "\n```");
    expect(parsed.ok).toBe(true);
    expect(parsed.value.contentMd).toContain("const a = 1;");
  });

  it("reports the parser error instead of throwing", () => {
    const parsed = parseJsonContent('{"a":');
    expect(parsed.ok).toBe(false);
    expect(typeof parsed.error).toBe("string");
  });
});

describe("extractCompletionContent", () => {
  it("reads string content", () => {
    expect(extractCompletionContent({ choices: [{ message: { content: "hi" } }] })).toBe("hi");
  });

  it("joins typed content parts", () => {
    expect(
      extractCompletionContent({ choices: [{ message: { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } }] }),
    ).toBe("ab");
  });

  it("returns null when there is no content", () => {
    expect(extractCompletionContent({ choices: [] })).toBeNull();
    expect(extractCompletionContent(null)).toBeNull();
  });
});
