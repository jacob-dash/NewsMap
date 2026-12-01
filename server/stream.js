// The live stream (server-sent events) behind /api/stream: who is listening, what travels, and what happens when a
// listener cannot keep up.

// A story the whole world reports on collects thousands of sources: over a megabyte as JSON. The page shows the newest
// few, so only those travel; the story timeline asks for the full event (/api/events/:id) when it is opened.
const WIRE_SOURCES = 40, WIRE_UPDATES = 20, WIRE_OFFICIAL = 10;
export function wire(e) {
  const sources = e.sources || [], updates = e.updates || [];
  if (sources.length <= WIRE_SOURCES && updates.length <= WIRE_UPDATES) return e;
  const tail = sources.slice(-WIRE_SOURCES);
  // The "official" badge names government and military sources, so the newest of those ride along too.
  const official = sources.slice(0, -WIRE_SOURCES).filter((s) => s.kind && s.kind !== 'state-media').slice(-WIRE_OFFICIAL);
  return { ...e, sources: [...official, ...tail], updates: updates.slice(-WIRE_UPDATES), partial: true };
}

// One slow reader must neither hold an unlimited buffer nor be cut off for a burst. While a client's socket is backed
// up, messages wait in a small queue where a newer message about the same event replaces the older one; the queue is
// sent when the socket drains. Only a client that takes nothing at all for STALL_MS is dropped (a suspended tab, a
// dead connection); it reconnects and catches up by itself.
export const clients = new Map(); // res -> { queue: Map(key -> { type, json }), stalledAt }
const STALL_MS = 45_000;
const frame = (type, json) => `event: ${type}\ndata: ${json}\n\n`;
const idle = (res, c) => !res.destroyed && !res.writableNeedDrain && !c.queue.size;

function flush(res) {
  const c = clients.get(res); if (!c || res.destroyed) return;
  c.stalledAt = 0;
  for (const [key, m] of c.queue) {
    c.queue.delete(key);
    if (!res.write(frame(m.type, m.json))) { c.stalledAt = Date.now(); return; }
  }
}
function send(res, c, type, json, key) {
  if (res.destroyed) return;
  if (idle(res, c)) { if (!res.write(frame(type, json))) c.stalledAt = Date.now(); return; }
  c.stalledAt ||= Date.now();
  if (Date.now() - c.stalledAt > STALL_MS) { res.destroy(); return; }
  const prev = c.queue.get(key);
  c.queue.delete(key); // re-insert, so the queue stays in the order things last happened
  c.queue.set(key, { type: prev?.type === 'event.new' && type === 'event.update' ? 'event.new' : type, json });
}

export function broadcast(type, data) {
  if (!clients.size) return;
  const json = JSON.stringify(type === 'event.new' || type === 'event.update' ? wire(data) : data);
  const key = type === 'status' ? 'status' : `e:${data.id}`;
  for (const [res, c] of clients) send(res, c, type, json, key);
}
// A comment line that keeps proxies from closing a quiet stream. Not worth queueing behind a backlog.
export function pingAll() { for (const [res, c] of clients) if (idle(res, c)) res.write(': ping\n\n'); }

// Turns an answered request into a listener. `status` is the first message; `onClose` runs when it goes away.
export function openStream(req, res, status, onClose) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.socket?.setNoDelay?.(true);
  // retry: how long the browser waits before it reopens a dropped stream by itself (its default is 3 to 5 s).
  res.write(`retry: 1000\n${frame('status', JSON.stringify(status))}`);
  clients.set(res, { queue: new Map(), stalledAt: 0 });
  res.on('drain', () => flush(res));
  req.on('close', () => { clients.delete(res); onClose?.(); });
}
