import { config } from '../server/config.js';
const url = new URL(config.publicUrl);
const publicPort = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
// Where the gateway's browser check may send a visitor back to: the public address, the same port on 127.0.0.1
// (as local as localhost), and any PUBLIC_HOSTS. Anubis 1.28 cannot parse "127.0.0.1:3000" and stops at startup, so
// the address is written with a one-character wildcard in place of the colon. "*" would also match
// "127.0.0.1.evil.example:3000" and make the gateway an open redirect; "?" matches the colon and nothing longer.
const local = ['localhost', '127.0.0.1'].includes(url.hostname) ? [`127.0.0.1?${publicPort}`] : [];
const redirectDomains = [...new Set([url.host, ...local, ...config.publicHosts])].join(',');
// The gateway's cookie is Secure when the site is served over HTTPS anywhere: PUBLIC_URL itself, or PUBLIC_HOSTS (a
// tunnel, always https) in front of a loopback PUBLIC_URL. Browsers accept Secure cookies on http://localhost and
// http://127.0.0.1, so local use keeps working.
const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
const secure = url.protocol === 'https:' || (loopback && config.publicHosts.length > 0);
// With the gateway on, the public port belongs to the edge (server/edge.js), which hands requests to Anubis on its own
// loopback port (ANUBIS_PORT, default 3002).
const anubisPort = Number(process.env.ANUBIS_PORT) || 3002;
if ([publicPort, config.port].includes(anubisPort)) throw new Error('ANUBIS_PORT must differ from PORT and the PUBLIC_URL port');
console.log(JSON.stringify({ port: config.port, host: config.bindHost, publicPort, anubisPort, publicHost: url.host, redirectDomains, secure, anubis: config.anubisEnabled }));
