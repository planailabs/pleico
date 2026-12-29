// The service worker: shows what pleico pushes, and opens the task when one clicks on it.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  const n = e.data.json();
  e.waitUntil(self.registration.showNotification(n.title, { body: n.body, tag: `pleico-${n.id}`, data: { task: n.task } }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const task = e.notification.data.task;
  e.waitUntil((async () => {
    const [page] = await self.clients.matchAll({ type: "window" });
    if (!page) return self.clients.openWindow(task ? `/#/task/${task}` : "/");
    await page.focus();
    if (task) page.postMessage({ open: task });
  })());
});
