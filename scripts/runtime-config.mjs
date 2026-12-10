// Prints the gateway settings for scripts/run-server.ps1 (the fallback supervisor). The server computes the same
// values itself when it runs Anubis (server/anubis.js, NM_GATEWAY=self), so both always agree.
import { gatewaySettings } from '../server/anubis.js';
console.log(JSON.stringify(gatewaySettings()));
