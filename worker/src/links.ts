import { Hono } from 'hono';
import type { Env } from './types';
import { ARTICLE_CATEGORY } from './types';
import { requireAuth } from './middleware';
import { assertPublicHttpUrl, classifyUrl, fallbackTitle, fetchPageTitle } from './url';
import { monthRange } from './month';
import { autoTag, autoCategory, CATEGORY_UNCATEGORIZED } from './classify';
import { bumpLimit } from './limits';

// 批量识别 / 分类是重计算写路径，按用户限流（每分钟最多 60 次，远高于前端自动续跑需要）
const AUTO_OP_LIMIT = 60;
const AUTO_OP_WINDOW = 60;

async function autoOpLimited(env: Env, userId: number): Promise<boolean> {
  const r = await bumpLimit(env, `autoop:${userId}`, AUTO_OP_LIMIT, AUTO_OP_WINDOW);
  return r.exceeded;
}

export const linkRoutes = new Hono<{ Bindings: Env; Variables: { userId: number; email: string } }>();
linkRoutes.use('*', requireAuth);

linkRoutes.post('/', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
  if (!rawUrl) return c.json({ error: '缺少 url 参数' }, 400);

  let u: URL;
  try {
    u = assertPublicHttpUrl(rawUrl);
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'URL 不合法' }, 400);
  }

  const userId = c.get('userId');
  const cls = classifyUrl(u);
  // 网页端「网站 / 文章」页签可显式指定类型，覆盖自动归类；扩展保存不传，仍走自动归类
  const forcedType = body.type === 'site' || body.type === 'article' ? body.type : '';
  const type = forcedType || cls.type;
  const providedTitle = typeof body.title === 'string' ? body.title.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  // 主题分类：文章归 articles 分类（按月份归档展示）；网站走规则库 + 启发式自动归类，
  // 规则未命中时自动生成新分类（政府机构 / 高校教育 / 个人博客…），最终兑底「未分类」
  const category = type === 'article' ? ARTICLE_CATEGORY : autoCategory(u.hostname, providedTitle, cls.canonical);
  // 备注：用户自行标识（如「待读」「参考」），不传时保留已备注
  const providedNote = typeof body.note === 'string' ? body.note.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  // 属性标签：规则分类（域名 + 标题关键词），手动指定优先；标签用于文章，网站靠主题分类分组展示
  const tag = (typeof body.tag === 'string' ? body.tag.replace(/\s+/g, ' ').trim().slice(0, 30) : '')
    || (type === 'article' ? autoTag(u.hostname, providedTitle, cls.canonical) : '');

  // 未提供标题时的兜底：新行直接采用；已存在的行若已有标题则保留（由 upsert 的 CASE 保证）
  const fallback = type === 'site' ? cls.domain : fallbackTitle(u);

  // SELECT 存在性 + upsert 合入同一次 D1 batch（一次网络往返）；RETURNING 直接拿到落库后的行。
  // 标题策略：显式提供则覆盖；否则已有非空标题保留，空标题/新行回落到兜底标题。
  const upsert = c.env.DB.prepare(
    `INSERT INTO links (user_id, url, title, domain, type, category, note, tag)
     VALUES (?1, ?2, CASE WHEN ?3 <> '' THEN ?3 ELSE ?9 END, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT(user_id, url) DO UPDATE SET
       title = CASE WHEN ?3 <> '' THEN excluded.title WHEN title <> '' THEN title ELSE excluded.title END,
       note = CASE WHEN excluded.note <> '' THEN excluded.note ELSE note END,
       type = excluded.type,
       -- 旧数据的分类存的是域名（category = domain）：重复保存时刷新为规则分类；
       -- 用户手动改过的分类（≠ domain 且 ≠ 规则结果）不被覆盖
       category = CASE WHEN category = domain THEN excluded.category ELSE category END,
       tag = CASE WHEN tag = '' THEN excluded.tag ELSE tag END,
       created_at = datetime('now')
     RETURNING id, title`,
  ).bind(userId, cls.canonical, providedTitle, cls.domain, type, category, providedNote, tag, fallback);

  const stmts = [
    c.env.DB.prepare('SELECT id FROM links WHERE user_id = ? AND url = ?').bind(userId, cls.canonical),
    upsert,
  ];
  if (type === 'article') {
    // 文章页同时归档所属站点域名：若该域名尚未保存为网站则自动补一条（同样走自动归类）
    stmts.push(
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO links (user_id, url, title, domain, type, category) VALUES (?, ?, ?, ?, 'site', ?)`,
      ).bind(userId, u.origin + '/', cls.domain, cls.domain, autoCategory(cls.domain, cls.domain, u.origin + '/')),
    );
  }
  const results = await c.env.DB.batch(stmts);
  const existed = Boolean(results[0]?.results?.[0]);
  const saved = results[1]?.results?.[0] as { id: number; title: string } | undefined;

  // 未提供标题的新文章先用兜底标题入库，响应返回后异步抓取 <title> 回填
  if (!providedTitle && type === 'article' && saved) {
    const savedTitle = saved.title;
    // waitUntil：响应返回后继续抓取标题，仅当该行标题未被用户改动时回填；
    // 抓到真实标题后若该行仍无标签，用新标题补算一次规则分类
    c.executionCtx.waitUntil(
      (async () => {
        const fetched = await fetchPageTitle(cls.canonical);
        if (!fetched || fetched === savedTitle) return;
        const fetchedTag = autoTag(cls.domain, fetched, cls.canonical);
        await c.env.DB.prepare(
          `UPDATE links SET title = ?1,
             tag = CASE WHEN tag = '' AND ?2 <> '' THEN ?2 ELSE tag END
           WHERE id = ?3 AND title = ?4`,
        )
          .bind(fetched, fetchedTag, saved.id, savedTitle)
          .run();
      })().catch((e) => console.error('title backfill failed', e)),
    );
  }

  return c.json({
    ok: true,
    type,
    category,
    domain: cls.domain,
    title: saved?.title ?? (providedTitle || fallback),
    tag,
    existed,
  });
});

// 「一键识别」：对尚未打标签的文章跑规则分类，手动改过的标签不被覆盖。
// 站点的主题分组走 category（见 auto-classify），不经标签体系——否则站点永远
// tag = ''，角标只增不减，还会让同一站点同时挂 tag 与 category 两套主题字段。
// 单次最多处理 500 条，避免 force 全量时一次请求拖垮响应（再点一次可继续）
const AUTOTAG_MAX_ROWS = 500;

linkRoutes.post('/auto-tag', async (c) => {
  const userId = c.get('userId');
  if (await autoOpLimited(c.env, userId)) return c.json({ error: '操作过于频繁，请稍后再试' }, 429);
  const force = Boolean((await c.req.json().catch(() => ({})) as { force?: boolean }).force);
  const rows = await c.env.DB.prepare(
    `SELECT id, url, domain, title, tag FROM links
     WHERE user_id = ? AND type = 'article'${force ? '' : " AND tag = ''"}
     LIMIT ${AUTOTAG_MAX_ROWS}`,
  )
    .bind(userId)
    .all<{ id: number; url: string; domain: string; title: string; tag: string }>();

  const byTag: Record<string, number> = {};
  let skipped = 0;
  let tagged = 0;
  const stmts = [];
  for (const row of rows.results ?? []) {
    const tag = autoTag(row.domain, row.title, row.url);
    if (!tag) {
      skipped += 1;
      continue;
    }
    // 与现有标签相同的行不产生 UPDATE（force 模式下省掉大量无效写）
    if (tag === row.tag) continue;
    byTag[tag] = (byTag[tag] ?? 0) + 1;
    tagged += 1;
    stmts.push(
      c.env.DB.prepare('UPDATE links SET tag = ? WHERE id = ? AND user_id = ?').bind(tag, row.id, userId),
    );
  }
  // D1 batch 分批提交，避免语句过多超限
  for (let i = 0; i < stmts.length; i += 50) {
    await c.env.DB.batch(stmts.slice(i, i + 50));
  }

  return c.json({ ok: true, tagged, skipped, byTag, capped: (rows.results?.length ?? 0) >= AUTOTAG_MAX_ROWS });
});

// 「一键分类」：把网站迁移到主题分类。旧数据的分类存的是域名（category = domain），
// 默认模式只处理这部分未迁移的行，手动改过的分类不会被触碰；
// force = true 时重算全部网站（包括手动改过的，供规则库更新后全量刷新）。
// 单次最多处理 500 条，超过时响应 capped = true，再点一次可继续。
const AUTO_CLASSIFY_MAX_ROWS = 500;

linkRoutes.post('/auto-classify', async (c) => {
  const userId = c.get('userId');
  if (await autoOpLimited(c.env, userId)) return c.json({ error: '操作过于频繁，请稍后再试' }, 429);
  const force = Boolean((await c.req.json().catch(() => ({})) as { force?: boolean }).force);
  const rows = await c.env.DB.prepare(
    `SELECT id, url, domain, title, category FROM links
     WHERE user_id = ? AND type = 'site'${force ? '' : ' AND category = domain'}
     LIMIT ${AUTO_CLASSIFY_MAX_ROWS}`,
  )
    .bind(userId)
    .all<{ id: number; url: string; domain: string; title: string; category: string }>();

  const byCategory: Record<string, number> = {};
  let classified = 0;
  const stmts = [];
  for (const row of rows.results ?? []) {
    const category = autoCategory(row.domain, row.title, row.url);
    if (category === row.category) continue;
    byCategory[category] = (byCategory[category] ?? 0) + 1;
    classified += 1;
    stmts.push(
      c.env.DB.prepare('UPDATE links SET category = ? WHERE id = ? AND user_id = ?').bind(category, row.id, userId),
    );
  }
  // D1 batch 分批提交，避免语句过多超限
  for (let i = 0; i < stmts.length; i += 50) {
    await c.env.DB.batch(stmts.slice(i, i + 50));
  }

  // 处理后仍未迁移的行数（侧栏「一键分类」按钮角标用，0 = 全部迁移完成）
  const remainingRow = await c.env.DB.prepare(
    `SELECT COUNT(*) AS count FROM links WHERE user_id = ? AND type = 'site' AND category = domain`,
  )
    .bind(userId)
    .first<{ count: number }>();

  return c.json({
    ok: true,
    classified,
    unchanged: (rows.results?.length ?? 0) - classified,
    byCategory,
    capped: (rows.results?.length ?? 0) >= AUTO_CLASSIFY_MAX_ROWS,
    remaining: remainingRow?.count ?? 0,
  });
});

linkRoutes.get('/', async (c) => {
  const userId = c.get('userId');
  const type = c.req.query('type') || 'all';
  const category = c.req.query('category')?.trim() || '';
  const month = c.req.query('month')?.trim() || '';
  const days = Math.min(Math.max(Number(c.req.query('days')) || 0, 0), 3650);
  const q = c.req.query('q')?.trim() || '';
  const note = c.req.query('note')?.trim() || '';
  const tag = c.req.query('tag')?.trim() || '';
  const domain = c.req.query('domain')?.trim() || '';
  const sort = c.req.query('sort')?.trim() || 'time';
  const limit = Math.min(Math.max(Number(c.req.query('limit')) || 50, 1), 100);
  const offset = Math.max(Number(c.req.query('offset')) || 0, 0);

  const where: string[] = ['user_id = ?'];
  const binds: unknown[] = [userId];
  if (type === 'site' || type === 'article') {
    where.push('type = ?');
    binds.push(type);
  }
  if (note) {
    where.push('note = ?');
    binds.push(note);
  }
  if (tag) {
    where.push('tag = ?');
    binds.push(tag);
  }
  if (domain) {
    where.push('domain = ?');
    binds.push(domain);
  }
  if (category) {
    if (category === CATEGORY_UNCATEGORIZED) {
      // 「未分类」同时覆盖手动归入「未分类」的行与尚未迁移的旧数据（category = domain）
      where.push('(category = ? OR category = domain)');
    } else {
      where.push('category = ?');
    }
    binds.push(category);
  }
  if (month) {
    // 范围条件让 SQLite 走 created_at 索引（strftime 按行计算会全表扫）
    const range = monthRange(month);
    if (range) {
      where.push('created_at >= ? AND created_at < ?');
      binds.push(range[0], range[1]);
    } else {
      where.push('1 = 0'); // 非法月份参数按空集处理
    }
  }
  if (days > 0) {
    where.push("created_at >= datetime('now', ?)");
    binds.push(`-${days} days`);
  }
  if (q) {
    // 转义 LIKE 通配符，让 %/_ 按字面匹配；备注与分类名也参与搜索
    const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    where.push(`(title LIKE ? ESCAPE '\\' OR url LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')`);
    binds.push(like, like, like, like);
  }

  const whereSql = where.join(' AND ');
  // 网站主页面按分类分组展示：分类内仍按时间倒序，跨页时同名分类不会被翻页打散
  const orderSql = sort === 'category' && !category
    ? 'ORDER BY category ASC, created_at DESC, id DESC'
    : 'ORDER BY created_at DESC, id DESC';
  const [countRow, rows] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) AS total FROM links WHERE ${whereSql}`)
      .bind(...binds)
      .first<{ total: number }>(),
    c.env.DB.prepare(
      `SELECT id, url, title, domain, type, category, note, tag, created_at
       FROM links WHERE ${whereSql}
       ${orderSql} LIMIT ? OFFSET ?`,
    )
      .bind(...binds, limit, offset)
      .all<{
        id: number;
        url: string;
        title: string;
        domain: string;
        type: 'site' | 'article';
        category: string;
        note: string;
        tag: string;
        created_at: string;
      }>(),
  ]);

  return c.json({
    ok: true,
    items: rows.results ?? [],
    total: countRow?.total ?? 0,
    limit,
    offset,
  });
});

linkRoutes.get('/overview', async (c) => {
  const userId = c.get('userId');
  const [typeCounts, categories, months, snippetCounts, textMonths, imageMonths, noteRows, tagRows, untaggedRow] = await Promise.all([
    // 未迁移行数（category = domain）顺手在同一条查询里算出，overview 少发一条查询
    c.env.DB.prepare(
      `SELECT type, COUNT(*) AS count, SUM(CASE WHEN category = domain THEN 1 ELSE 0 END) AS legacy
       FROM links WHERE user_id = ? GROUP BY type`,
    ).bind(userId).all<{
      type: 'site' | 'article';
      count: number;
      legacy: number | null;
    }>(),
    c.env.DB.prepare(
      // 旧数据（category = domain）在分类统计中统一归入「未分类」，前端只看到一套分类口径
      `SELECT name, COUNT(*) AS count FROM (
         SELECT CASE WHEN category = domain THEN ?2 ELSE category END AS name
         FROM links WHERE user_id = ?1 AND type = 'site'
       ) GROUP BY name ORDER BY count DESC, name ASC LIMIT 200`,
    )
      .bind(userId, CATEGORY_UNCATEGORIZED)
      .all<{ name: string; count: number }>(),
    c.env.DB.prepare(
      // substr 比 strftime 便宜，聚合分组结果一致（created_at 恒为 'YYYY-MM-DD HH:MM:SS'）
      `SELECT substr(created_at, 1, 7) AS month, COUNT(*) AS count FROM links WHERE user_id = ? AND type = 'article'
       GROUP BY month ORDER BY month DESC LIMIT 120`,
    )
      .bind(userId)
      .all<{ month: string; count: number }>(),
    c.env.DB.prepare(`SELECT type, COUNT(*) AS count FROM snippets WHERE user_id = ? GROUP BY type`).bind(userId).all<{
      type: 'text' | 'image';
      count: number;
    }>(),
    c.env.DB.prepare(
      `SELECT substr(created_at, 1, 7) AS month, COUNT(*) AS count FROM snippets WHERE user_id = ? AND type = 'text'
       GROUP BY month ORDER BY month DESC LIMIT 120`,
    )
      .bind(userId)
      .all<{ month: string; count: number }>(),
    c.env.DB.prepare(
      `SELECT substr(created_at, 1, 7) AS month, COUNT(*) AS count FROM snippets WHERE user_id = ? AND type = 'image'
       GROUP BY month ORDER BY month DESC LIMIT 120`,
    )
      .bind(userId)
      .all<{ month: string; count: number }>(),
    // 备注去重列表：链接与片段来源合并计数，同一备注只出现一次
    c.env.DB.prepare(
      `SELECT note AS name, SUM(cnt) AS count FROM (
         SELECT note, COUNT(*) AS cnt FROM links WHERE user_id = ? AND note <> '' GROUP BY note
         UNION ALL
         SELECT note, COUNT(*) AS cnt FROM snippets WHERE user_id = ? AND note <> '' GROUP BY note
       ) GROUP BY note ORDER BY count DESC, note ASC LIMIT 200`,
    )
      .bind(userId, userId)
      .all<{ name: string; count: number }>(),
    // 属性标签去重列表：按数量排序
    c.env.DB.prepare(
      `SELECT tag AS name, COUNT(*) AS count FROM links WHERE user_id = ? AND tag <> ''
       GROUP BY tag ORDER BY count DESC, name ASC LIMIT 200`,
    )
      .bind(userId)
      .all<{ name: string; count: number }>(),
    // 尚未识别的文章数（侧栏「一键识别」按钮角标；站点走主题分类，不计入）
    c.env.DB.prepare(`SELECT COUNT(*) AS count FROM links WHERE user_id = ? AND type = 'article' AND tag = ''`)
      .bind(userId)
      .first<{ count: number }>(),
  ]);

  const counts = { site: 0, article: 0 };
  let unclassified = 0;
  for (const row of typeCounts.results ?? []) {
    counts[row.type] = row.count;
    // 仅网站行有意义：category = domain 即旧数据（文章的 category 恒为 'articles'）
    if (row.type === 'site') unclassified = row.legacy ?? 0;
  }
  const snips = { text: 0, image: 0 };
  for (const row of snippetCounts.results ?? []) snips[row.type] = row.count;
  return c.json({
    ok: true,
    typeCounts: counts,
    snippetCounts: snips,
    categories: categories.results ?? [],
    months: months.results ?? [],
    textMonths: textMonths.results ?? [],
    imageMonths: imageMonths.results ?? [],
    notes: noteRows.results ?? [],
    tags: tagRows.results ?? [],
    untagged: untaggedRow?.count ?? 0,
    unclassified,
  });
});

// 网页端编辑备注 / 属性标签 / 网站分类（留空即清除），三者至少传一个
linkRoutes.patch('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: '参数不正确' }, 400);
  const body = await c.req.json().catch(() => ({}));
  const hasNote = typeof body.note === 'string';
  const hasTag = typeof body.tag === 'string';
  const hasCategory = typeof body.category === 'string';
  if (!hasNote && !hasTag && !hasCategory) return c.json({ error: '缺少 note / tag / category 参数' }, 400);
  const noteVal = hasNote ? body.note.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
  const tagVal = hasTag ? body.tag.replace(/\s+/g, ' ').trim().slice(0, 30) : '';
  const categoryVal = hasCategory ? body.category.replace(/\s+/g, ' ').trim().slice(0, 30) : '';
  // 分类是网站的必填分组属性，不允许清空（想移出分类可改成「未分类」）
  if (hasCategory && !categoryVal) return c.json({ error: '分类名称不能为空' }, 400);
  if (hasCategory) {
    // 仅网站有主题分类；文章归 articles 分类按月份归档展示，不接受修改
    const row = await c.env.DB.prepare('SELECT type FROM links WHERE id = ? AND user_id = ?')
      .bind(id, c.get('userId'))
      .first<{ type: string }>();
    if (!row) return c.json({ error: '记录不存在' }, 404);
    if (row.type !== 'site') return c.json({ error: '仅网站支持修改分类' }, 400);
  }
  const fields: string[] = [];
  const binds: unknown[] = [];
  if (hasNote) {
    fields.push('note = ?');
    binds.push(noteVal);
  }
  if (hasTag) {
    fields.push('tag = ?');
    binds.push(tagVal);
  }
  if (hasCategory) {
    fields.push('category = ?');
    binds.push(categoryVal);
  }
  const result = await c.env.DB.prepare(`UPDATE links SET ${fields.join(', ')} WHERE id = ? AND user_id = ?`)
    .bind(...binds, id, c.get('userId'))
    .run();
  if (!result.meta.changes) return c.json({ error: '记录不存在' }, 404);
  return c.json({
    ok: true,
    note: hasNote ? noteVal : undefined,
    tag: hasTag ? tagVal : undefined,
    category: hasCategory ? categoryVal : undefined,
  });
});

linkRoutes.delete('/:id', async (c) => {
  const id = Number(c.req.param('id'));
  if (!Number.isInteger(id) || id <= 0) return c.json({ error: '参数不正确' }, 400);
  const result = await c.env.DB.prepare('DELETE FROM links WHERE id = ? AND user_id = ?')
    .bind(id, c.get('userId'))
    .run();
  if (!result.meta.changes) return c.json({ error: '记录不存在' }, 404);
  return c.json({ ok: true });
});
