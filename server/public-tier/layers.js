// The map layers the public tier fetches from the Windows NewsMap and keeps for a moment (server.js proxyCached):
// [path, seconds one answer serves everyone (0 = never kept), the query parameters the route reads].
export const MAX_CACHED = 2 * 1024 * 1024;
export const LAYERS = [
  [/^\/api\/traffic$/, 5, ['bbox', 'kinds', 'limit', 'z']], [/^\/api\/traffic\/track$/, 5, ['kind', 'id']], [/^\/api\/traffic\/near$/, 5, ['lat', 'lon', 'km']],
  [/^\/api\/context\/camera$/, 0, null],
  [/^\/api\/context$/, 30, []], [/^\/api\/context\/(fires|cables)$/, 30, []], [/^\/api\/context\/bases$/, 30, ['bbox', 'z']], [/^\/api\/context\/cameras$/, 30, ['bbox']], [/^\/api\/context\/near$/, 30, ['lat', 'lon']],
  [/^\/api\/happenings$/, 60, ['bbox', 'zoom', 'kinds']], [/^\/api\/happenings\/city$/, 60, ['key', 'kinds']],
  [/^\/api\/elections$/, 300, []],
  // Anything else under these paths is Windows' to answer (a 404 there), uncached.
  [/^\/api\/(traffic|context|happenings)\//, 0, null],
];
export function layerPath(pathname, searchParams, allowed) {
  const q = new URLSearchParams();
  for (const name of [...allowed].sort()) { const v = searchParams.get(name); if (v !== null) q.set(name, v.slice(0, 200)); }
  const qs = q.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}
