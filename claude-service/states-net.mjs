// The network as a state machine's function has it: `fetch`, to the internet only. What it asks for often
// comes out of a conversation, so an address in it must not lead to pleico itself or into the user's
// network. The address is checked when it connects, also after a redirect, whatever a name resolves to.
import dns from "node:dns";
import net from "node:net";

const closed = new net.BlockList();
for (const [a, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]]) closed.addSubnet(a, bits);
for (const [a, bits] of [["::", 127], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) closed.addSubnet(a, bits, "ipv6");

export const isPublic = (address) => net.isIP(address) > 0 && !closed.check(address, net.isIPv6(address) ? "ipv6" : "ipv4");

const refuse = (host) => Object.assign(new Error(`${host} is not on the internet`), { code: "EPRIVATE" });
const plain = net.Socket.prototype.connect;
/** Lets every socket of this process only go where `open` allows. */
export function guardSockets(open = isPublic) {
  net.Socket.prototype.connect = function (...args) {
    const o = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (!o || typeof o !== "object" || o.path || (net.isIP(o.host) && !open(o.host))) { process.nextTick(() => this.destroy(refuse(o?.host ?? "that"))); return this; }
    const lookup = o.lookup ?? dns.lookup;
    o.lookup = (host, options, done) => lookup(host, options, (error, found, family) => {
      const all = error ? [] : Array.isArray(found) ? found : [{ address: found, family }];
      if (!error && !all.every((x) => open(x.address))) return done(refuse(host));
      done(error, found, family);
    });
    return plain.apply(this, args);
  };
}

const EACH = 30000, LARGEST = 10e6;
/** `busy(1)` and `busy(-1)` say when it waits, because that is not the function's own time. */
export function makeFetch(busy) {
  return async function fetch(url, options = {}) {
    if (!/^https?:$/.test(new URL(String(url)).protocol)) throw new Error("fetch takes addresses with http:// or https://");
    busy(1);
    try {
      const r = await globalThis.fetch(String(url), { ...options, signal: AbortSignal.timeout(EACH) });
      const parts = [];
      let size = 0;
      for await (const p of r.body ?? []) { if ((size += p.length) > LARGEST) throw new Error("the answer is larger than 10 MB"); parts.push(p); }
      const text = Buffer.concat(parts).toString("utf8");
      return { ok: r.ok, status: r.status, url: r.url, headers: Object.fromEntries(r.headers), text: async () => text, json: async () => JSON.parse(text) };
    } catch (e) {
      throw new Error(`fetch ${new URL(String(url)).host}: ${e.name === "TimeoutError" ? `no answer within ${EACH / 1000} seconds` : (e.cause?.message ?? e.message)}`);
    } finally { busy(-1); }
  };
}
