// What a script can look up about the tools before it uses them: `api`, for /code/search. Types are made
// from JSON schemas. Nothing checks them; they tell a model what a tool takes and gives.
import { spoken } from "./code-names.mjs";

const key = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
const note = (s) => s.replaceAll("*/", "*\\/").replace(/\s+/g, " ").trim();

/** A schema as a TypeScript type. `seen`: the references that lead here, because a schema may contain itself. */
export function typeOf(schema, root = schema, seen = []) {
  if (schema === true || schema === undefined || schema === null || typeof schema !== "object") return "unknown";
  const of = (s) => typeOf(s, root, seen);
  if (typeof schema.$ref === "string") {
    const target = schema.$ref.startsWith("#/") && schema.$ref.slice(2).split("/").reduce((o, k) => o?.[k.replaceAll("~1", "/").replaceAll("~0", "~")], root);
    return !target || seen.includes(schema.$ref) || seen.length > 8 ? "unknown" : typeOf(target, root, [...seen, schema.$ref]);
  }
  const several = (list, by) => [...new Set(list.map(of))].map((t) => (by === " & " && t.includes(" | ") ? `(${t})` : t)).join(by);
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join(" | ") || "never";
  if ("const" in schema) return JSON.stringify(schema.const);
  if (Array.isArray(schema.anyOf ?? schema.oneOf) && !schema.properties) return several(schema.anyOf ?? schema.oneOf, " | ") || "unknown";
  if (Array.isArray(schema.allOf) && !schema.properties) return several(schema.allOf, " & ") || "unknown";
  if (Array.isArray(schema.type)) return [...new Set(schema.type.map((type) => of({ ...schema, type })))].join(" | ");
  switch (schema.type ?? (schema.properties ? "object" : schema.items ? "array" : "")) {
    case "string": return "string";
    case "integer": case "number": return "number";
    case "boolean": return "boolean";
    case "null": return "null";
    case "array": return schema.items && !Array.isArray(schema.items) ? `Array<${of(schema.items)}>` : "unknown[]";
    case "object": {
      const fields = Object.entries(schema.properties ?? {});
      if (!fields.length) return `Record<string, ${typeof schema.additionalProperties === "object" ? of(schema.additionalProperties) : "unknown"}>`;
      const must = new Set(Array.isArray(schema.required) ? schema.required : []);
      return `{ ${fields.map(([k, s]) => `${s?.description ? `/** ${note(String(s.description))} */ ` : ""}${key(k)}${must.has(k) ? "" : "?"}: ${of(s)}`).join("; ")} }`;
    }
    default: return "unknown";
  }
}

const parsed = (text) => { try { return JSON.parse(text); } catch { return undefined; } };

/** The declaration of one tool, as a script calls it. */
export function declaration({ name, description, schema, output }) {
  const input = parsed(schema) ?? {}, fields = Object.keys(input.properties ?? {}), must = Array.isArray(input.required) && input.required.length > 0;
  const takes = !fields.length && !input.additionalProperties ? "" : `input${must ? "" : "?"}: ${typeOf(input)}`;
  const [a, b] = spoken(name), gives = output ? typeOf(parsed(output)) : "any";
  const f = `function ${b ?? a}(${takes}): Promise<${gives}>;`;
  return `/** ${note(description ?? "")} */\n${b ? `declare namespace ${a} { ${f} }` : `declare ${f}`}`;
}

/** What the script sees as `api`. The text of each declaration goes along, for `api.types`. */
export const apiOf = (tools, servers = {}) => ({
  servers,
  tools: tools.map((t) => ({ name: t.name, call: spoken(t.name).join("."), server: t.server ?? "", description: t.description ?? "", reads: !!t.reads, input: parsed(t.schema) ?? {}, ...(t.output && { output: parsed(t.output) }) })),
  declarations: Object.fromEntries(tools.map((t) => [t.name, declaration(t)])),
});
