export function parseShipImageUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const input = rawUrl.trim();
  // Check before URL parsing, which removes literal and percent-encoded dot segments.
  const rawPath = /^https:\/\/[^/?#\\\t\r\n]+(\/[^?#\\\t\r\n]*)(?:[?#]|$)/i.exec(input)?.[1];
  if (!rawPath || rawPath.replace(/%2e/gi, '.').includes('..')) return null;

  let url;
  try { url = new URL(input); } catch { return null; }
  if (url.protocol !== 'https:' || !/^[a-z\d.-]+\.(?:wgcdn\.co|wargaming\.net)$/i.test(url.hostname)
    || url.username || url.password || url.search || url.port
    || !/^\/(?:icons|wows)\//.test(url.pathname) || !/\.(?:png|jpe?g|webp)$/i.test(url.pathname)) {
    return null;
  }
  url.hash = '';
  return url;
}
