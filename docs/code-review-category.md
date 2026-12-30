# Code Review 记录：网站分类功能

- 日期：2026-12-04
- 审查范围：分类功能改动（`worker/src/classify.ts`、`links.ts`、`backup.ts`，`worker/public/index.html`、`app.js`、`app.css`，`scripts/*`，`README.md`）
- 审查方式：4 轮——①后端逻辑与数据一致性 ②安全与边界 ③前端交互与状态 ④测试/文档/部署一致性
- 验证基线：typecheck 通过；本地 e2e 全量通过（含新增分类用例）

## 处理结果（2026-12-04 第二轮）

- ✅ 已修复：C-1、C-2、C-4、C-5、C-7、C-8（含 3 条新 e2e 用例，回归通过）
- ⏸ 暂缓（按需）：C-3、C-6、C-9、C-10、C-11、C-12、C-13

## 第二轮审查（第 5/6 轮，同日）

聚焦上轮修复的实现质量、扩展端与 API 性能，发现 3 项，已全部修复：

#### D-1 ✅ 已修复（中）：扩展保存文章通知显示内部名「articles」
- 位置：`extension/background.js` `saveUrl()`
- 现象：分类语义改造后文章的 category 是内部标识 `articles`，右键保存文章会通知「已保存到「articles」」。
- 处理：文章通知改用规则标签（`data.tag`），无标签时显示「文章」；网站通知保持主题分类不变。

#### D-2 ✅ 已修复（低）：一键分类 capped 时需手动连点
- 位置：`worker/public/app.js` 「一键分类」点击处理
- 现象：单次限 500 条，大库要连点多轮。
- 处理：前端自动续跑直至完成（`capped` 且本轮无变更时终止，不死循环），按钮实时显示「已归 N」，toast 汇总总量。

#### D-3 ✅ 已修复（低）：overview 多发一条 unclassified 计数查询
- 位置：`worker/src/links.ts` `GET /overview`
- 处理：`unclassified` 并入 typeCounts 的 GROUP BY 查询（`SUM(CASE WHEN category = domain ...)`），overview 少一次 D1 往返；响应字段不变。

## 问题清单

### 中

#### C-1 ✅ 已修复：侧栏「全部网站」在非网站视图下也常亮
- 位置：`worker/public/app.js` `renderSidebar()`
- 现象：高亮条件原是 `!state.category`，切到文章/纯文本/图片/备注/标签视图时仍点亮。
- 处理：改为 `state.type === 'site' && !state.category && !state.domain`，仅网站视图高亮。

#### C-2 ✅ 已修复：「一键识别」与站点分类语义重叠
- 位置：`worker/src/links.ts` `POST /auto-tag`、overview.untagged；`app.js` 文案
- 现象：新站点 `tag=''` 使「一键识别」角标永久增长；点识别又给站点打 tag（tag='AI' vs category='AI 工具'，两套主题字段并存）。
- 处理（采用推荐方案）：`/auto-tag` 只处理 `type='article'`（force 模式同样仅文章）；overview.untagged 同口径只计文章；前端按钮 tooltip / toast 文案同步为"文章"。站点 tag 只能手动设置（PATCH），设置后仍可在标签视图筛选。
- 回归：新增用例「一键识别不给站点打 tag」。

### 低

#### C-3 ⏸ 暂缓：分组排序非拼音序、与侧栏顺序不一致
- 位置：`worker/src/links.ts` `orderSql`
- 现象：SQLite 按字节序排中文（非拼音）；主页面分组顺序（按名称）与侧栏（按数量）不一致。
- 建议：可接受则不改；若要一致，前端按 `overview.categories` 顺序渲染分组。

#### C-4 ✅ 已修复：「未分类」组计数口径不完整
- 位置：`worker/public/app.js` `fillGroupCounts()`
- 现象：组头计数优先取 `categories['未分类']`，存在旧数据行时漏计 legacy 部分（两者互不重叠）。
- 处理：改为 `(counts.get('未分类') ?? 0) + overview.unclassified` 相加。

#### C-5 ✅ 已修复：`sort=category` 条件与 `isGroupedSiteView` 逻辑重复
- 位置：`worker/public/app.js` `listQs()`
- 处理：`listQs` 内改为复用 `isGroupedSiteView()`，消除重复实现。

#### C-6 ⏸ 暂缓：磁贴分类角标可能遮挡域名文字（待视觉确认）
- 位置：`worker/public/app.css` `.site-tile-cat`
- 建议：浏览器确认；必要时磁贴底部预留一行或分类改为 hover 展示。

#### C-7 ✅ 已修复：e2e 数据清空循环有上限
- 位置：`scripts/e2e-local.cjs`
- 处理：循环改为"清到空为止"，安全上限提到 200 轮 × 100 条（2 万条），防止异常数据死循环。

#### C-8 ✅ 已修复：e2e 未覆盖两处新路径
- 处理：新增 3 条用例——`?domain=` 筛选命中 github.com、一键识别不给站点打 tag、`sort=category` 跨页（limit=1 翻页拼接后分类序单调，验证续接组头依赖的服务端稳定性保证）。

#### C-9 ⏸ 暂缓：auto-classify / auto-tag 无专门限流
- 建议：如需要接入 `limits.ts` 的 `bumpLimit`（如 5 次/分钟）。

### 建议 / 提示

#### C-10 ⏸ 暂缓：手动添加弹窗无分类选择
- 建议：后续在「＋ 添加」网站页签加分类下拉（默认"自动归类"）。

#### C-11 ⏸ 暂缓：prod-smoke 依赖部署顺序
- 现象：断言 github.com → 「技术社区」，必须先部署新 worker 再跑冒烟。
- 建议：发布说明注明顺序（deploy → smoke）。

#### C-12 ⏸ 暂缓：旧数据迁移引导
- 建议：空状态文案或侧栏提示引导点击「一键分类」（角标已具备）。

#### C-13 ⏸ 暂缓：q 搜索包含分类名的副作用
- 现象：文章 `category='articles'`，搜索 "articles" 命中全部文章。影响极小，可不处理。

## 验证通过项

- upsert 的 `category = CASE WHEN category = domain ...`：旧数据重复保存时刷新为规则分类，手动改过的分类保留
- `PATCH /links/:id` 分类校验：文章拒绝（400）、不能清空（400）、30 字上限
- 注入面：`orderSql` 白名单三元、全部参数化绑定、LIKE 通配符转义（含新增的 category 占位）
- XSS 面：分类名在侧栏/磁贴/组头/筛选标签处均经 `esc()`
- 权限：新端点均在 `requireAuth` 之后；D1 batch 50 条/批
- 备份导出/导入往返一致；导入缺分类的网站自动归类
- 扩展端保存通知改为显示主题分类（"已保存到「技术社区」"）
- CI：`npm run typecheck` 通过；`node --check` 全部脚本通过；本地 e2e 全量通过
