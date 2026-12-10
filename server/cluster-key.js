// The cluster's key. Pods in the k3s cluster reach this server through hostlink (an ssh tunnel), so their connections
// arrive from loopback like a program on this PC. They used to count as "this PC" (auth.js thisPc) for that reason,
// which made every pod, the internet-facing ones included, the owner here. Now hostlink ends on ports of its own
// (config.cluster), where nothing is this PC, and the two callers that need more than a visitor gets (the anime site
// for the AniList routes, the gateway's API connectors for /api/status) send this key:
//   - as "X-NewsMap-Cluster: <key>", straight to the cluster node port (never through the edge, which drops the header);
//   - good for /api/anime/* and for reading the status, events, archive and brief (auth.js clusterOwner). Not notes,
//     clipboard, desktop, admin or the vault.
// The key is data/cluster.key (made at startup, readable by this Windows account only); the pods get it as the secret
// newsmap-cluster (sphere-server/k8s/scripts/sync-newsmap-cluster-key.sh). Deleting the file revokes it at once.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { config } from './config.js';

export const CLUSTER_HEADER = 'x-newsmap-cluster';
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
let cached = { mtimeMs: -1, hash: null };

export function ensureClusterKey() {
  const file = config.cluster.keyFile;
  if (!config.cluster.port || fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${crypto.randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
  // On Windows the mode above does nothing: drop the inherited permissions and keep this account, SYSTEM and Administrators.
  if (process.platform === 'win32' && process.env.USERNAME) {
    execFile('icacls', [file, '/inheritance:r', '/grant:r', `${process.env.USERNAME}:(R,W)`, '*S-1-5-18:(R)', '*S-1-5-32-544:(F)'], { windowsHide: true }, (e) => { if (e) console.warn(`[cluster] could not restrict ${file}: ${e.message}`); });
  }
  console.log('[cluster] made a new cluster key (data/cluster.key); sync it to the pods');
}

// The key's hash, read again only when the file changes; null when there is none.
function keyHash() {
  try {
    const st = fs.statSync(config.cluster.keyFile);
    if (st.mtimeMs !== cached.mtimeMs) {
      const k = fs.readFileSync(config.cluster.keyFile, 'utf8').trim();
      cached = { mtimeMs: st.mtimeMs, hash: /^[a-f0-9]{64}$/.test(k) ? sha(k) : null };
    }
    return cached.hash;
  } catch { cached = { mtimeMs: -1, hash: null }; return null; }
}

// True for a request carrying the cluster's key.
export function clusterKeyOk(req) {
  const got = String(req.headers?.[CLUSTER_HEADER] || '').trim();
  if (!/^[a-f0-9]{64}$/.test(got)) return false;
  const want = keyHash();
  return Boolean(want) && crypto.timingSafeEqual(sha(got), want);
}
