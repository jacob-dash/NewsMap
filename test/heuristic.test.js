import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heuristicTriage, isAlertChatter, looksLikeJunk } from '../server/heuristic.js';

test('alert chatter is recognised in Ukrainian, Russian, English and Hebrew', () => {
  for (const s of [
    'Повітряна тривога в Київській області', 'Відбій тривоги', 'Загроза застосування балістики', 'БпЛА курсом на Харків',
    'Воздушная тревога в Белгороде', 'Отбой тревоги', 'Air raid alert in Kyiv region', 'Drones heading toward Odesa',
    'Sirens sound across northern Israel', 'All clear given in Haifa', 'צבע אדום באשקלון',
  ]) assert.ok(isAlertChatter(s), s);
});

test('real incidents are not alert chatter', () => {
  for (const s of [
    'Russian missile strike kills 12 in Kharkiv apartment block', 'Explosions heard in Kyiv after drone attack',
    'Drone hits oil depot in Bryansk, fire reported', 'Ракетний удар по Одесі: загинули троє', 'Iran launches missiles at Israel, several wounded',
  ]) assert.equal(isAlertChatter(s), false, s);
});

test('junk headlines (sport, launches, show business) are flagged, incidents are not', () => {
  for (const s of ['Winnipeg lineman wins CFL award', 'Man City line-up vs Dortmund confirmed', 'Apple launches new iPhone', 'Striker signs with Marseille']) assert.ok(looksLikeJunk(s), s);
  for (const s of ['Stadium roof collapse kills 3 in Lagos', 'Truck bomb hits police station in Patía', 'Riot after derby leaves 40 injured', 'Coach bus crash kills 21 in British Columbia']) assert.equal(looksLikeJunk(s), false, s);
});

test('keyword triage scores an attack above a feature and places it', () => {
  const a = heuristicTriage({ title: 'Airstrike kills 20 in Gaza City', text: '' });
  const b = heuristicTriage({ title: 'Review: the best new cafes in Lisbon', text: '' });
  assert.ok(a.score > b.score);
  assert.equal(a.category, 'conflict');
  assert.ok(a.newsworthy);
  assert.equal(b.newsworthy, false);
  assert.equal(a.location.precision !== 'none', true);
});

test('multilingual stems reach the prefilter', () => {
  const es = heuristicTriage({ title: 'Explosión en Bogotá deja cinco muertos', text: '' });
  const zh = heuristicTriage({ title: '四川地震造成多人死亡', text: '' });
  assert.ok(es.score >= 30, `es ${es.score}`);
  assert.ok(zh.score >= 30, `zh ${zh.score}`);
});
