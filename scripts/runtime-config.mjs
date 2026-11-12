import { config } from '../server/config.js';
const url = new URL(config.publicUrl);
console.log(JSON.stringify({ port: config.port, host: config.bindHost, publicPort: Number(url.port) || (url.protocol === 'https:' ? 443 : 80), publicHost: url.host, secure: url.protocol === 'https:', anubis: config.anubisEnabled }));
