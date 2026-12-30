/**
 * 属性标签 + 网站主题分类的规则库分类器。
 *
 * 两条产出线共用一张规则表：
 * - autoTag：按域名与标题关键词给网站 / 文章打属性标签（AI、技术社区…）；
 * - autoCategory：给「网站」生成主题分类（AI 工具、技术社区…），无规则命中时
 *   按域名后缀等启发式自动生成新分类（如「.gov.cn 网站」），最终兜底「未分类」。
 *
 * 纯本地规则、无外部依赖——不需要调用任何 AI 服务，保存链接时同步计算，
 * 「一键识别」「一键分类」按钮用于补齐历史数据。要调整分类体系只改这张表即可：
 * 规则自上而下匹配，先命中先生效，因此更具体的类别放前面。
 */
export type TagRule = {
  tag: string;
  /** 分类名：省略时用 tag 兼容旧表（当前所有条目都显式给出） */
  category?: string;
  /** 域名后缀匹配：host 等于或结尾于其中任一域名（已归一 www.） */
  domains?: string[];
  /** 标题 / 网址的小写子串匹配 */
  keywords?: string[];
};

/** 网站主题分类的展示名（改这里即可全局生效；历史数据由「一键分类」迁移） */
export const CATEGORY_AI = 'AI 工具';
export const CATEGORY_DEV_COMMUNITY = '技术社区';
export const CATEGORY_DEV_TOOLS = '开发工具';
export const CATEGORY_DOCS = '文档参考';
export const CATEGORY_NEWS = '资讯新闻';
export const CATEGORY_SOCIAL = '社交媒体';
export const CATEGORY_VIDEO = '视频影音';
export const CATEGORY_DESIGN = '设计素材';
export const CATEGORY_ONLINE_TOOLS = '在线工具';
export const CATEGORY_LEARN = '教程学习';
export const CATEGORY_SHOP = '购物消费';
export const CATEGORY_UNCATEGORIZED = '未分类';

export const TAG_RULES: TagRule[] = [
  {
    tag: 'AI',
    category: CATEGORY_AI,
    domains: [
      'openai.com', 'chatgpt.com', 'anthropic.com', 'claude.ai', 'gemini.google.com',
      'huggingface.co', 'kimi.moonshot.cn', 'tongyi.aliyun.com', 'doubao.com',
      'yiyan.baidu.com', 'perplexity.ai', 'midjourney.com', 'stability.ai',
    ],
    keywords: ['人工智能', '大模型', '提示词', 'prompt', 'aigc'],
  },
  {
    tag: '技术社区',
    category: CATEGORY_DEV_COMMUNITY,
    domains: [
      'github.com', 'gitlab.com', 'gitee.com', 'stackoverflow.com', 'v2ex.com',
      'juejin.cn', 'csdn.net', 'segmentfault.com', 'dev.to', 'linux.do',
      'zhihu.com', 'jianshu.com', 'medium.com', 'news.ycombinator.com',
    ],
    keywords: ['掘金', '博客园', '开发者社区'],
  },
  {
    tag: '开发工具',
    category: CATEGORY_DEV_TOOLS,
    domains: [
      'npmjs.com', 'pypi.org', 'crates.io', 'cloudflare.com', 'vercel.com',
      'netlify.com', 'render.com', 'railway.app', 'docker.com', 'nginx.org',
      'sqlite.org', 'postgresql.org', 'regex101.com', 'jsonformatter.org',
    ],
    keywords: ['部署', '托管', '容器', '脚手架'],
  },
  {
    tag: '文档参考',
    category: CATEGORY_DOCS,
    domains: [
      'developer.mozilla.org', 'readthedocs.io', 'docs.github.com', 'wikipedia.org',
      'ruanyifeng.com', 'caniuse.com', 'typescriptlang.org', 'python.org',
    ],
    keywords: ['文档', '手册', '规范', 'api 参考', 'reference'],
  },
  {
    tag: '资讯新闻',
    category: CATEGORY_NEWS,
    domains: [
      'bbc.com', 'cnn.com', 'reuters.com', 'theguardian.com', '36kr.com',
      'sspai.com', 'ifanr.com', 'solidot.org', 'zaobao.com', 'ft.com',
    ],
    keywords: ['新闻', '资讯', '日报', '快讯', '周报'],
  },
  {
    tag: '社交媒体',
    category: CATEGORY_SOCIAL,
    domains: [
      'twitter.com', 'x.com', 'weibo.com', 'douban.com', 'reddit.com',
      'instagram.com', 'facebook.com', 'tieba.baidu.com', 'xiaohongshu.com',
    ],
    keywords: ['微博', '豆瓣', '社区', '论坛', '动态'],
  },
  {
    tag: '视频影音',
    category: CATEGORY_VIDEO,
    domains: [
      'youtube.com', 'bilibili.com', 'vimeo.com', 'twitch.tv', 'nicovideo.jp',
      'iqiyi.com', 'youku.com', 'spotify.com', 'xiaoyuzhoufm.com',
    ],
    keywords: ['视频', '番剧', '直播', '播客', '电台'],
  },
  {
    tag: '设计素材',
    category: CATEGORY_DESIGN,
    domains: [
      'dribbble.com', 'behance.net', 'figma.com', 'zcool.com.cn', 'huaban.com',
      'pinterest.com', 'unsplash.com', 'pexels.com', 'iconfont.cn', 'canva.com',
    ],
    keywords: ['设计', 'ui', 'ux', '灵感', '素材', '字体', '配色'],
  },
  {
    tag: '在线工具',
    category: CATEGORY_ONLINE_TOOLS,
    domains: [
      'tool.lu', 'cli.im', 'smallpdf.com', 'tinypng.com', 'carbon.now.sh',
      'excalidraw.com', 'processon.com', 'convertio.co',
    ],
    keywords: ['工具', '转换', '计算器', '生成器', '在线', '压缩'],
  },
  {
    tag: '教程学习',
    category: CATEGORY_LEARN,
    domains: [
      'coursera.org', 'udemy.com', 'khanacademy.org', 'icourse163.org',
      'geeksforgeeks.org', 'leetcode.cn', 'luogu.com.cn', 'w3school.com.cn',
    ],
    keywords: ['教程', '课程', '学习', '入门', '指南', 'tutorial', 'learn'],
  },
  {
    tag: '购物消费',
    category: CATEGORY_SHOP,
    domains: [
      'taobao.com', 'jd.com', 'amazon.com', 'tmall.com', 'pdd.com', 'dewu.com',
    ],
    keywords: ['购物', '优惠', '折扣', '评测'],
  },
];

/** host 归一后与规则域名做后缀匹配（www. 前缀视为同一主机） */
function hostMatches(host: string, domain: string): boolean {
  const h = host.replace(/^www\./, '').toLowerCase();
  const d = domain.replace(/^www\./, '').toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

/**
 * 返回属性标签；无规则命中时返回空串（未识别）。
 * 先域名后关键词：域名是强信号，标题关键词兜底个人博客等内容页。
 */
export function autoTag(host: string, title: string, url: string): string {
  const haystack = `${title} ${url}`.toLowerCase();
  for (const rule of TAG_RULES) {
    if (rule.domains?.some((d) => hostMatches(host, d))) return rule.tag;
    if (rule.keywords?.some((k) => haystack.includes(k.toLowerCase()))) return rule.tag;
  }
  return '';
}

/** 博客托管平台：规则库没覆盖的长尾个人博客落在这里，而不是散落成一个个域名 */
const BLOG_HOSTS = [
  'wordpress.com', 'blogspot.com', 'cnblogs.com', 'oschina.net', '51cto.com',
  'github.io', 'gitee.io', 'vercel.app', 'netlify.app', 'pages.dev',
  'workers.dev', 'notion.site', 'substack.com', 'hashnode.dev', 'blog.csdn.net',
];

/**
 * 网站主题分类：先按规则库（域名 → 关键词）匹配；未命中时按域名后缀生成
 * 启发式分类（政府 / 高校 / 组织 / 中国大陆域名 / 博客托管平台），最终兜底「未分类」。
 * autoTag 无命中说明该站不在规则库里——启发式保证「每个网站都有归属」，
 * 个别站归得不准没关系：分类名可手动改，改过的不会被「一键分类」覆盖。
 */
export function autoCategory(host: string, title: string, url: string): string {
  const haystack = `${title} ${url}`.toLowerCase();
  for (const rule of TAG_RULES) {
    if (rule.domains?.some((d) => hostMatches(host, d))) return rule.category || rule.tag;
    if (rule.keywords?.some((k) => haystack.includes(k.toLowerCase()))) return rule.category || rule.tag;
  }

  const h = host.replace(/^www\./, '').toLowerCase();
  const tld = h.slice(h.lastIndexOf('.') + 1);
  // 后缀匹配需兼顾裸域本身（如 gov.cn 既是后缀也是一个完整主机名）
  const endsSfx = (sfx: string) => h === sfx || h.endsWith(`.${sfx}`);
  if (endsSfx('gov.cn') || endsSfx('gov') || endsSfx('gov.uk')) return '政府机构';
  if (endsSfx('edu.cn') || endsSfx('edu')) return '高校教育';
  if (endsSfx('org') || endsSfx('org.cn')) return '组织机构';
  if (BLOG_HOSTS.some((d) => h === d || h.endsWith(`.${d}`))) return '个人博客';
  if (tld === 'cn') return '国内网站';
  if (tld === 'io' || tld === 'dev' || tld === 'app') return '开发工具';
  return CATEGORY_UNCATEGORIZED;
}
