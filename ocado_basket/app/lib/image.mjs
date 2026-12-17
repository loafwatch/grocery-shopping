// Ocado now sends a product's image as an object rather than a path, which
// upstream turns into "https://www.ocado.com[object Object]".

const BASE_URL = 'https://www.ocado.com';
const KEYS = ['src', 'url', 'path', 'imageUrl', 'href', 'original', 'large', 'medium', 'small'];

function pick(v, depth = 0) {
  if (typeof v === 'string') return v.trim() || undefined;
  if (!v || typeof v !== 'object' || depth > 3) return undefined;
  if (Array.isArray(v)) {
    for (const item of v) { const s = pick(item, depth + 1); if (s) return s; }
    return undefined;
  }
  for (const k of KEYS) { const s = pick(v[k], depth + 1); if (s) return s; }
  for (const val of Object.values(v)) {
    if (typeof val === 'string' && /^(https?:)?\/\//.test(val)) return val;
    if (typeof val === 'string' && val.startsWith('/') && /\.(jpe?g|png|webp|gif)|image/i.test(val)) return val;
  }
  for (const val of Object.values(v)) {
    if (val && typeof val === 'object') { const s = pick(val, depth + 1); if (s) return s; }
  }
  return undefined;
}

export function resolveImage(image) {
  const s = pick(image);
  if (!s) return undefined;
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('/')) return `${BASE_URL}${s}`;
  return undefined;
}
