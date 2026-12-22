// Tender Radar: shows the robot's alerts and puts the red number on the app icon.
const RADAR = "https://tender-radar.gangahoria.workers.dev";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("push", e => e.waitUntil((async () => {
  let n = 1, body = "New tenders on the radar";
  try { const r = await fetch(RADAR + "/note", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }); const d = await r.json(); if (d.body) { body = d.body; n = d.n || 1; } } catch (x) {}
  await self.registration.showNotification("Tender Radar", { body, icon: "icon-512.png", badge: "icon-512.png", tag: "radar", renotify: true });
  try { if (self.navigator.setAppBadge) await self.navigator.setAppBadge(n); } catch (x) {}
})()));
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => cs.length ? cs[0].focus() : self.clients.openWindow("./")));
});
