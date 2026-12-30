// The service worker: shows what pleico pushes, and opens the task when one clicks on it. A
// notification that asks for a decision may have buttons, each with a token that gives this one answer.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  const n = e.data.json(), buttons = (n.buttons ?? []).slice(0, 2);
  // A browser that knows no actions ignores them.
  e.waitUntil(self.registration.showNotification(n.title, {
    // What comes later about a task takes the place of what was said before, and makes itself heard again.
    body: n.body, tag: n.task ? `pleico-task-${n.task}` : `pleico-${n.id}`, renotify: true,
    actions: buttons.map((b, i) => ({ action: `button-${i}`, title: b.title })),
    data: { task: n.task, tokens: buttons.map((b) => b.token) },
  }));
});

/** Gives the answer behind a button. The token is all it takes, so nothing of a login goes along. */
async function press(token) {
  let r;
  try {
    r = await fetch("/api/notifications/press", { method: "POST", credentials: "omit", headers: { "content-type": "application/json", "x-pleico": "1" }, body: JSON.stringify({ token }) });
  } catch { return ["Nothing was decided", "pleico can't be reached. Open the task to decide."]; }
  // Whatever stands between here and pleico may answer with a page of its own.
  const { done, error } = await r.json().catch(() => ({}));
  return r.ok && done ? [done, ""] : ["Nothing was decided", error ?? "pleico gave no usable answer. Open the task to decide."];
}

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const { task, tokens = [] } = e.notification.data, token = tokens[/^button-(\d)$/.exec(e.action ?? "")?.[1]];
  e.waitUntil((async () => {
    if (token) {
      const [title, why] = await press(token);
      return self.registration.showNotification(title, { body: why || e.notification.title, tag: e.notification.tag, data: { task } });
    }
    const [page] = await self.clients.matchAll({ type: "window" });
    if (!page) return self.clients.openWindow(task ? `/#/task/${task}` : "/");
    await page.focus();
    if (task) page.postMessage({ open: task });
  })());
});
