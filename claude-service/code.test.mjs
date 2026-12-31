import { test } from "node:test";
import assert from "node:assert/strict";
import { codeRoutes, runCode } from "./code.mjs";
import { typeOf } from "./code-types.mjs";

/** Runs a script whose calls `answer` answers a moment later. Gives how it ended, with its result as a value. */
async function run(code, answer = (c) => ({ value: JSON.parse(c.input) }), limits) {
  const batches = [];
  const r = runCode({ code, tools: ["shell", "read_file", "gh__list-x"] }, (calls) => {
    batches.push(calls.map((c) => c.name));
    setTimeout(() => { for (const c of calls) r.answer(c.id, answer(c)); }, 5);
  }, limits);
  const end = await r.ended;
  return { ...end, value: end.result && JSON.parse(end.result), batches };
}
const fails = async (code, why, ...more) => assert.match((await run(code, ...more)).error ?? "it worked", why);

test("scripts", { concurrency: 4 }, async (t) => {
  const is = (name, f) => t.test(name, f);
  await Promise.all([
    is("calls made together come together, and what one brings goes into the next", async () => {
      const r = await run('const a: string = "x"; const all = await Promise.all([1, 2].map((n: number) => shell({ script: a + n }))); return shell({ script: all.map((r) => r.script).join() })');
      assert.deepEqual([r.value, r.batches], [{ script: "x1,x2" }, [["shell", "shell"], ["shell"]]]);
    }),
    is("a function works as well, and so do enums and the whole names", async () => {
      assert.equal((await run("async () => { return 5 };")).value, 5);
      assert.equal((await run("(function () { return 6 })")).value, 6);
      assert.equal((await run("enum A { B = 2 }\nreturn A.B // so")).value, 2);
      assert.deepEqual((await run('return [await gh.list_x({ a: 1 }), await tools["gh__list-x"]({ a: 2 })]')).value, [{ a: 1 }, { a: 2 }]);
      assert.equal((await run("console.log('nothing')")).value, null);
    }),
    is("a call that fails throws", async () => {
      const no = () => ({ error: true, text: "no file" });
      assert.deepEqual((await run('try { await read_file({ path: "x" }) } catch (e) { return [e.message, e.tool] }', no)).value, ["no file", "read_file"]);
      await fails('\nawait read_file({ path: "x" })', /^Error: no file/, no);
      await fails('shell("ls")', /shell takes one object/);
    }),
    is("only file() sends a file, not a text that came from somewhere", async () => {
      assert.deepEqual((await run('return gh.list_x({ a: file("p"), b: [file("q", "image/png")], c: file("r", "text") })')).value, { a: "{{base64:p}}", b: ["data:image/png;base64,{{base64:q}}"], c: "{{text:r}}" });
      await fails('await gh.list_x({ a: "{{text:p}}" })', /use file\(path\)/);
      await fails('await gh.list_x({ a: { b: "{{base64:p}}" } })', /use file\(path\)/);
      assert.deepEqual((await run('return shell({ script: "echo {{base64:p}}" })')).value, { script: "echo {{base64:p}}" });
    }),
    is("mistakes are named, with their line", async () => {
      await fails("\n\nreturn {,}", /SyntaxError.*line 3/);
      await fails("\nnope()", /ReferenceError.*nope.*line 2/);
      await fails('import fs from "fs"', /can't import/);
      await fails("const o = {}; o.o = o; return o", /circular/);
      await fails("throw 5", /thrown: 5/);
    }),
    is("it can't do anything itself", async () => {
      const r = await run('return [typeof process, typeof require, typeof fetch, typeof WebAssembly, typeof __ask, typeof std, await shell.constructor("return Promise.resolve(typeof process)")(), Object.keys(globalThis).length < 80]');
      assert.deepEqual(r.value, ["undefined", "undefined", "undefined", "undefined", "undefined", "undefined", "undefined", true]);
      await fails('await import("node:fs")', /./);
    }),
    is("limits", async () => {
      await fails("while (true);", /longer than 0.3 seconds/, undefined, { work: 300 });
      await fails("const a = []; while (true) a.push(new Array(1e5).fill(1))", /out of memory/);
      await fails("(function f() { f() })()", /stack overflow/);
      await fails("for (;;) await shell({})", /more than 5 calls/, undefined, { calls: 5 });
      await fails('return "x".repeat(2e6)', /return less/);
      await fails("await new Promise(() => {})", /never comes/);
      const r = await run('for (let i = 0; i < 100; i++) console.log("x".repeat(1000))');
      assert.equal(r.logs.length, 65);
      // Waiting for a call isn't its work.
      const slow = runCode({ code: "return shell({})", tools: ["shell"] }, (c) => setTimeout(() => slow.answer(c[0].id, { value: 1 }), 600), { work: 300 });
      assert.equal((await slow.ended).result, "1");
    }),
    is("what it didn't wait for ends before it does", async () => {
      const r = await run('shell({ script: "a" }).then(() => console.log("over")); return 1');
      assert.deepEqual([r.value, r.logs], [1, ["over"]]);
    }),
    is("stopping it", async () => {
      const r = runCode({ code: "return shell({})", tools: ["shell"] }, () => r.stop());
      assert.match((await r.ended).error, /ended/);
    }),
  ]);
});

test("looking tools up with code", async () => {
  const issues = { name: "gh__list-issues", server: "gh", description: "Lists */ issues", reads: true, output: '{"type":"object","properties":{"ids":{"type":"array","items":{"type":"number"}}}}', schema: '{"type":"object","properties":{"repo":{"type":"string","description":"Such as x/y"},"state":{"enum":["open","closed"]}},"required":["repo"]}' };
  const search = async (code) => { const r = await codeRoutes["/code/search"]({ code, tools: [issues, { name: "shell", description: "Runs", schema: '{"type":"object"}' }], servers: { gh: "GitHub" } }); return r.error ?? JSON.parse(r.result); };
  const said = '/** Lists *\\/ issues */\ndeclare namespace gh { function list_issues(input: { /** Such as x/y */ repo: string; state?: "open" | "closed" }): Promise<{ ids?: Array<number> }>; }';
  assert.deepEqual(await Promise.all(["return api.types(/issue/i)", 'return api.types("gh.list_issues")', 'return api.types("gh")', "return api.types(api.tools.filter((t) => t.reads))"].map(search)), [said, said, said, said]);
  assert.match(await search("return api.types()"), /declare function shell\(\): Promise<any>;/);
  assert.deepEqual(await search("return api.tools.filter((t) => t.input.properties?.repo).map((t) => [t.call, t.server, api.servers[t.server]])"), [["gh.list_issues", "gh", "GitHub"]]);
  assert.match(await search('return api.types("nope")'), /no tool is called nope/);
  assert.match(await search("return shell({})"), /shell/);
});

test("schemas as types", () => {
  for (const [schema, want] of [
    [{ type: ["string", "null"] }, "string | null"], [{ anyOf: [{ type: "integer" }, { type: "number" }] }, "number"], [{ const: 1 }, "1"], [true, "unknown"],
    [{ type: "object", additionalProperties: { type: "string" } }, "Record<string, string>"], [{ allOf: [{ enum: [1, 2] }, { type: "string" }] }, "(1 | 2) & string"],
    [{ $ref: "#/$defs/N", $defs: { N: { type: "object", properties: { "a-b": { $ref: "#/$defs/N" } } } } }, '{ "a-b"?: unknown }'], [{ type: "array" }, "unknown[]"], [{ $ref: "http://x" }, "unknown"],
  ]) assert.equal(typeOf(schema), want);
});
