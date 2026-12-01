// Check the actual published declarations against each strict codec. TypeScript
// value types describe structure, not Zod length/range refinements or readonly.
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { TYPERT } from "../../src/rpc/typert.js";
import { DESCRIPTORS } from "../../src/rpc/descriptors.js";
import * as terminal from "../../src/rpc/schemas/terminal.js";
import * as files from "../../src/rpc/schemas/files.js";
import * as logs from "../../src/rpc/schemas/logs.js";

const types = new Map(TYPERT.model.services[0].types.map(({ name, declaration }) => [name, declaration]));
const object = (fields) => ({ fields: Object.fromEntries(fields.sort(([a], [b]) => a.localeCompare(b))) });
const union = (branches) => ({ union: branches.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) });
const literal = (value) => ({ literal: value });

function wireShape(schema) {
  if ("const" in schema) return literal(schema.const);
  if (schema.enum) return union(schema.enum.map(literal));
  if (schema.anyOf) return union(schema.anyOf.map(wireShape));
  if (Array.isArray(schema.type)) return union(schema.type.map((type) => wireShape({ ...schema, type })));
  if (schema.type === "array") return { array: wireShape(schema.items) };
  if (schema.type === "object") {
    return object(Object.entries(schema.properties).map(([name, value]) => [
      schema.required?.includes(name) ? name : name + "?", wireShape(value)
    ]));
  }
  if (schema.type === "integer") return "number";
  assert.ok(["number", "string", "boolean", "null"].includes(schema.type), `Unsupported wire type: ${JSON.stringify(schema)}`);
  return schema.type;
}

// These manifest entries use a small subset of TS data declarations. Resolve
// named types and the SshResult<T> envelope so nested values are compared in
// their own scope. Unknown syntax or missing references must fail the test.
function publishedShape(name, argument) {
  const declaration = types.get(name);
  assert.ok(declaration, `Missing public declaration for ${name}`);
  const header = declaration.match(/^export (?:interface|type) (\w+)(?:<(\w+)>)?\s*(?:=\s*)?/);
  assert.equal(header?.[1], name, declaration);
  const tokens = declaration.slice(header[0].length).match(/\w+|'[^']*'|"[^"]*"|\S/g);
  let at = 0;
  function take(word) {
    if (tokens[at] !== word) return false;
    at++;
    return true;
  }
  const expect = (word) => assert.ok(take(word), `${name}: expected ${word}, got ${tokens[at]}`);

  function atom() {
    if (take("{")) {
      const fields = [];
      while (!take("}")) {
        take("readonly");
        const field = tokens[at++];
        const optional = take("?");
        expect(":");
        fields.push([optional ? field + "?" : field, expression()]);
        if (tokens[at] !== "}") expect(";");
      }
      assert.equal(new Set(fields.map(([key]) => key)).size, fields.length, `${name}: duplicate field`);
      return object(fields);
    }
    const id = tokens[at++];
    if (id === "readonly") return atom();
    if (id === header[2] && argument !== undefined) return argument;
    if (["boolean", "string", "number", "null"].includes(id)) return id;
    if (id === "true" || id === "false") return literal(id === "true");
    if (id?.startsWith("'") || id?.startsWith('"')) return literal(id.slice(1, -1));
    if (!take("<")) return publishedShape(id);
    const child = expression();
    expect(">");
    return id === "Array" || id === "ReadonlyArray" ? { array: child } : publishedShape(id, child);
  }

  function arrayType() {
    let type = atom();
    while (take("[")) { expect("]"); type = { array: type }; }
    return type;
  }

  function intersection() {
    let type = arrayType();
    while (take("&")) {
      const right = arrayType();
      assert.ok(type.fields && right.fields, `${name}: expected two object types`);
      type = object(Object.entries({ ...type.fields, ...right.fields }));
    }
    return type;
  }

  function expression() {
    const branches = [intersection()];
    while (take("|")) branches.push(intersection());
    return branches.length === 1 ? branches[0] : union(branches);
  }

  const shape = expression();
  take(";");
  assert.equal(at, tokens.length, `${name}: unexpected ${tokens[at]}`);
  return shape;
}

test("upload task lists carry an unknown commit outcome on the wire", () => {
  const row = { id: "task", connectionId: "c1", source: "local", target: "/file", status: "unknown", total: 8, sent: 8, error: "no rename receipt" };
  const result = { ok: true, value: { transfers: [row] } };
  assert.deepEqual(files.sftpTransferListResultSchema.parse(result), result);
});

const domainSchemas = new Set([...Object.values(terminal), ...Object.values(files), ...Object.values(logs)]);
const connectionMethods = new Set(["connect", "list", "selectConnection", "disconnect"]);
for (const { method, parameters, result } of DESCRIPTORS) {
  const request = parameters[0].codec;
  if (!connectionMethods.has(method) && !domainSchemas.has(request.schema)) continue;
  test(`${method} public types match the full request and result codecs`, () => {
    for (const [codec, io] of [[request, "input"], [result, "output"]]) {
      const name = codec.typeSymbol.split("#").pop();
      const expected = wireShape(z.toJSONSchema(codec.create(), { io }));
      assert.deepEqual(publishedShape(name), expected, `${method}: ${name} differs from its wire schema`);
    }
  });
}
