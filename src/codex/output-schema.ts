// `codex exec --output-schema` sends the schema as an OpenAI Structured Outputs
// `json_schema` response format in strict mode. Strict mode rejects a schema unless the
// root is an object and every object lists all of its properties in `required` with
// `additionalProperties: false`; an optional property has to be nullable instead.
// The Runtime writes natural schemas with optional fields, so the Codex backend
// rewrites them here and the Runtime's own validation keeps using the original.
export function toCodexOutputSchema(schema: unknown): Record<string, unknown> {
  if (!isRecord(schema) || schema.type !== "object") {
    throw new Error('Codex outputSchema must be a JSON Schema whose root has type "object".');
  }
  const { $schema: _ignored, ...rest } = schema;
  return strictify(rest) as Record<string, unknown>;
}

function strictify(node: unknown): unknown {
  if (!isRecord(node)) {
    return node;
  }
  const result: Record<string, unknown> = { ...node };
  if (node.items !== undefined) {
    result.items = strictify(node.items);
  }
  if (Array.isArray(node.anyOf)) {
    result.anyOf = node.anyOf.map(strictify);
  }
  if (isRecord(node.properties)) {
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node.properties)) {
      const strict = strictify(value);
      properties[key] = required.has(key) ? strict : toNullable(strict);
    }
    result.properties = properties;
    result.required = Object.keys(properties);
    result.additionalProperties = false;
  }
  return result;
}

function toNullable(node: unknown): unknown {
  if (!isRecord(node)) {
    return node;
  }
  const types = typeof node.type === "string" ? [node.type] : Array.isArray(node.type) ? node.type : undefined;
  if (!types) {
    return { anyOf: [node, { type: "null" }] };
  }
  if (types.includes("null")) {
    return node;
  }
  const result: Record<string, unknown> = { ...node, type: [...types, "null"] };
  if (Array.isArray(node.enum) && !node.enum.includes(null)) {
    result.enum = [...node.enum, null];
  }
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
