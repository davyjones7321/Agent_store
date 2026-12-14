export const paiseSchema = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } as const;
export const positivePaiseSchema = { ...paiseSchema, minimum: 1 } as const;
export const versionSchema = { type: "integer", minimum: 1, maximum: 2_147_483_647 } as const;
export const uuidSchema = {
  type: "string",
  maxLength: 36,
  pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
} as const;
export const timestampSchema = { type: "string", format: "date-time" } as const;
export const reasonCodeSchema = { type: "string", pattern: "^[a-z][a-z0-9_]{0,63}$" } as const;
export const nullSchema = { type: "null" } as const;

export function boundedString(maxLength: number) {
  return { type: "string", minLength: 1, maxLength } as const;
}

export function nullable<Schema>(schema: Schema) {
  return { anyOf: [schema, nullSchema] } as const;
}

export function literal<const Value extends string | number | boolean>(value: Value) {
  return { const: value } as const;
}

export function closedObject<const Properties extends Record<string, object>>(
  properties: Properties,
  required: readonly (keyof Properties & string)[] = Object.keys(properties),
) {
  return { type: "object", additionalProperties: false, properties, required } as const;
}

export function versioned<const Schema extends object>(name: string, schema: Schema) {
  return { $schema: "http://json-schema.org/draft-07/schema#", $id: `urn:agent-store:v1:${name}`, ...schema };
}
