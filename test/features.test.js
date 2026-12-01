import { test } from 'node:test';
import assert from 'node:assert/strict';
import { releaseOf, shapeScraped, validUser, parseReleases, parseOffer, pickResale, parseSuruga, mandarakeWords, pickMandarake } from '../server/figures.js';
import { episodesIn, weekStart, summariseActivity } from '../server/anime.js';
import { httpUrl } from '../server/util.js';

test('figures are shaped from a MyFigureCollection collection page', () => {
  const f = shapeScraped({ id: '/item/198608', title: 'Ro-Kyu-Bu! SS - Minato Tomoka - 1/7 - Usagi-san Ver. (PLUM)', image: 'https://static.myfigurecollection.net/upload/items/0/198608-f486a.jpg', date: '2014-07' }, 'wished');
  assert.deepEqual({ id: f.id, release: f.release, scale: f.scale, status: f.status, image: f.image }, { id: '198608', release: '2014-07', scale: '1/7', status: 'wished', image: 'https://static.myfigurecollection.net/upload/items/0/198608-f486a.jpg' });
  assert.equal(shapeScraped({ id: '/item/5', title: 'X', image: 'https://evil.example/x.jpg', date: '2027-00' }, 'owned').image, '', 'pictures from any other host are dropped');
  assert.equal(shapeScraped({ id: '/item/5', title: 'X', image: '', date: '2027-00' }, 'owned').release, '2027', 'MFC writes an unknown month as 00');
  assert.equal(shapeScraped({ id: '', title: 'X' }, 'owned'), null); assert.equal(shapeScraped({ id: '/item/9', title: '' }, 'owned'), null);
  assert.equal(releaseOf('2027-03-00'), '2027-03'); assert.equal(releaseOf('2026-12-24'), '2026-12-24'); assert.equal(releaseOf(''), ''); assert.equal(releaseOf('2027-13-40'), '2027');
  assert.equal(validUser('ExampleUser'), true); assert.equal(validUser('a/b'), false); assert.equal(validUser(''), false); assert.equal(validUser('x'.repeat(41)), false);
});

test('figure prices are read from an item page', () => {
  const rel = parseReleases('07/28/2014 as Standard (Japan)\n8,800 JPY (USD) • 4582362381141\n03/2019 as Rerelease (Japan)\n10,780 JPY (USD) • 4582362383817\n2021 as Limited\n');
  assert.deepEqual(rel, [{ date: '2014-07-28', kind: 'Standard (Japan)', amount: 8800, currency: 'JPY', jan: '4582362381141' }, { date: '2019-03', kind: 'Rerelease (Japan)', amount: 10780, currency: 'JPY', jan: '4582362383817' }], 'releases without a price are skipped; the last one is the latest');
  assert.deepEqual(parseReleases(''), []);
  assert.deepEqual(parseOffer('AmiAmi Available | 7,680 JPY (13% OFF)'), { shop: 'AmiAmi', state: 'available', amount: 7680, currency: 'JPY' });
  assert.equal(parseOffer('AmiAmi Sold out | 7,680 JPY'), null);
  assert.deepEqual(parseOffer('Solaris Japan (MFC Partner) Available | 102.11 USD'), { shop: 'Solaris Japan', state: 'available', amount: 102.11, currency: 'USD' });
  assert.equal(parseOffer('View more comments'), null);
  assert.equal(parseReleases('2020 as Standard\n5,000 JPY')[0].jan, undefined, 'a release without a barcode still parses');
  const rows = [{ gcode: 'FIGURE-1-R', jancode: '111', min_price: 9000, buy_price: 4000, instock_flg: 0 }, { gcode: 'FIGURE-2-R', jancode: '111', min_price: 9500, buy_price: 4200, instock_flg: 1 }, { gcode: 'FIGURE-3', jancode: '111', min_price: 100, instock_flg: 1 }, { gcode: 'FIGURE-4-R', jancode: '999', min_price: 50, instock_flg: 1 }];
  assert.deepEqual(pickResale(rows, ['111']), { price: 9500, buy: 4200, currency: 'JPY', gcode: 'FIGURE-2-R', stock: true }, 'in stock beats cheaper sold out; new items and other barcodes are ignored');
  assert.equal(pickResale(rows, ['222']), null);
  assert.deepEqual(parseSuruga({ title: 'A', href: '/product/detail/602097604?tenpo_cd=400515', price: '品切れ 定価：￥9,680 以下からもご購入頂けます マケプレ ￥7,530 (1点の中古品)' }), { title: 'A', url: 'https://www.suruga-ya.jp/product/detail/602097604', price: 7530 });
  assert.equal(parseSuruga({ title: 'A', href: 'https://www.suruga-ya.jp/product/detail/602001649', price: '中古：￥13,000 ～ ￥14,400 税込 定価：￥7,480 マケプレ ￥13,410' }).price, 13000, 'the lower of the shop and marketplace prices; the list price is not a resale price');
  assert.equal(parseSuruga({ title: 'A', href: '/product/detail/1', price: '品切れ 定価：￥9,680' }).price, null);
  assert.equal(parseSuruga(null), null);
  assert.equal(parseSuruga({ title: 'A', href: '/product/detail/1', price: '品切れ 定価：￥6,076 マケプレ ￥77,170 (1点の中古品)' }).price, null, 'a lone seller far above list price is ignored');
  const words = mandarakeWords('湊智花～うさぎさんVer.～ 「ロウきゅーぶ!SS」 1/7 PVC製塗装済み完成品', '1/7');
  assert.deepEqual(words, ['湊智花', 'うさぎさんver.', 'ロウきゅーぶ!ss', '1/7']);
  assert.equal(mandarakeWords('名前だけ 1/7', '1/7'), null, 'no series, no search');
  const listings = [{ title: 'プラム ロウきゅーぶ!SS 湊智花 うさぎさんVer. 1/7', href: '/order/detailPage/item?itemCode=11&ref=list', price: '6,000円 (税込 6,600円)', sold: true }, { title: 'プラム ロウきゅーぶ!SS 湊智花 うさぎさんVer. 1/7 箱痛み', href: '/order/detailPage/item?itemCode=12', price: '7,000円 (税込 7,700円)', sold: false }, { title: 'ロウきゅーぶ!SS 湊智花 うさぎさんVer. 1/700', href: '/order/detailPage/item?itemCode=14', price: '50円', sold: false }, { title: 'ロウきゅーぶ!SS 湊智花 白うさぎさん 1/7', href: '/order/detailPage/item?itemCode=13', price: '100円', sold: false }];
  assert.deepEqual(pickMandarake(listings, words), { price: 7700, stock: true, url: 'https://order.mandarake.co.jp/order/detailPage/item?itemCode=12' }, 'in stock first, tax included; another version or scale does not match');
  assert.equal(pickMandarake(listings, ['別人', '1/7']), null);
});

test('watch stats count episodes per week from AniList activity', () => {
  assert.equal(episodesIn('watched episode', '5'), 1);
  assert.equal(episodesIn('watched episode', '3 - 7'), 5);
  assert.equal(episodesIn('completed', null), 1);
  assert.equal(episodesIn('plans to watch', null), 0);
  const now = new Date(2026, 10, 12, 15).getTime(); // a Thursday
  assert.equal(new Date(weekStart(now)).getDay(), 1, 'weeks start on Monday');
  const at = (daysAgo) => Math.floor((now - daysAgo * 86400_000) / 1000);
  const media = (id, duration) => ({ id, title: { romaji: `Show ${id}` }, duration, coverImage: { large: '' } });
  const { weeks, recent } = summariseActivity([
    { createdAt: at(0), status: 'watched episode', progress: '2 - 3', media: media(1, 24) },
    { createdAt: at(1), status: 'completed', progress: null, media: media(2, 50) },
    { createdAt: at(8), status: 'watched episode', progress: '1', media: media(1, 24) },
    { createdAt: at(9), status: 'plans to watch', progress: null, media: media(3, 24) },
    { createdAt: at(400), status: 'watched episode', progress: '1', media: media(4, 24) },
    { createdAt: at(2), status: 'watched episode', progress: '1 - 1100', media: media(5, 24) }, // a bulk list edit
  ], now);
  assert.equal(weeks.length, 12);
  assert.deepEqual([weeks[11].episodes, weeks[11].minutes], [3, 98]);
  assert.equal(weeks[10].episodes, 1);
  assert.equal(weeks.reduce((n, w) => n + w.episodes, 0), 4, 'activity older than the chart is not counted');
  assert.equal(recent.length, 6); assert.equal(recent[0].title, 'Show 1');
});

test('only http(s) links are passed on to the page', () => {
  assert.equal(httpUrl('https://example.org/a?b=1'), 'https://example.org/a?b=1');
  assert.equal(httpUrl('http://example.org'), 'http://example.org');
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///c:/x', '', null, 'not a url']) assert.equal(httpUrl(bad), '', String(bad));
});

test('notes accept only their own fields and sort pinned first', async () => {
  const { cleanNote, sortNotes, LIMITS } = await import('../server/notes.js');
  assert.deepEqual(cleanNote({ title: '  Shopping\nlist ', body: 'a\r\nb', pinned: 1, id: 'x', updatedAt: 'y' }), { title: 'Shopping list', body: 'a\nb', pinned: true });
  assert.deepEqual(cleanNote({}), {});
  assert.throws(() => cleanNote({ body: 5 }), /text/);
  assert.throws(() => cleanNote({ body: 'x'.repeat(LIMITS.body + 1) }), /too long/);
  const list = sortNotes([{ id: 'a', pinned: false, updatedAt: '2026-01-03' }, { id: 'b', pinned: true, updatedAt: '2026-01-01' }, { id: 'c', pinned: false, updatedAt: '2026-01-05' }]);
  assert.deepEqual(list.map((n) => n.id), ['b', 'c', 'a']);
});

test('traffic thinning by zoom shows the same aircraft wherever the view is', async () => {
  const { thin } = await import('../server/traffic.js');
  const planes = []; let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 4000; i++) planes.push({ hex: `h${i}`, lat: 30 + rnd() * 30, lon: -20 + rnd() * 60 });
  const inBox = (b) => planes.filter((p) => p.lon >= b[0] && p.lon <= b[2] && p.lat >= b[1] && p.lat <= b[3]);
  const a = [-10, 35, 20, 55], b = [-4, 38, 26, 58]; // the second view is the first one dragged a little
  const shownA = new Set(thin(inBox(a), a, 9000, 4).map((p) => p.hex)), shownB = new Set(thin(inBox(b), b, 9000, 4).map((p) => p.hex));
  assert.ok(shownA.size < inBox(a).length, 'a wide view is thinned');
  for (const p of planes) if (p.lon >= -4 && p.lon <= 20 && p.lat >= 38 && p.lat <= 55) assert.equal(shownA.has(p.hex), shownB.has(p.hex), 'an aircraft in both views is shown in both or in neither');
  assert.equal(thin(inBox(a), a, 9000, 9).length, inBox(a).length, 'close in, nothing is dropped');
  assert.ok(thin(planes, [-20, 30, 40, 60], 300, 4).length <= 300, 'the limit still holds');
});

test('the firewall summary is trimmed to what the panel shows', async () => {
  const { shapeDashboard } = await import('../server/netguard.js');
  const s = shapeDashboard({ elevated: true, routine_open: 12, blocks: [{}], live: { rx_rate: 1000.6, tx_rate: 20, active: 5, processes: 3 }, protection: { defender: true, issues: [] },
    review: [{ id: 1, priority: 'routine', message: 'a', process: 'x.exe', remote_ip: '1.2.3.4', remote_port: 443, ts: 50, exe: 'C:\\secret\\x.exe', pid: 9 }, { id: 2, priority: 'now', message: 'b', process: 'y.exe', host: 'evil.example', ts: 10, last_ts: 20, count: 3 }, { id: 3, priority: 'now', acked: true }] });
  assert.deepEqual(s.counts, { now: 1, look: 1, routine: 12 });
  assert.deepEqual(s.review.map((a) => a.id), [2, 1], 'review-now first; acknowledged ones are left out');
  assert.equal(s.review[0].host, 'evil.example'); assert.equal(s.review[1].host, '1.2.3.4'); assert.equal(s.review[0].ts, 20);
  assert.ok(!('exe' in s.review[1]) && !('pid' in s.review[1]), 'paths and pids stay with netguard');
  assert.deepEqual(s.live, { down: 1001, up: 20, connections: 5, programs: 3 });
  assert.equal(s.protection.blocks, 1);
  assert.deepEqual(shapeDashboard(null).counts, { now: 0, look: 0, routine: 0 });
});

test('repository risk is scoped by full repository name and retains incomplete scan status', async () => {
  const { shapeRepositoryRisk } = await import('../server/netguard.js');
  const scan = { enabled: true, running: true, total: 3, scanned: 1, repositories: [
    { name: 'one/app', status: 'partial', findings: [{ severity: 'unknown' }, { severity: 'critical' }] },
    { name: 'two/app', status: 'unavailable', findings: [{ severity: 'MODERATE', exploited: true }] },
    { name: 'one/clean', status: 'checked', findings: [] },
  ] };
  const risk = shapeRepositoryRisk(scan);
  assert.equal(risk.state, 'scanning');
  assert.equal(risk.gaps, 2);
  assert.deepEqual(risk.affected, [
    { name: 'two/app', findings: 1, highest: 'medium', exploited: 1, stale: true },
    { name: 'one/app', findings: 2, highest: 'critical', exploited: 0, stale: false },
  ]);
  assert.deepEqual(shapeRepositoryRisk({ ...scan, enabled: false }), { state: 'disabled' });
  assert.equal(shapeRepositoryRisk({ ...scan, error: 'failed' }).state, 'error');
  assert.equal(shapeRepositoryRisk(null).state, 'unavailable');
});

test('seen ids survive a rewrite and later appends', async () => {
  const { readSeen, writeSeen } = await import('../server/seen.js');
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nm-seen-')), 'seen.txt');
  const seen = new Map();
  for (let i = 0; i < 45_000; i++) seen.set(`id-${i}`, 1_700_000_000_000 + i);
  seen.set('id with spaces é', 1_700_000_000_123);
  writeSeen(file, seen);
  fs.appendFileSync(file, `late ${(1_700_000_999_999).toString(36)}\nid-7 ${(1_800_000_000_000).toString(36)}\nbroken line\n`);
  const back = new Map();
  assert.equal(readSeen(file, back), true);
  assert.equal(back.size, seen.size + 1);
  assert.equal(back.get('id-44999'), 1_700_000_044_999);
  assert.equal(back.get('id with spaces é'), 1_700_000_000_123);
  assert.equal(back.get('late'), 1_700_000_999_999);
  assert.equal(back.get('id-7'), 1_800_000_000_000, 'a later line wins');
  assert.equal(readSeen(path.join(path.dirname(file), 'missing.txt'), new Map()), false);
});

test('the compact seen table agrees with a Map, drops expired ids, and the file is compacted without them', async () => {
  const { SeenSet, readSeen, writeSeen, compactSeenFile } = await import('../server/seen.js');
  const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), crypto = await import('node:crypto');
  const id = (i) => crypto.createHash('sha1').update(String(i)).digest('hex');
  const base = 1_700_000_000_000, n = 150_000;
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nm-seen-')), 'seen.txt');
  const map = new Map();
  for (let i = 0; i < n; i++) map.set(id(i), base + i * 1000);
  map.set('not a hash id', base + 5000);
  writeSeen(file, map);
  const set = new SeenSet();
  assert.equal(readSeen(file, set), true);
  assert.equal(set.size, map.size);
  for (let i = 0; i < n; i += 37) assert.equal(set.get(id(i)), base + i * 1000);
  assert.ok(set.has('not a hash id'));
  for (let i = n; i < n + 5000; i++) assert.equal(set.has(id(i)), false);
  set.set(id(3), base + 900_000_000); // an id seen again keeps one entry
  assert.equal(set.size, map.size);
  assert.equal(set.get(id(3)), base + 900_000_000);
  // Everything before the half-way point expires (id 3 was refreshed and stays; the odd id is old and goes).
  const cutoff = base + (n / 2) * 1000;
  assert.equal(set.prune(cutoff), n / 2);
  assert.equal(set.size, n / 2 + 1);
  assert.equal(set.has(id(10)), false);
  assert.ok(set.has(id(3)) && set.has(id(n / 2)) && set.has(id(n - 1)));
  assert.equal(set.prune(cutoff), 0);
  fs.appendFileSync(file, 'broken line\n');
  compactSeenFile(file, cutoff);
  const back = new SeenSet();
  readSeen(file, back);
  assert.equal(back.size, n / 2);
  assert.ok(back.has(id(n / 2)) && !back.has(id(n / 2 - 1)));
  compactSeenFile(path.join(path.dirname(file), 'fresh.txt'), cutoff);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), 'fresh.txt'), 'utf8'), '');
});

