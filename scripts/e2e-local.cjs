// 本地端到端测试：签发测试 JWT 后依次调用核心接口
// E2E_LOGIN=api 时改走注册接口获取真实凭证（配合 E2E_KV=remote 可全量回归生产环境）
const BASE = process.env.E2E_BASE || 'http://127.0.0.1:8787';
const SECRET = 'local-e2e-secret';
const { execSync } = require('child_process');
const path = require('path');

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

function signJwt(payload) {
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = require('crypto').createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const KV_NS = 'c9a2e5f1d5b1423c91f8a3a05e24e84e';
const kvScope = process.env.E2E_KV === 'remote' ? `--namespace-id ${KV_NS} --remote` : '--binding KV --local';
function readLocalCode(purpose, email, tries = 12) {
  const key = `code:${purpose}:${email}`;
  let lastErr = '';
  for (let i = 0; i < tries; i++) {
    try {
      const raw = execSync(`npx wrangler kv key get "${key}" ${kvScope}`, {
        cwd: path.join(__dirname, '..', 'worker'),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return JSON.parse(raw.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').pop()).code;
    } catch (e) {
      lastErr = String(e.stderr || e.message).slice(0, 100);
      sleepSync(800);
    }
  }
  throw new Error(`未能读取验证码 ${key}: ${lastErr}`);
}

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`PASS  ${name}`);
  else { failed++; console.log(`FAIL  ${name}  ${detail}`); }
}

async function req(method, path, { body, token } = {}, retry = 1) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(BASE + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch (e) {
    // 读码轮询等长间隔空闲后，dev server 会复位 keep-alive 连接（ECONNRESET），
    // 重试一次即可；仍失败则向上抛
    if (retry > 0) {
      sleepSync(1000);
      return req(method, path, { body, token }, retry - 1);
    }
    throw e;
  }
  let data = {};
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

(async () => {
  // 未登录应被拒绝
  const anon = await req('GET', '/api/links');
  check('未登录访问列表返回 401', anon.status === 401, JSON.stringify(anon));

  let token;
  let mainEmail;
  if (process.env.E2E_LOGIN === 'api') {
    // 生产模式：走真实注册接口获取凭证
    mainEmail = `e2e-main-${Date.now()}@test.local`;
    await req('POST', '/api/auth/register/request-code', { body: { email: mainEmail } });
    const mainCode = readLocalCode('register', mainEmail);
    const reg = await req('POST', '/api/auth/register', { body: { email: mainEmail, password: 'e2emain123', code: mainCode } });
    if (!reg.data.token) { console.log('FAIL  无法创建测试账号', JSON.stringify(reg.data)); process.exit(1); }
    token = reg.data.token;
    console.log(`  [生产模式] 测试账号 ${mainEmail}`);
  } else {
    token = signJwt({ sub: '1', email: 'tester@junwind.site', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600 });
    mainEmail = 'tester@junwind.site';
  }

  const me = await req('GET', '/api/auth/me', { token });
  check('GET /auth/me', me.status === 200 && me.data.email === mainEmail, JSON.stringify(me));

  // 清空该用户的历史数据：本地 D1 跨轮次持久，旧收藏会干扰导入计数 / 分类断言
  // （循环到清空为止，上限 200 轮 × 100 条 = 2 万条，防止异常数据导致死循环）
  for (let round = 0; round < 200; round++) {
    const old = await req('GET', '/api/links?type=all&limit=100', { token });
    const items = old.data.items || [];
    if (!items.length) break;
    for (const it of items) await req('DELETE', `/api/links/${it.id}`, { token });
  }
  for (let round = 0; round < 200; round++) {
    const old = await req('GET', '/api/snippets?limit=100', { token });
    const items = old.data.items || [];
    if (!items.length) break;
    for (const it of items) await req('DELETE', `/api/snippets/${it.id}`, { token });
  }

  // 保存纯域名 → 网站，自动归类到主题分类
  const site = await req('POST', '/api/links', { token, body: { url: 'https://github.com/', title: 'GitHub' } });
  check('保存域名 → site / 自动归类 技术社区', site.status === 200 && site.data.type === 'site' && site.data.category === '技术社区', JSON.stringify(site));

  // 新网站规则库未命中时自动生成新分类（启发式：gov.cn → 政府机构）
  const gov = await req('POST', '/api/links', { token, body: { url: 'https://gov.cn/', title: '中国政府网' } });
  check('规则未命中自动生成新分类 → 政府机构', gov.status === 200 && gov.data.category === '政府机构', JSON.stringify(gov.data));

  // 保存文章页 → article，并自动补站点记录
  const art = await req('POST', '/api/links', { token, body: { url: 'https://github.com/topics/workers?page=2', title: '' } });
  check('保存文章页 → article / 分类 articles', art.status === 200 && art.data.type === 'article' && art.data.category === 'articles', JSON.stringify(art));

  // 重复保存 → existed
  const dup = await req('POST', '/api/links', { token, body: { url: 'https://github.com/', title: 'GitHub' } });
  check('重复保存标记 existed', dup.status === 200 && dup.data.existed === true, JSON.stringify(dup));

  // 标题合并策略：重复保存未传标题时保留已存标题，不被 URL 兜底标题覆盖
  const titled = await req('POST', '/api/links', { token, body: { url: 'https://example.com/titled/post', title: '已存标题', type: 'article' } });
  check('保存文章带自定义标题', titled.status === 200 && titled.data.title === '已存标题', JSON.stringify(titled.data));
  const resave = await req('POST', '/api/links', { token, body: { url: 'https://example.com/titled/post', title: '', type: 'article' } });
  check('重复保存不传标题保留原标题', resave.status === 200 && resave.data.existed === true && resave.data.title === '已存标题', JSON.stringify(resave.data));

  // 非法协议 / 内网地址应拒绝
  const bad1 = await req('POST', '/api/links', { token, body: { url: 'ftp://example.com/x' } });
  const bad2 = await req('POST', '/api/links', { token, body: { url: 'http://127.0.0.1:8080/admin' } });
  const bad3 = await req('POST', '/api/links', { token, body: { url: 'http://192.168.1.10/x' } });
  check('拒绝非 http/https', bad1.status === 400, JSON.stringify(bad1));
  check('拒绝环回地址', bad2.status === 400, JSON.stringify(bad2));
  check('拒绝内网地址', bad3.status === 400, JSON.stringify(bad3));

  // 列表与筛选
  const list = await req('GET', '/api/links?type=site', { token });
  check('网站列表包含 github.com（技术社区）', list.status === 200 && list.data.items.some((i) => i.domain === 'github.com' && i.category === '技术社区'), JSON.stringify(list.data).slice(0, 300));
  const articles = await req('GET', '/api/links?type=article', { token });
  check('文章列表包含已存文章', articles.status === 200 && articles.data.items.length >= 1, JSON.stringify(articles.data).slice(0, 300));

  // overview：分类与归档
  const ov = await req('GET', '/api/links/overview', { token });
  check('overview 含分类与月份归档', ov.status === 200 && ov.data.categories.some((c) => c.name === '技术社区') && ov.data.months.length >= 1, JSON.stringify(ov.data));
  check('overview 含 unclassified 迁移计数', ov.status === 200 && typeof ov.data.unclassified === 'number', JSON.stringify(ov.data));

  // 网站主题分类：手动改分类、一键分类、按分类分组排序
  const ghItem = (list.data.items || []).find((i) => i.domain === 'github.com');
  const patched = await req('PATCH', `/api/links/${ghItem.id}`, { token, body: { category: '代码托管' } });
  check('手动修改网站分类（自定义分类）', patched.status === 200 && patched.data.category === '代码托管', JSON.stringify(patched.data));
  const patchedEmpty = await req('PATCH', `/api/links/${ghItem.id}`, { token, body: { category: '  ' } });
  check('分类不能清空', patchedEmpty.status === 400, JSON.stringify(patchedEmpty));
  const patchedArt = await req('PATCH', `/api/links/${(await req('GET', '/api/links?type=article', { token })).data.items[0].id}`, { token, body: { category: 'x' } });
  check('文章不支持改分类', patchedArt.status === 400, JSON.stringify(patchedArt));

  // 一键分类：新保存的网站已归类，无待迁移行；手动改过的分类不被覆盖
  const cls0 = await req('POST', '/api/links/auto-classify', { token, body: {} });
  check('一键分类（默认模式保留手动分类）', cls0.status === 200 && cls0.data.classified === 0 && cls0.data.remaining === 0, JSON.stringify(cls0.data));

  // 旧数据（分类 = 域名）通过导入进来，再由一键分类迁移；重复运行幂等
  // （域名用 foo.dev：与其它用例隔离，autoCategory 按 .dev 启发式归入开发工具）
  const legacyImport = await req('POST', '/api/backup/import', { token, body: { links: [
    { url: 'https://foo.dev/', title: 'Foo Dev', type: 'site', domain: 'foo.dev', category: 'foo.dev' },
  ], snippets: [] } });
  check('导入旧数据（分类=域名）', legacyImport.status === 200 && legacyImport.data.linksImported === 1, JSON.stringify(legacyImport.data));
  const cls1 = await req('POST', '/api/links/auto-classify', { token, body: {} });
  check('一键分类迁移旧数据 → 开发工具', cls1.status === 200 && cls1.data.classified === 1 && cls1.data.remaining === 0
    && (cls1.data.byCategory['开发工具'] ?? 0) === 1, JSON.stringify(cls1.data));
  const cls2 = await req('POST', '/api/links/auto-classify', { token, body: {} });
  check('一键分类幂等（再次运行无变更）', cls2.status === 200 && cls2.data.classified === 0, JSON.stringify(cls2.data));

  // 「未分类」筛选：旧数据（分类=域名）与手动「未分类」行一并命中
  const uncatImport = await req('POST', '/api/backup/import', { token, body: { links: [
    { url: 'https://bar.dev/', title: 'Bar Dev', type: 'site', domain: 'bar.dev', category: 'bar.dev' },
  ], snippets: [] } });
  check('导入未归类旧数据', uncatImport.status === 200 && uncatImport.data.linksImported === 1, JSON.stringify(uncatImport.data));
  const uncatList = await req('GET', `/api/links?type=site&category=${encodeURIComponent('未分类')}`, { token });
  check('未分类筛选包含旧数据行', uncatList.status === 200 && uncatList.data.items.some((i) => i.domain === 'bar.dev'),
    JSON.stringify(uncatList.data).slice(0, 200));
  const ovUncat = await req('GET', '/api/links/overview', { token });
  const ovCats = ovUncat.data.categories || [];
  check('overview 将旧数据归入未分类且不出现域名分类',
    ovUncat.status === 200 && ovUncat.data.unclassified >= 1
    && ovCats.some((c) => c.name === '未分类') && !ovCats.some((c) => c.name === 'bar.dev'),
    JSON.stringify(ovCats));

  // 按分类分组排序：分类升序聚簇，跨页不拆组
  const grouped = await req('GET', '/api/links?type=site&sort=category', { token });
  const cats = (grouped.data.items || []).map((i) => i.category);
  const catsSorted = cats.every((v, idx) => idx === 0 || cats[idx - 1] <= v);
  check('sort=category 按分类聚簇', grouped.status === 200 && cats.length >= 2 && catsSorted, JSON.stringify(cats));

  // 一键识别只处理文章：站点不再自动打 tag（主题分组走分类），domain 筛选同轮验证
  await req('POST', '/api/links/auto-tag', { token, body: {} });
  const byDomain = await req('GET', '/api/links?type=site&domain=github.com', { token });
  check('domain 筛选命中 github.com', byDomain.status === 200 && byDomain.data.items.length >= 1
    && byDomain.data.items.every((i) => i.domain === 'github.com'), JSON.stringify(byDomain.data).slice(0, 200));
  check('一键识别不给站点打 tag', (byDomain.data.items[0]?.tag ?? '') === '', JSON.stringify(byDomain.data.items));

  // sort=category 跨页续接：limit=1 翻两页，拼接后分类序仍单调（前端据此续接组头不重复）
  const p1 = await req('GET', '/api/links?type=site&sort=category&limit=1', { token });
  const p2 = await req('GET', '/api/links?type=site&sort=category&limit=1&offset=1', { token });
  const seq = [...(p1.data.items || []), ...(p2.data.items || [])].map((i) => i.category);
  const seqOk = seq.every((v, idx) => idx === 0 || seq[idx - 1] <= v);
  check('sort=category 跨页续接不重排', p1.status === 200 && p2.status === 200 && seq.length === 2 && seqOk, JSON.stringify(seq));

  // SSO：签发一次性令牌并交换
  const ott = await req('POST', '/api/sso/ott', { token });
  check('签发 OTT', ott.status === 200 && /^[0-9a-f]{32}$/.test(ott.data.ott || ''), JSON.stringify(ott));
  const ex = await req('POST', '/api/sso/exchange', { body: { ott: ott.data.ott } });
  check('OTT 交换正式凭证', ex.status === 200 && ex.data.token && ex.data.email === mainEmail, JSON.stringify(ex).slice(0, 200));
  const ex2 = await req('POST', '/api/sso/exchange', { body: { ott: ott.data.ott } });
  check('OTT 一次性（第二次失效）', ex2.status === 401, JSON.stringify(ex2));

  // offset 越过结果集末尾时 total 仍应正确
  const beyond = await req('GET', '/api/links?offset=99999', { token });
  check('offset 越界 total 仍正确', beyond.status === 200 && beyond.data.total > 0 && beyond.data.items.length === 0, JSON.stringify(beyond.data));

  // LIKE 通配符按字面处理：q='%' 不应匹配任何记录
  const wildcard = await req('GET', `/api/links?q=${encodeURIComponent('%')}`, { token });
  check('LIKE 通配符按字面处理', wildcard.status === 200 && wildcard.data.total === 0, JSON.stringify(wildcard.data));

  // 文章 URL 归一化：锚点与 utm 被剥离，业务参数保留
  const tracked = await req('POST', '/api/links', {
    token,
    body: { url: 'https://example.org/post?utm_source=t&utm_medium=x&id=7#top', title: '示例文章' },
  });
  const found = await req('GET', `/api/links?q=${encodeURIComponent('example.org')}`, { token });
  const hit = (found.data.items || []).find((i) => i.url.startsWith('https://example.org/post'));
  check('追踪参数与锚点被剥离', tracked.status === 200 && hit && hit.url === 'https://example.org/post?id=7', JSON.stringify(hit));

  // 删除
  const firstId = articles.data.items?.[0]?.id;
  if (!firstId) { console.log('FAIL  删除文章（无文章可删）'); failed++; }
  else {
    const del = await req('DELETE', `/api/links/${firstId}`, { token });
    check('删除文章', del.status === 200, JSON.stringify(del));
  }

  // ---- 选中的短文本 / 图片收藏 ----
  const { createHash } = require('crypto');

  const snip = await req('POST', '/api/snippets', {
    token,
    body: { type: 'text', content: '  这是一段选中的文字\n第二行  ', source_url: 'https://example.org/post?id=7', source_title: '示例文章' },
  });
  check('保存短文本', snip.status === 200 && !!snip.data.id, JSON.stringify(snip));

  const snipEmpty = await req('POST', '/api/snippets', { token, body: { type: 'text', content: '   ' } });
  check('空选中文本被拒', snipEmpty.status === 400, JSON.stringify(snipEmpty));
  const snipBadType = await req('POST', '/api/snippets', { token, body: { type: 'widget', content: 'x' } });
  check('非法 type 被拒', snipBadType.status === 400, JSON.stringify(snipBadType));
  const snipPrivateSrc = await req('POST', '/api/snippets', { token, body: { type: 'text', content: '内网来源', source_url: 'http://127.0.0.1:8080/x' } });
  check('内网来源被丢弃仍保存', snipPrivateSrc.status === 200 && !!snipPrivateSrc.data.id, JSON.stringify(snipPrivateSrc));

  const textList = await req('GET', '/api/snippets?type=text', { token });
  check('短文本列表包含已存内容', textList.status === 200 && textList.data.items.some((i) => i.content.includes('第二行')), JSON.stringify(textList.data).slice(0, 300));
  const snipSearch = await req('GET', `/api/snippets?q=${encodeURIComponent('选中')}`, { token });
  check('短文本搜索命中内容', snipSearch.status === 200 && snipSearch.data.total >= 1, JSON.stringify(snipSearch.data).slice(0, 300));

  // 图片：data URL 服务端转存 KV，带凭证读取
  const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const pngBuf = Buffer.from(pngB64, 'base64');
  const imgSnip = await req('POST', '/api/snippets', { token, body: { type: 'image', content: `data:image/png;base64,${pngB64}` } });
  check('保存图片(data URL)并转存', imgSnip.status === 200 && imgSnip.data.stored === true && !!imgSnip.data.id, JSON.stringify(imgSnip));

  const imgRes = await fetch(`${BASE}/api/snippets/${imgSnip.data.id}/image`, { headers: { Authorization: `Bearer ${token}` } });
  const imgBody = await imgRes.arrayBuffer();
  check('图片端点返回原始 PNG', imgRes.status === 200 && (imgRes.headers.get('content-type') || '').includes('image/png') && imgBody.byteLength === pngBuf.byteLength, `${imgRes.status} ${imgRes.headers.get('content-type')} ${imgBody.byteLength}B`);
  const anonImg = await fetch(`${BASE}/api/snippets/${imgSnip.data.id}/image`);
  check('图片端点未登录 401', anonImg.status === 401, String(anonImg.status));

  // 远程图片转存失败（非图片响应 / 不可达）→ 回退保存原始链接
  const imgFallback = await req('POST', '/api/snippets', { token, body: { type: 'image', content: 'https://example.com/favicon.ico' } });
  check('转存失败回退为外链', imgFallback.status === 200 && imgFallback.data.stored === false, JSON.stringify(imgFallback));

  // 去重：同一张图两次保存共享同一 KV 键，删除其一不影响另一条读取
  const imgDup1 = await req('POST', '/api/snippets', { token, body: { type: 'image', content: `data:image/png;base64,${pngB64}` } });
  const imgDup2 = await req('POST', '/api/snippets', { token, body: { type: 'image', content: `data:image/png;base64,${pngB64}` } });
  check('重复保存同一图片均转存', imgDup1.data.stored === true && imgDup2.data.stored === true, JSON.stringify([imgDup1.data, imgDup2.data]));
  await req('DELETE', `/api/snippets/${imgDup1.data.id}`, { token });
  const imgRes2 = await fetch(`${BASE}/api/snippets/${imgDup2.data.id}/image`, { headers: { Authorization: `Bearer ${token}` } });
  check('删除其一后另一条图片仍可读', imgRes2.status === 200 && (await imgRes2.arrayBuffer()).byteLength === pngBuf.byteLength, String(imgRes2.status));

  const ov2 = await req('GET', '/api/links/overview', { token });
  check('overview 含短文本/图片计数', ov2.status === 200 && (ov2.data.snippetCounts?.text ?? 0) >= 1 && (ov2.data.snippetCounts?.image ?? 0) >= 3, JSON.stringify(ov2.data));

  // 清空对同一 KV 键的全部引用 → waitUntil 异步清理转存文件
  const imgKey = `img:${createHash('sha256').update(pngBuf).digest('hex')}`;
  const delSnip = await req('DELETE', `/api/snippets/${imgSnip.data.id}`, { token });
  check('删除图片收藏', delSnip.status === 200, JSON.stringify(delSnip));
  const delSnipAgain = await req('DELETE', `/api/snippets/${imgSnip.data.id}`, { token });
  check('重复删除返回 404', delSnipAgain.status === 404, JSON.stringify(delSnipAgain));
  await req('DELETE', `/api/snippets/${imgDup2.data.id}`, { token });
  let kvCleaned = false;
  for (let i = 0; i < 20 && !kvCleaned; i++) {
    sleepSync(1200); // waitUntil 异步清理 + 本地 miniflare 落盘有可见性延迟，轮询等待
    try {
      execSync(`npx wrangler kv key get "${imgKey}" ${kvScope}`, {
        cwd: path.join(__dirname, '..', 'worker'),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      kvCleaned = true; // get 失败即键已删除
    }
  }
  if (kvCleaned) console.log('PASS  KV 中无引用图片已清理');
  else if (process.env.E2E_KV === 'remote') { failed++; console.log('FAIL  KV 中无引用图片已清理'); }
  else console.log('WARN  KV 清理未在本轮观察到（本地 miniflare 落盘延迟，仅影响本断言）');

  // ---- 注册 / 密码登录 / 找回密码 ----
  // 本地 .dev.vars 为假 Resend 密钥，发信返回 502，但验证码已写入 KV，可从本地 KV 读取
  const regEmail = `e2e-reg-${Date.now()}@test.local`;
  const pw1 = 'e2epass123';
  const pw2 = 'e2enew456';

  const regReq = await req('POST', '/api/auth/register/request-code', { body: { email: regEmail } });
  console.log('  [register/request-code]', regReq.status, JSON.stringify(regReq.data));
  const regCode = readLocalCode('register', regEmail);
  const reg = await req('POST', '/api/auth/register', { body: { email: regEmail, password: pw1, code: regCode } });
  check('注册成功并返回凭证', reg.status === 200 && reg.data.token, JSON.stringify(reg.data));

  const dupReg = await req('POST', '/api/auth/register/request-code', { body: { email: regEmail } });
  // 防枚举：已注册邮箱与未注册返回同样的中性响应（不发信、不报 409）
  check('重复注册请求防枚举（中性响应）', dupReg.status === 200 && dupReg.data.ok === true, JSON.stringify(dupReg.data));

  const weak = await req('POST', '/api/auth/register', { body: { email: regEmail, password: 'short', code: '000000' } });
  check('弱密码被拒', weak.status === 400 && /密码/.test(weak.data.error), JSON.stringify(weak.data));

  const wrongPw = await req('POST', '/api/auth/login', { body: { email: regEmail, password: 'wrongpass1' } });
  check('错误密码返回 401', wrongPw.status === 401, JSON.stringify(wrongPw.data));

  const noPw = await req('POST', '/api/auth/login', { body: { email: 'tester@junwind.site', password: 'whatever1' } });
  check('未设密码账号给出引导提示', noPw.status === 401 && /未设置密码/.test(noPw.data.error), JSON.stringify(noPw.data));

  const okLogin = await req('POST', '/api/auth/login', { body: { email: regEmail, password: pw1 } });
  check('密码登录成功', okLogin.status === 200 && okLogin.data.token, JSON.stringify(okLogin.data));

  await req('POST', '/api/auth/reset/request-code', { body: { email: regEmail } });
  const resetCode = readLocalCode('reset', regEmail);
  const reset = await req('POST', '/api/auth/reset-password', { body: { email: regEmail, code: resetCode, new_password: pw2 } });
  check('重置密码成功', reset.status === 200 && reset.data.token, JSON.stringify(reset.data));

  const oldPw = await req('POST', '/api/auth/login', { body: { email: regEmail, password: pw1 } });
  check('旧密码已失效', oldPw.status === 401, JSON.stringify(oldPw.data));
  const newPw = await req('POST', '/api/auth/login', { body: { email: regEmail, password: pw2 } });
  check('新密码可登录', newPw.status === 200 && newPw.data.token, JSON.stringify(newPw.data));

  const ghost = await req('POST', '/api/auth/reset/request-code', { body: { email: `e2e-ghost-${Date.now()}@test.local` } });
  check('重置请求防枚举（未注册也返回 ok）', ghost.status === 200 && ghost.data.ok === true, JSON.stringify(ghost.data));

  // ---- 图片回退外链的 SSRF 口径：内网图片地址应直接被拒，而不是回退保存 ----
  const imgPrivate = await req('POST', '/api/snippets', { token, body: { type: 'image', content: 'http://192.168.1.10/x.png' } });
  check('内网图片地址被拒（不再回退保存）', imgPrivate.status === 400, JSON.stringify(imgPrivate));

  // ---- favicon 代理 ----
  const favBad = await req('GET', '/api/favicon?domain=127.0.0.1');
  check('favicon 内网域名被拒', favBad.status === 400, String(favBad.status));
  const favBad2 = await req('GET', '/api/favicon?domain=');
  check('favicon 空域名被拒', favBad2.status === 400, String(favBad2.status));
  const favRes = await fetch(`${BASE}/api/favicon?domain=${encodeURIComponent('github.com')}`);
  // 回源依赖外部网络（CI 可达，本地/受限网络可能 404 负缓存），两种结果都算通过
  check('favicon 合法域名返回图片或负缓存 404', favRes.status === 200 || favRes.status === 404, `${favRes.status} ${favRes.headers.get('content-type')}`);
  if (favRes.status === 200) {
    // 缓存命中路径（D1 BLOB 读取）也必须能正常返回图片
    const favRes2 = await fetch(`${BASE}/api/favicon?domain=${encodeURIComponent('github.com')}`);
    const favBody = await favRes2.arrayBuffer();
    check('favicon 缓存命中仍返回图片', favRes2.status === 200
      && (favRes2.headers.get('content-type') || '').startsWith('image/') && favBody.byteLength > 0,
      `${favRes2.status} ${favRes2.headers.get('content-type')} ${favBody.byteLength}B`);
  }

  // ---- 备份：导出 → 导入回灌 ----
  const exp = await req('GET', '/api/backup/export', { token });
  check('导出返回 JSON 附件', exp.status === 200 && exp.data.app === 'link-saver' && Array.isArray(exp.data.links),
    `${exp.status} ${JSON.stringify(exp.data).slice(0, 120)}`);
  const linksBefore = (exp.data.links || []).length;

  const impPayload = {
    links: [
      { url: 'https://github.com/', title: 'GitHub', type: 'site', domain: 'github.com', category: 'github.com' }, // 与已存重复 → 跳过
      { url: 'https://example.net/imported', title: '导入测试', type: 'article', domain: 'example.net', category: 'articles' },
      { url: 'not a url', title: '', type: 'article', domain: '', category: 'articles' }, // 非法 → 跳过
      { url: 'http://192.168.1.5/x', title: '', type: 'article', domain: '', category: 'articles' }, // 内网 → 跳过
    ],
    snippets: [
      { type: 'text', content: '导入的纯文本片段' },
      { type: 'image', content: 'https://example.com/pic.png' },
      { type: 'image', content: 'data:image/png;base64,AAAA' }, // 转存型图片二进制不在导出内 → 跳过
    ],
  };
  const imp = await req('POST', '/api/backup/import', { token, body: impPayload });
  check('导入返回计数（新增1 重复跳过1 无效拒绝2）', imp.status === 200 && imp.data.linksImported === 1 && imp.data.linksSkipped === 1
    && imp.data.linksRejected === 2 && imp.data.snippetsImported === 2 && imp.data.snippetsSkipped === 0
    && imp.data.snippetsRejected === 1, JSON.stringify(imp.data));
  const imported = await req('GET', `/api/links?q=${encodeURIComponent('example.net/imported')}`, { token });
  check('导入的链接可查到', imported.status === 200 && imported.data.total === 1, JSON.stringify(imported.data).slice(0, 200));

  // 幂等：重复导入同一份，重复链接全部跳过（外链型片段无唯一约束会重复入，仅验证链接幂等）
  const imp2 = await req('POST', '/api/backup/import', { token, body: { links: impPayload.links, snippets: [] } });
  check('重复导入链接全部跳过（幂等）', imp2.status === 200 && imp2.data.linksImported === 0, JSON.stringify(imp2.data));
  check('导出数量随导入增长', (await req('GET', '/api/backup/export', { token })).data.links.length === linksBefore + 1,
    `before=${linksBefore}`);

  // ---- 登出吊销：revoke 后旧 token 立即失效（独立账号，不影响主流程） ----
  const revokeEmail = `e2e-revoke-${Date.now()}@test.local`;
  await req('POST', '/api/auth/request-code', { body: { email: revokeEmail } });
  const revokeCode = readLocalCode('login', revokeEmail);
  const revokeLogin = await req('POST', '/api/auth/verify', { body: { email: revokeEmail, code: revokeCode } });
  check('吊销测试账号登录成功', revokeLogin.status === 200 && !!revokeLogin.data.token, JSON.stringify(revokeLogin.data));
  const revokeToken = revokeLogin.data.token;
  const revokeMe = await req('GET', '/api/auth/me', { token: revokeToken });
  check('吊销前 token 可用', revokeMe.status === 200, String(revokeMe.status));
  sleepSync(1200); // 与签发时刻错开 1 秒以上，避免同秒 iat 使吊销锚点判定为相等
  const rv = await req('POST', '/api/auth/revoke', { token: revokeToken });
  check('吊销成功', rv.status === 200 && rv.data.ok === true, JSON.stringify(rv.data));
  const revokeMe2 = await req('GET', '/api/auth/me', { token: revokeToken });
  check('吊销后旧 token 401', revokeMe2.status === 401, String(revokeMe2.status));

  console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
  process.exit(failed ? 1 : 0);
})();
