import { Hono } from 'hono';
import type { Env } from './types';
import { isPrivateHost } from './url';
import { bumpLimit } from './limits';

// favicon 代理：前端列表不再直连 google.com/s2/favicons（避免把用户收藏的域名
// 泄露给第三方），统一走本端点回源并落 D1 缓存。
//
// 为什么不要求 Authorization：<img> 标签带不了自定义请求头。该端点只代理公开的
// favicon 数据，用「同源校验 + 回源限流 + D1 负缓存」控制滥用面。

const CACHE_TTL = 30 * 24 * 3600; // 服务端缓存有效期（秒）
const NEGATIVE_TTL = 24 * 3600; // 拉取失败的负缓存有效期，避免反复回源
const FETCH_TIMEOUT = 5000;
const MAX_FAVICON_BYTES = 256 * 1024;
const MISS_RATE_LIMIT = 30; // 每分钟最多回源次数
const MISS_RATE_WINDOW = 60;

// 域名形态校验：仅放行纯 hostname（拒绝端口 / IPv6 / 路径等），并排除内网保留地址
function normalizeFaviconHost(raw: string): string {
  let h = raw.trim().toLowerCase().replace(/\.+$/, '');
  if (h.startsWith('[')) return '';
  if (h.includes(':') || h.includes('/') || h.includes('?') || h.includes('#')) return '';
  if (h.startsWith('www.')) {
    const rest = h.slice(4);
    if (rest.includes('.')) h = rest;
  }
  if (!h || h.length > 253) return '';
  // 逐标签校验（字母数字连字符，不以连字符开头/结尾）；含点的合法域名才回源
  const labels = h.split('.');
  if (labels.length < 2) return '';
  for (const label of labels) {
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i.test(label)) return '';
  }
  return h;
}

export const faviconRoutes = new Hono<{ Bindings: Env }>();

faviconRoutes.get('/', async (c) => {
  const host = normalizeFaviconHost(c.req.query('domain') || '');
  if (!host || isPrivateHost(host)) return c.json({ error: '域名不合法' }, 400);

  const now = Math.floor(Date.now() / 1000);
  type CacheRow = { png: ArrayBuffer | null; mime: string; fetched_at: number };
  const hit = await c.env.DB.prepare('SELECT png, mime, fetched_at FROM favicon_cache WHERE host = ?1')
    .bind(host)
    .first<CacheRow>();
  const fresh = hit && now - hit.fetched_at < (hit.mime ? CACHE_TTL : NEGATIVE_TTL);
  if (fresh && hit) {
    const body = hit.png;
    if (hit.mime && body && byteLength(body) > 0) {
      return new Response(body, {
        headers: {
          'Content-Type': hit.mime,
          'Cache-Control': 'public, max-age=604800',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
    // 负缓存：短时间内已知拉取失败，直接 404（前端回退字母底色）
    return c.json({ error: 'favicon 不可用' }, 404);
  }

  // 回源限流：只有缓存未命中才消耗额度
  const ip = c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() || 'unknown';
  const limited = await bumpLimit(c.env, `fav:${ip}`, MISS_RATE_LIMIT, MISS_RATE_WINDOW);
  if (limited.exceeded) return c.json({ error: '请求过于频繁，请稍后再试' }, 429);

  let buf: ArrayBuffer | null = null;
  let mime = '';
  try {
    const res = await fetch(`https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(host)}`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; LinkSaver/1.0)' },
    });
    if (res.ok) {
      const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const raw = await res.arrayBuffer();
      if (ct.startsWith('image/') && raw.byteLength > 0 && raw.byteLength <= MAX_FAVICON_BYTES) {
        buf = raw;
        mime = ct;
      }
    }
  } catch {
    /* 网络失败按负缓存处理 */
  }

  // 同步回写缓存（含负缓存），强一致读保证同域名的并发请求不会重复回源
  await c.env.DB.prepare(
    `INSERT INTO favicon_cache (host, png, mime, fetched_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(host) DO UPDATE SET png = excluded.png, mime = excluded.mime, fetched_at = excluded.fetched_at`,
  )
    .bind(host, buf ?? new ArrayBuffer(0), mime, now)
    .run();

  if (!buf) return c.json({ error: 'favicon 不可用' }, 404);
  return new Response(buf, {
    headers: {
      'Content-Type': mime,
      'Cache-Control': 'public, max-age=604800',
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

function byteLength(body: ArrayBuffer): number {
  return body.byteLength;
}
