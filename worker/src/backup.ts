import { Hono } from 'hono';
import type { Env } from './types';
import { requireAuth } from './middleware';
import { assertPublicHttpUrl } from './url';
import { autoCategory } from './classify';

// 导出 / 导入：数据主权的最后一块拼图。导出为带版本号的 JSON，导入按同版本格式回灌，
// 主键冲突（user_id, url）自动跳过，可重复执行（幂等）。

const MAX_LINKS = 10000;
const MAX_SNIPPETS = 10000;
// D1 batch 分批提交大小（与 auto-tag 一致）
const BATCH_SIZE = 100;

const CREATED_AT_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function str(v: unknown, max: number): string {
  return typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

export const backupRoutes = new Hono<{ Bindings: Env; Variables: { userId: number; email: string } }>();
backupRoutes.use('*', requireAuth);

// 导出全部数据：图片本体在 R2/KV 中，JSON 里只带元信息（storage_key/mime/bytes），
// 文本与链接完整可迁移。
backupRoutes.get('/export', async (c) => {
  const userId = c.get('userId');
  const [links, snippets] = await Promise.all([
    c.env.DB.prepare(
      'SELECT url, title, domain, type, category, note, tag, created_at FROM links WHERE user_id = ?1 ORDER BY created_at ASC, id ASC',
    )
      .bind(userId)
      .all(),
    c.env.DB.prepare(
      'SELECT type, content, storage_key, mime, bytes, source_url, source_title, note, created_at FROM snippets WHERE user_id = ?1 ORDER BY created_at ASC, id ASC',
    )
      .bind(userId)
      .all(),
  ]);

  const payload = {
    app: 'link-saver',
    version: 1,
    exportedAt: new Date().toISOString(),
    counts: { links: links.results?.length ?? 0, snippets: snippets.results?.length ?? 0 },
    // 注意：图片二进制不包含在导出文件中（storage_key 仅为本机 R2/KV 键）
    links: links.results ?? [],
    snippets: snippets.results ?? [],
  };
  return c.body(JSON.stringify(payload, null, 2), 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="link-saver-export-${new Date().toISOString().slice(0, 10)}.json"`,
    'Cache-Control': 'no-store',
  });
});

type ImportLinkRow = {
  url: unknown; title: unknown; domain: unknown; type: unknown;
  category: unknown; note: unknown; tag: unknown; created_at: unknown;
};
type ImportSnippetRow = {
  type: unknown; content: unknown; source_url: unknown; source_title: unknown;
  note: unknown; created_at: unknown;
};

backupRoutes.post('/import', async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object') return c.json({ error: '请求体必须是 JSON' }, 400);
  const linksIn = Array.isArray((body as { links?: unknown }).links) ? (body as { links: ImportLinkRow[] }).links : [];
  const snippetsIn = Array.isArray((body as { snippets?: unknown }).snippets)
    ? (body as { snippets: ImportSnippetRow[] }).snippets
    : [];
  if (!linksIn.length && !snippetsIn.length) return c.json({ error: '导入文件中没有 links 或 snippets 数据' }, 400);
  if (linksIn.length > MAX_LINKS || snippetsIn.length > MAX_SNIPPETS) {
    return c.json({ error: `单次最多导入 ${MAX_LINKS} 条链接 / ${MAX_SNIPPETS} 条片段` }, 400);
  }

  const userId = c.get('userId');
  let linksImported = 0;
  let linksRejected = 0;

  // 链接：逐行校验并 INSERT OR IGNORE，URL 冲突（已收藏）自动跳过
  const linkStmts = [];
  for (const row of linksIn) {
    if (!row || typeof row !== 'object') continue;
    let url: URL;
    try {
      const raw = typeof row.url === 'string' ? row.url.trim() : '';
      if (!raw) continue;
      url = assertPublicHttpUrl(raw);
    } catch {
      linksRejected += 1;
      continue;
    }
    const type = row.type === 'site' || row.type === 'article' ? row.type : 'article';
    const domain = str(row.domain, 253) || url.hostname;
    // 分类：导入文件自带则用原值；网站缺省时按规则自动归类，文章固定 articles
    const category = str(row.category, 253)
      || (type === 'article' ? 'articles' : autoCategory(url.hostname, str(row.title, 300), url.toString()));
    linkStmts.push(
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO links (user_id, url, title, domain, type, category, note, tag, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))`,
      ).bind(
        userId,
        url.toString(),
        str(row.title, 300),
        domain,
        type,
        category,
        str(row.note, 200),
        str(row.tag, 30),
        typeof row.created_at === 'string' && CREATED_AT_RE.test(row.created_at) ? row.created_at : null,
      ),
    );
  }
  for (let i = 0; i < linkStmts.length; i += BATCH_SIZE) {
    const res = await c.env.DB.batch(linkStmts.slice(i, i + BATCH_SIZE));
    for (const r of res) linksImported += r.meta.changes ?? 0;
  }

  // 片段：纯文本完整导入；图片只导入「外链型」记录（content 为 http 地址），
  // 转存型记录的二进制不在导出文件里，导入只会得到坏条目，直接拒绝
  const snipStmts = [];
  let snippetsImported = 0;
  let snippetsRejected = 0;
  for (const row of snippetsIn) {
    if (!row || typeof row !== 'object') continue;
    const type = row.type === 'text' || row.type === 'image' ? row.type : '';
    if (!type) continue;
    const content = typeof row.content === 'string' ? row.content.trim() : '';
    if (!content) continue;
    if ((type === 'text' && content.length > 10000) || (type === 'image' && !/^https?:\/\//i.test(content))) {
      snippetsRejected += 1;
      continue;
    }
    let sourceUrl = str(row.source_url, 2000);
    if (sourceUrl) {
      try {
        sourceUrl = assertPublicHttpUrl(sourceUrl).toString();
      } catch {
        sourceUrl = '';
      }
    }
    snipStmts.push(
      c.env.DB.prepare(
        "INSERT INTO snippets (user_id, type, content, source_url, source_title, note, created_at) VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')))",
      ).bind(
        userId,
        type,
        content,
        sourceUrl,
        str(row.source_title, 300),
        str(row.note, 200),
        typeof row.created_at === 'string' && CREATED_AT_RE.test(row.created_at) ? row.created_at : null,
      ),
    );
  }
  for (let i = 0; i < snipStmts.length; i += BATCH_SIZE) {
    const res = await c.env.DB.batch(snipStmts.slice(i, i + BATCH_SIZE));
    for (const r of res) snippetsImported += r.meta.changes ?? 0;
  }

  return c.json({
    ok: true,
    linksImported,
    linksSkipped: linkStmts.length - linksImported, // 主键冲突（重复）
    linksRejected, // 格式 / 协议 / 内网等无效行
    snippetsImported,
    snippetsSkipped: snipStmts.length - snippetsImported,
    snippetsRejected,
  });
});
