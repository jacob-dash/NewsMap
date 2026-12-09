// A lock file two processes cannot both take: created with "create only if missing" (flag wx), holding the taker's
// process id. Reading "no file" and then writing one is not a lock: two starters at the same moment both read "no
// file". A file left by a process that is gone is replaced; so is one older than staleMs (when given), because
// Windows hands a dead program's process id to the next one, so "that id is running" alone proves nothing.
import fs from 'node:fs';

export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// True when this process now holds `file`. Never waits: false means somebody else holds it.
export function takeLock(file, { staleMs = 0 } = {}) {
  const mine = String(process.pid), steal = `${file}.steal`;
  // What a leftover lock holds, false for one that is held, null when there is none.
  const leftover = () => {
    let seen, age;
    try { seen = fs.readFileSync(file, 'utf8').trim(); age = Date.now() - fs.statSync(file).mtimeMs; } catch { return null; }
    const pid = Number(seen);
    // A file with nothing in it yet is being written by its taker, unless it has been like that for seconds.
    return (Number.isInteger(pid) && pid > 0 ? alive(pid) && !(staleMs && age > staleMs) : age < 2000) ? false : seen;
  };
  for (let turn = 0; turn < 4; turn++) {
    try { fs.writeFileSync(file, mine, { flag: 'wx' }); return true; }
    catch (e) {
      // Windows refuses for a moment while a lock just removed is still open in another process: look again.
      if (['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) continue;
      if (e.code !== 'EEXIST') throw e;
    }
    const seen = leftover();
    if (seen === false) return false;
    if (seen === null) continue;   // let go of meanwhile
    // Left over. Only one process at a time may remove a leftover (whoever creates <file>.steal), and it looks once
    // more first: of several that saw the same leftover, the later ones would otherwise remove the new lock of the
    // first.
    try { fs.writeFileSync(steal, mine, { flag: 'wx' }); }
    catch {
      // Somebody else is replacing it right now and gets it; a .steal left by a crash is cleared after 10 s.
      try { if (Date.now() - fs.statSync(steal).mtimeMs > 10_000) fs.unlinkSync(steal); } catch { /* gone already */ }
      return false;
    }
    try {
      const still = leftover();
      if (still === false) return false;
      if (still !== null) fs.unlinkSync(file);
    } finally { try { fs.unlinkSync(steal); } catch { /* gone already */ } }
  }
  return false;
}
// Lets go of a lock this process holds (and of no one else's).
export function dropLock(file) {
  try { if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.unlinkSync(file); } catch { /* not there */ }
}
