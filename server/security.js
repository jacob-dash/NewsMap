import crypto from 'node:crypto';
import sharp from 'sharp';
import { config } from './config.js';

const buckets = new Map();
export function allowAttempt(key, limit, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.until <= now) {
    if (buckets.size >= 5000) { for (const [k, v] of buckets) if (v.until <= now) buckets.delete(k); }
    if (buckets.size >= 5000) return false;
    b = { n: 0, until: now + windowMs }; buckets.set(key, b);
  }
  return ++b.n <= limit;
}
export function rateLimit(scope, limit = 30, windowMs = 60_000) {
  return (req, res, next) => {
    if (!allowAttempt(`${scope}:${req.ip}`, limit, windowMs)) return res.set('Retry-After', String(Math.ceil(windowMs / 1000))).status(429).json({ error: 'Too many requests. Try again later.' });
    next();
  };
}
export function securityHeaders(req, res, next) {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()' });
  // Only the hosts the page really uses: Leaflet from cdnjs, map tiles from ArcGIS, cover art from AniList.
  // http://ipc.localhost is the desktop shell's own bridge. A new image or API host must be added here.
  res.set('Content-Security-Policy', "default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; font-src 'self' data:; img-src 'self' data: blob: https://server.arcgisonline.com https://*.anilist.co https://cdnjs.cloudflare.com; connect-src 'self' https://cdnjs.cloudflare.com http://ipc.localhost; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
  if (config.publicUrl.startsWith('https://')) res.set('Strict-Transport-Security', 'max-age=31536000');
  if (/^\/(api|auth|admin)/.test(req.path)) res.set('Cache-Control', 'no-store');
  next();
}
export function sameOrigin(req, res, next) {
  // Block cross-site writes and DNS-rebinding, including requests with no Origin header.
  const expected = new URL(config.publicUrl);
  if (req.headers.host !== expected.host) return res.status(403).json({ error: 'Unrecognized host' });
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    if (req.headers['sec-fetch-site'] === 'cross-site' || (req.headers.origin && req.headers.origin !== expected.origin)) return res.status(403).json({ error: 'Cross-site request refused' });
    if (req.method !== 'DELETE' && !req.is('application/json')) return res.status(415).json({ error: 'JSON required' });
  }
  next();
}

const challenges = new Map();
export async function captcha(req, res) {
  if (!allowAttempt('captcha-global', 120, 60_000)) return res.status(429).json({ error: 'Verification busy. Try again later.' });
  const now = Date.now();
  for (const [id, c] of challenges) if (c.expires <= now) challenges.delete(id);
  if (challenges.size >= 1000) return res.status(429).json({ error: 'Try again later' });
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const answer = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  const id = crypto.randomBytes(24).toString('hex');
  challenges.set(id, { answer, ip: req.ip, expires: now + 5 * 60_000 });
  const glyphs = [...answer].map((c, i) => `<text x="${20 + i * 27}" y="${35 + crypto.randomInt(10)}" transform="rotate(${crypto.randomInt(-15, 16)} ${20 + i * 27} 35)" font-size="28" font-family="monospace" fill="#eee">${c}</text>`).join('');
  const lines = Array.from({ length: 7 }, () => `<path d="M0 ${crypto.randomInt(60)}L200 ${crypto.randomInt(60)}" stroke="#777" opacity=".5"/>`).join('');
  const png = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60"><rect width="200" height="60" fill="#252421"/>${glyphs}${lines}</svg>`)).png().toBuffer();
  res.json({ id, image: `data:image/png;base64,${png.toString('base64')}` });
}
export function verifyCaptcha(req) {
  const id = req.body?.captchaId, c = challenges.get(id);
  challenges.delete(id); // single use, including failed answers
  return Boolean(c && c.ip === req.ip && c.expires > Date.now() && typeof req.body?.captchaAnswer === 'string' && req.body.captchaAnswer.trim().toUpperCase() === c.answer);
}
