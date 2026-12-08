import { describe, expect, it } from "vitest";
import { toCodexOutputSchema } from "../src/codex/output-schema.js";
import { dispatchJsonSchema, judgeJsonSchema } from "../src/orchestration/protocols.js";

type StrictObject = {
  type: string;
  properties: Record<string, { type?: unknown; enum?: unknown[]; anyOf?: unknown[] }>;
  required: string[];
  additionalProperties: boolean;
};

describe("toCodexOutputSchema", () => {
  it("makes the judge schema strict: every property required, optional ones nullable", () => {
    const schema = toCodexOutputSchema(judgeJsonSchema) as unknown as StrictObject;

    expect(schema).not.toHaveProperty("$schema");
    expect(schema.additionalProperties).toBe(false);
    expect([...schema.required].sort()).toEqual(Object.keys(schema.properties).sort());
    expect(schema.properties.decision.type).toBe("string");
    expect(schema.properties.decision.enum).not.toContain(null);
    expect(schema.properties.reason.type).toBe("string");
    expect(schema.properties.modificationDirection.type).toEqual(["string", "null"]);
    expect(schema.properties.options.type).toEqual(["array", "null"]);
  });

  it("leaves an already strict schema unchanged apart from $schema", () => {
    const { $schema: _ignored, ...expected } = dispatchJsonSchema as Record<string, unknown>;

    expect(toCodexOutputSchema(dispatchJsonSchema)).toEqual(expected);
  });

  it("does not mutate the Runtime schema", () => {
    const before = JSON.stringify(judgeJsonSchema);
    toCodexOutputSchema(judgeJsonSchema);

    expect(JSON.stringify(judgeJsonSchema)).toBe(before);
  });

  it("strictifies nested objects and keeps null in an optional enum", () => {
    const schema = toCodexOutputSchema({
      type: "object",
      properties: {
        level: { type: "string", enum: ["low", "high"] },
        items: {
          type: "array",
          items: { type: "object", properties: { name: { type: "string" } } }
        },
        any: { description: "untyped" }
      },
      required: ["items"]
    });

    expect(schema).toEqual({
      type: "object",
      properties: {
        level: { type: ["string", "null"], enum: ["low", "high", null] },
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { name: { type: ["string", "null"] } },
            required: ["name"],
            additionalProperties: false
          }
        },
        any: { anyOf: [{ description: "untyped" }, { type: "null" }] }
      },
      required: ["level", "items", "any"],
      additionalProperties: false
    });
  });

  it("rejects a schema whose root is not an object", () => {
    expect(() => toCodexOutputSchema({ type: "array", items: { type: "string" } })).toThrow(/root has type "object"/);
    expect(() => toCodexOutputSchema({ oneOf: [{ type: "object" }] })).toThrow(/root has type "object"/);
  });
});
