// The secrets pleico keeps in its database (`src/outreach_secrets.blood`): hex of a nonce, the
// AES-256-GCM ciphertext and its tag, under the key in `secret.key`. This service only reads them, for
// the credentials of MCP servers.
import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

/** What a project's MCP servers may use: every project's secrets, and its own over them. */
export function readSecrets(db, dir, project) {
  const rows = db.prepare("SELECT project, name, value FROM secrets WHERE project IS NULL OR project = ? ORDER BY project IS NOT NULL").all(project ?? "");
  if (!rows.length) return new Map();
  const key = Buffer.from(readFileSync(path.join(dir, "secret.key"), "utf8").trim(), "hex");
  return new Map(rows.map((r) => {
    const bytes = Buffer.from(r.value, "hex");
    const open = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), { authTagLength: 16 });
    open.setAAD(Buffer.from(`secret\n${r.project ?? ""}\n${r.name}`));
    open.setAuthTag(bytes.subarray(-16));
    return [r.name, Buffer.concat([open.update(bytes.subarray(12, -16)), open.final()]).toString("utf8")];
  }));
}
