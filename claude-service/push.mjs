// Web Push, by way of the `web-push` package: it signs with this pleico's VAPID keys and encrypts for
// the browser. The keys are made once and stay in the database, because every subscription is bound
// to them.
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateVAPIDKeys, sendNotification } from "web-push";
import { McpError } from "./mcp.mjs";

export function createPush(dir) {
  let opened;
  const db = () => (opened ??= new DatabaseSync(path.join(dir, "pleico.db"), { timeout: 15000 }));

  function keys() {
    const read = () => db().prepare("SELECT value FROM settings WHERE name = 'vapid'").get()?.value;
    // Two of these services may run side by side; the first one's keys stay.
    if (!read()) db().prepare("INSERT INTO settings (name, value) VALUES ('vapid', ?) ON CONFLICT (name) DO NOTHING").run(JSON.stringify(generateVAPIDKeys()));
    return JSON.parse(read());
  }

  return {
    /** What browsers subscribe with. */
    key: () => ({ key: keys().publicKey }),

    /** `gone`: the browser took its subscription back, so it can be forgotten. */
    send: async ({ subscription, payload, subject, urgent }) => {
      if (!/^https:\/\//.test(subscription?.endpoint ?? "")) throw new McpError("A push subscription needs an https endpoint.");
      try {
        await sendNotification(subscription, payload, { vapidDetails: { subject, ...keys() }, TTL: 24 * 3600, urgency: urgent ? "high" : "normal", timeout: 20000 });
        return { gone: false };
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) return { gone: true };
        const host = new URL(subscription.endpoint).host;
        throw new McpError(e.statusCode ? `${host} answered ${e.statusCode}: ${String(e.body).slice(0, 300)}` : `${host}: ${e.message}`);
      }
    },
  };
}
