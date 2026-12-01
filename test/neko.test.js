import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { nekoUrl, findLibreWolf } from '../server/neko.js';

test('nekoUrl builds series, watch and search addresses and nothing else', () => {
  assert.equal(nekoUrl({ id: 180136 }), 'https://beta.0neko.cc/series/180136');
  assert.equal(nekoUrl({ id: 180136, episode: 19 }), 'https://beta.0neko.cc/watch/180136/19');
  assert.equal(nekoUrl({ id: 180136, episode: NaN }), 'https://beta.0neko.cc/series/180136');
  assert.equal(nekoUrl({ id: NaN, title: 'Frieren & co' }), 'https://beta.0neko.cc/search?q=Frieren%20%26%20co');
  assert.equal(nekoUrl({ id: -1, title: '' }), null);
  assert.equal(nekoUrl(), null);
});

test('findLibreWolf prefers LIBREWOLF_PATH, then the usual install folders', () => {
  const pf = path.join('C:', 'Program Files'), usual = path.join(pf, 'LibreWolf', 'librewolf.exe');
  assert.equal(findLibreWolf({ ProgramFiles: pf }, (p) => p === usual), usual);
  assert.equal(findLibreWolf({ ProgramFiles: pf, LIBREWOLF_PATH: 'D:\\lw\\librewolf.exe' }, () => true), 'D:\\lw\\librewolf.exe');
  assert.equal(findLibreWolf({ ProgramFiles: pf }, () => false), null);
});
