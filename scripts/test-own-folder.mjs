// Loaded into every test file's process by scripts/test.mjs, before anything of the app: the files run side by side, and
// in one shared folder two of them wrote the same data/nova.pid and failed each other now and then (2026-12-25).
import fs from 'node:fs';
import path from 'node:path';

process.chdir(fs.mkdtempSync(path.join(process.cwd(), 'file-')));
