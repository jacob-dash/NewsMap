// Prints the vault engine's gate secret (VAULT_GATE_SECRET), derived from NewsMap's SESSION_SECRET exactly as
// config.js does, for a vault engine that runs as a service of its own (Linux) instead of being started by NewsMap.
//   SESSION_SECRET=... node scripts/vault-gate-secret.mjs        (or with SESSION_SECRET in .env / the environment)
import 'dotenv/config';
import crypto from 'node:crypto';

const secret = (process.env.SESSION_SECRET || '').trim();
if (!secret) { console.error('SESSION_SECRET is not set'); process.exit(1); }
console.log(crypto.createHmac('sha256', secret).update('doujinvault-gate').digest('hex'));
