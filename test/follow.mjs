import assert from "node:assert/strict";
import http from "node:http";
import { sleep } from "./helpers.mjs";

/** Follows a job as the page does. `lines` has everything that came, `text` the output. */
export function follow(base, id, { at = "new", headers = {} } = {}) {
  const f = { lines: [], text: "", at, ended: false, status: 0, raw: "" };
  f.closed = new Promise((resolve) => {
    f.req = http.get(`${base}/api/jobs/${id}/live/${at}`, { headers: { "x-pleico": "1", ...headers }, agent: false }, async (res) => {
      f.status = res.statusCode;
      f.headers = res.headers;
      res.setEncoding("utf8");
      let rest = "";
      try {
        for await (const c of res) {
          f.raw += c;
          const parts = (rest + c).split("\n");
          rest = parts.pop();
          if (res.statusCode !== 200) continue;
          for (const line of parts.filter(Boolean)) {
            const m = JSON.parse(line);
            f.lines.push(m);
            if (m.from !== undefined) { f.text = ""; f.at = m.from; }
            if (m.text) { f.text += m.text; f.at = m.at; }
            if (m.state) f.state = m;
            if (m.live) f.live = true;
            if (m.ended) f.ended = true;
          }
        }
      } catch { /* closed by us, or the server is gone */ }
      resolve();
    });
    f.req.on("error", () => resolve());
  });
  f.close = () => f.req.destroy();
  f.until = async (what, ok) => {
    for (let i = 0; i < 400; i++) { if (ok(f)) return f; await sleep(20); }
    assert.fail(`timed out waiting for ${what}: ${JSON.stringify(f.lines).slice(-1500)}`);
  };
  return f;
}
