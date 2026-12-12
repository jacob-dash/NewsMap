import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupEvents, trimBullets } from '../server/digest.js';

let n = 0;
const ev = (countryCode, category, severity, headline, extra = {}) => ({
  id: `e${++n}`, countryCode, category, severity, headline, summary: '', place: '', lastUpdate: new Date(Date.now() - n * 60_000).toISOString(),
  sourceCount: 2, sources: [], updates: [], status: 'new', ...extra,
});
const labels = (groups) => groups.map((g) => g.label);

test('brief groups one country into one group, and a war across borders into one', () => {
  const groups = groupEvents([
    ev('UA', 'conflict', 5, 'Russian strike on Kharkiv bus station kills six'),
    ev('RU', 'conflict', 4, 'Russia says it shot down 227 drones over its regions'),
    ev('RU', 'accident', 5, 'Coal mine disaster in Novokuznetsk kills 67 miners'),
    ev('PL', 'conflict', 4, 'Explosion in Warsaw as missiles cross the border'),
    ev('PL', 'politics', 3, 'Polish parliament passes the budget'),
    ev('MM', 'conflict', 4, 'Army airstrikes hit a wedding in Sagaing'),
    ev('MM', 'conflict', 4, 'Opposition says army bombardment killed 45 in Sinbaungwe'),
  ]);
  assert.deepEqual(labels(groups), ['Russia–Ukraine war', 'Myanmar', 'Poland']);
  assert.equal(groups[0].events.length, 4); // Ukraine, Russia (war and the mine), Poland's war news
  assert.equal(groups[2].events[0].headline, 'Polish parliament passes the budget'); // Poland's own news stays apart
});

test('brief joins one story reported from several countries, but not unrelated tolls', () => {
  const groups = groupEvents([
    ev('SN', 'disaster', 5, 'Senegal migrant boat disaster death toll rises to 224'),
    ev('MR', 'disaster', 5, 'Senegal estimates 224 dead after migrant boat sinks off Mauritania'),
    ev('ES', 'disaster', 5, 'Migrant boat capsizes off Canary Islands, 224 dead'),
    ev('BR', 'disaster', 5, 'Dam collapse in Brazil kills 100'),
    ev('NP', 'disaster', 5, 'Nepal flood death toll passes 100'),
  ]);
  assert.equal(groups.length, 3);
  assert.match(groups[0].label, /Senegal/); assert.match(groups[0].label, /Spain/);
  assert.equal(groups[0].events.length, 3);
});

test('brief folds an event with no place into the group it belongs to', () => {
  const groups = groupEvents([
    ev('UA', 'conflict', 5, 'Russian strike on school shelter kills 72'),
    ev('CD', 'health', 5, 'Ebola deaths surpass 6,000 in DR Congo'),
    ev('', 'health', 5, 'Ebola outbreak kills at least 100 people'),
    ev('JP', 'disaster', 5, 'Kumamoto earthquake damage tops 100,000 homes'),
  ]);
  assert.deepEqual(labels(groups).sort(), ['DR Congo', 'Japan', 'Russia–Ukraine war']);
  assert.equal(groups.find((g) => g.label === 'DR Congo').events.length, 2); // not the war group, despite "kills"
});

test('brief keeps at most 12 groups, most serious first', () => {
  const codes = ['FR', 'DE', 'IT', 'GB', 'CA', 'MX', 'AR', 'CL', 'PE', 'KE', 'TZ', 'UG', 'GH', 'NO'];
  const groups = groupEvents(codes.map((cc, i) => ev(cc, 'politics', i === 13 ? 5 : 3, `Story ${cc}`)));
  assert.equal(groups.length, 12);
  assert.equal(groups[0].label, 'Norway');
});

test('brief output is cut to one bullet per group, and bare bold lines become bullets', () => {
  const text = 'Opening line.\n\n**A** one\n**B** two\n- **C** three\n- **D** four';
  assert.equal(trimBullets(text, 3), 'Opening line.\n\n- **A** one\n- **B** two\n- **C** three');
  assert.equal(trimBullets('Opening.\n- **A** x\n- **B** y', 5), 'Opening.\n- **A** x\n- **B** y');
});

// The open brief panel's timer may spend a model call only on an old brief, and only once per autoHours.
test('brief auto-refresh: only an old brief, never more than one try per interval, off at 0', async () => {
  const { autoDue } = await import('../server/digest.js');
  const now = Date.parse('2026-12-12T18:00:00Z'), h = 3600_000;
  const at = (hoursAgo) => new Date(now - hoursAgo * h).toISOString();
  assert.equal(autoDue({ at: at(3.1), autoHours: 3, now }), true);
  assert.equal(autoDue({ at: at(2.9), autoHours: 3, now }), false, 'a recent brief is left alone');
  assert.equal(autoDue({ at: at(9), autoHours: 3, lastAuto: now - 1 * h, now }), false, 'a try that failed an hour ago is not repeated yet');
  assert.equal(autoDue({ at: at(9), autoHours: 3, lastAuto: now - 3 * h, now }), true);
  assert.equal(autoDue({ at: at(9), autoHours: 0, now }), false, 'DIGEST_AUTO_HOURS=0 turns it off');
  assert.equal(autoDue({ at: undefined, autoHours: 3, now }), false, 'the first brief of all is the daily job\'s, not the timer\'s');
});
