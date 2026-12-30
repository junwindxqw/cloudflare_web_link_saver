import { Hono } from 'hono';
import type { Env } from './types';
import { fetchPublicUrl, isPrivateHost, readBodyCapped } from './url';
import { bumpLimit } from './limits';

// favicon 代理：前端列表不再直连第三方图标服务，统一走本端点回源站点自身
// （/favicon.ico 或首页 <link rel="icon">）并落 D1 缓存。回源目标只包含用户收藏
// 的站点域名，不把域名发给任何第三方图标服务。
//
// 为什么不要求 Authorization：<img> 标签带不了自定义请求头。该端点只代理公开的
// favicon 数据，用「同源校验 + 回源限流 + D1 负缓存」控制滥用面。

const CACHE_TTL = 30 * 24 * 3600; // 服务端缓存有效期（秒）
const NEGATIVE_TTL = 24 * 3600; // 拉取失败的负缓存有效期，避免反复回源
const FETCH_TIMEOUT = 4000;
const MAX_FAVICON_BYTES = 256 * 1024;
const MAX_HTML_BYTES = 256 * 1024;
const MISS_RATE_LIMIT = 30; // 每分钟最多回源次数
const MISS_RATE_WINDOW = 60;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

type FetchedFavicon = { buf: ArrayBuffer; mime: string };

// D1 读取 BLOB 列在不同运行时可能返回 ArrayBuffer 或 number[]，统一规整为 ArrayBuffer
function blobToBuffer(v: unknown): ArrayBuffer | null {
  if (!v) return null;
  if (v instanceof ArrayBuffer) return v;
  if (ArrayBuffer.isView(v)) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) as ArrayBuffer;
  if (Array.isArray(v)) return new Uint8Array(v).buffer;
  return null;
}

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

// 依据文件头识别常见图片格式：部分站点 favicon.ico 返回 application/octet-stream 或空类型
function sniffImageMime(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf, 0, Math.min(buf.byteLength, 16));
  const at = (i: number) => b[i] ?? -1;
  if (b.length >= 8 && at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return 'image/png';
  if (b.length >= 4 && at(0) === 0 && at(1) === 0 && (at(2) === 1 || at(2) === 2) && at(3) === 0) return 'image/x-icon';
  if (b.length >= 6 && at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38) return 'image/gif';
  if (b.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (
    b.length >= 12 && at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 &&
    at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50
  ) return 'image/webp';
  return '';
}

function imageMimeOf(res: Response, buf: ArrayBuffer): string {
  const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  // SVG 可内嵌脚本，防御性拒绝（与图片转存口径一致）
  if (ct.includes('svg')) return '';
  if (ct.startsWith('image/')) return ct;
  return sniffImageMime(buf);
}

async function fetchIconUrl(url: string): Promise<FetchedFavicon | null> {
  const res = await fetchPublicUrl(url, {
    headers: { 'user-agent': BROWSER_UA, accept: 'image/avif,image/webp,image/png,image/*,*/*;q=0.8' },
    timeoutMs: FETCH_TIMEOUT,
  });
  if (!res || !res.ok) return null;
  const buf = await readBodyCapped(res, MAX_FAVICON_BYTES);
  if (!buf || buf.byteLength === 0) return null;
  const mime = imageMimeOf(res, buf);
  if (!mime) return null;
  return { buf, mime };
}

function decodeAttrEntities(s: string): string {
  return s
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

// 从首页 HTML 的 <link rel="icon|shortcut icon|apple-touch-icon"> 中提取图标地址
function findIconHref(html: string, baseUrl: string): string | null {
  const tags = html.match(/<link\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    if (!relMatch) continue;
    const rel = (relMatch[1] ?? relMatch[2] ?? relMatch[3] ?? '').toLowerCase();
    if (!/\bicon\b/.test(rel)) continue;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    if (!hrefMatch) continue;
    const href = decodeAttrEntities(hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? '').trim();
    if (!href || /^data:/i.test(href)) continue;
    try {
      const u = new URL(href, baseUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
    } catch {
      /* 非法 href 跳过 */
    }
  }
  return null;
}

// 直抓站点自身图标：优先 /favicon.ico，失败再解析首页 <link rel=icon>，最后试 http
async function fetchSiteFavicon(host: string): Promise<FetchedFavicon | null> {
  const direct = await fetchIconUrl(`https://${host}/favicon.ico`);
  if (direct) return direct;

  const pageUrl = `https://${host}/`;
  try {
    const res = await fetchPublicUrl(pageUrl, {
      headers: { 'user-agent': BROWSER_UA, accept: 'text/html,application/xhtml+xml' },
      timeoutMs: FETCH_TIMEOUT,
    });
    if (res && res.ok) {
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('html') || ct.includes('text')) {
        const buf = await readBodyCapped(res, MAX_HTML_BYTES);
        if (buf) {
          const href = findIconHref(new TextDecoder().decode(buf), res.url || pageUrl);
          if (href) {
            const icon = await fetchIconUrl(href);
            if (icon) return icon;
          }
        }
      }
    }
  } catch {
    /* 首页解析失败继续尝试 http 兜底 */
  }

  // 部分站点仅支持 http 或 https 握手失败
  return fetchIconUrl(`http://${host}/favicon.ico`);
}

export const faviconRoutes = new Hono<{ Bindings: Env }>();

faviconRoutes.get('/', async (c) => {
  const host = normalizeFaviconHost(c.req.query('domain') || '');
  if (!host || isPrivateHost(host)) return c.json({ error: '域名不合法' }, 400);

  const now = Math.floor(Date.now() / 1000);
  type CacheRow = { png: ArrayBuffer | number[] | null; mime: string; fetched_at: number };
  const hit = await c.env.DB.prepare('SELECT png, mime, fetched_at FROM favicon_cache WHERE host = ?1')
    .bind(host)
    .first<CacheRow>();
  const fresh = hit && now - hit.fetched_at < (hit.mime ? CACHE_TTL : NEGATIVE_TTL);
  if (fresh && hit) {
    const body = blobToBuffer(hit.png);
    if (hit.mime && body && body.byteLength > 0) {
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
    const fetched = await fetchSiteFavicon(host);
    if (fetched) {
      buf = fetched.buf;
      mime = fetched.mime;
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
