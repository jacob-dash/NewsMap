// Pins found wrong on the live map on 2026-12-24: the place name was right, its coordinates were not.
import test from 'node:test';
import assert from 'node:assert/strict';
const { refine, multiPlace, hitCache } = await import('../server/geocode.js');
const { config } = await import('../server/config.js');
const { deskLocation, sameCountry } = await import('../server/triage.js');
config.sphere.enabled = true;

const known = (place, cc, lat, lon, display, type = 'city') => hitCache(place, cc, { lat, lon, display, type });
const event = (place, cc, lat, lon, precision = 'city', over = {}) => ({ headline: '', summary: '', place, countryCode: cc, country: cc, lat, lon, precision, ...over });

test('"town, region, country" is one place, a list of towns is several', () => {
  assert.equal(multiPlace('Siuna, Matagalpa, Nicaragua', 'NI'), false);
  assert.equal(multiPlace('Taiz, Taiz Governorate, Yemen', 'YE'), false);
  assert.equal(multiPlace('Washington, District of Columbia, USA', 'US'), false);
  assert.equal(multiPlace('Sumy, Cherkasy, Odesa, Chuhuiv', 'UA'), true);
  assert.equal(multiPlace('Sumy, Cherkasy, Odesa', 'UA'), true);
  assert.equal(multiPlace('Bryansk & Rostov Regions, Russia', 'RU'), true);
});

test('a full address is looked up', async () => {
  for (const q of ['Siuna, Matagalpa, Nicaragua', 'Siuna, Matagalpa']) hitCache(q, 'NI', null); // Siuna is in another region
  known('Siuna', 'NI', 13.73, -84.78, 'Siuna, North Caribbean Coast, Nicaragua', 'town');
  const p = await refine(event('Siuna, Matagalpa, Nicaragua', 'NI', 12.3, -86.3));
  assert.deepEqual([p.lat, p.lon], [13.73, -84.78]);
});

test('a big city the model put far away goes to its real place', async () => {
  known('Astana', 'KZ', 51.17, 71.43, 'Astana, Kazakhstan', 'administrative');
  known('Astana, Kazakhstan', 'KZ', 51.17, 71.43, 'Astana, Kazakhstan', 'administrative');
  const p = await refine(event('Astana, Kazakhstan', 'KZ', 51.2, 51.1));
  assert.equal(p?.lon, 71.43);
});

test('a village with a common name far from the model\'s guess is still not believed', async () => {
  known('Ivanovka', 'RU', 52, 128, 'Ivanovka, Amur Oblast, Russia', 'village');
  assert.equal(await refine(event('Ivanovka', 'RU', 51, 39)), null);
});

test('"Northern Taiz" far outside Taiz goes to Taiz; near it, it stays', async () => {
  hitCache('Northern Taiz', 'YE', null);
  hitCache('Taiz', 'YE', { lat: 13.58, lon: 44.02, display: 'Taiz, Yemen', type: 'administrative', km: 110 });
  const p = await refine(event('Northern Taiz, Yemen', 'YE', 16.8, 44.1, 'region'));
  assert.equal(p?.lat, 13.58);
  assert.equal(await refine(event('Northern Taiz, Yemen', 'YE', 13.8, 44.1, 'region')), null);
});

test('a name that only starts with a direction is looked up whole', async () => {
  hitCache('North Waziristan', 'PK', { lat: 32.95, lon: 70.1, display: 'North Waziristan District, Khyber Pakhtunkhwa, Pakistan', type: 'administrative', km: 70 });
  const p = await refine(event('North Waziristan, Pakistan', 'PK', 34.2, 72.5));
  assert.equal(p?.lat, 32.95);
});

test('a pin in a country the story does not name, while it names another, is left for the locate pass', () => {
  const loc = (name, country, precision = 'region') => ({ name, country, lat: 1, lon: 1, precision });
  const say = (headline, l) => deskLocation({ title: headline }, { headline, summary: '', score: 80, location: l });
  assert.equal(say('Deadly landslide in Peru kills 31', loc('Eastern Bolivia, Bolivia', 'BO')).precision, 'none');
  assert.equal(say('Russia uses Belarus airspace to strike Ukraine', loc('Northern Taiz, Yemen', 'YE')).precision, 'none');
  assert.equal(say('UN votes on Gaza', loc('New York', 'US', 'city')).name, 'New York');
  assert.equal(say('Suicide bombing kills 27 at funeral in Pakistan', loc('Peshawar', 'PK', 'city')).name, 'Peshawar');
});

test('a report about another country does not join an event', () => {
  const damascus = { headline: 'Vehicular blast kills 3 in Damascus', summary: '', place: 'Damascus, Syria', countryCode: 'SY' };
  assert.equal(sameCountry('Suicide bombing kills 27 at funeral in Pakistan', damascus), false);
  assert.equal(sameCountry('Syria: car bomb in Damascus', damascus), true);
  assert.equal(sameCountry('Car bomb kills three', damascus), true);
  assert.equal(sameCountry('Two workers from Mexico die in Texas construction collapse', { headline: 'Warehouse collapse kills three', summary: '', place: 'Houston', countryCode: 'US' }), true);
  assert.equal(sameCountry('Israel blamed for Damascus blast', damascus), true);
  const talks = { headline: 'US and China extend trade truce', summary: '', place: 'Shenzhen', countryCode: 'CN' };
  assert.equal(sameCountry('Trump signs export curbs in Washington', talks), true);
});
