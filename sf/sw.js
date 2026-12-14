/* Smart Files receiver: streams big downloads straight to disk instead of holding them in memory.
 * The page sends chunks through a MessageChannel; a hidden iframe opens /dl/<id>, which this
 * worker answers with a streaming response the browser saves as a normal download. */
var streams = new Map();
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('message', function (e) {
  var d = e.data || {};
  if (d.t !== 'open' || !e.ports[0]) return;
  var port = e.ports[0];
  var stream = new ReadableStream({
    start: function (ctrl) {
      port.onmessage = function (m) {
        var v = m.data;
        if (v === 'end') ctrl.close();
        else if (v === 'abort') ctrl.error(new Error('cancelled'));
        else ctrl.enqueue(new Uint8Array(v));
      };
    }
  });
  streams.set(d.id, { stream: stream, name: d.name, size: d.size });
  port.postMessage('ready');
});
self.addEventListener('fetch', function (e) {
  var u = new URL(e.request.url);
  var i = u.pathname.indexOf('/dl/');
  if (i < 0) return;
  var id = decodeURIComponent(u.pathname.slice(i + 4));
  var s = streams.get(id);
  if (!s) return;
  streams.delete(id);
  var h = { 'Content-Type': 'application/octet-stream', 'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(s.name) };
  if (s.size) h['Content-Length'] = String(s.size);
  e.respondWith(new Response(s.stream, { headers: h }));
});
