// 生产环境认证流程验证：注册 → 密码登录 → 忘记密码重置 → 新密码登录
// 用独立测试邮箱，不影响主账号；已存在的测试账号走重置流程先设置已知密码
// 用法：node prod-auth-check.cjs <e2e测试邮箱>，或设置 LS_E2E_EMAIL（不把真实邮箱提交进仓库）
const { execSync } = require('child_process');
const BASE = 'https://link-saver.junwind.site';
const EMAIL = process.env.LS_E2E_EMAIL || process.argv[2];
if (!EMAIL) {
  console.error('用法：node prod-auth-check.cjs <e2e测试邮箱>，或先设置 LS_E2E_EMAIL');
  process.exit(1);
}
const NS = 'c9a2e5f1d5b1423c91f8a3a05e24e84e';
const PW1 = 'E2eTest' + Math.floor(Math.random() * 900000 + 100000);
const PW2 = 'E2eReset' + Math.floor(Math.random() * 900000 + 100000);

async function fetchRetry(url, opts = {}, tries = 3) {
  for (let i = 1; i <= tries; i++) {
    try {
      return await fetch(url, { ...opts, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      if (i === tries) throw e;
      console.log(`  网络抖动，重试 ${i}/${tries - 1}…`);
      await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
}
const j = async (r) => ({ status: r.status, data: await r.json().catch(() => ({})) });
const postJson = (path, body) => fetchRetry(BASE + path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}).then(j);

// 从远程 KV 读取验证码；键不存在（账号未注册 / 未发信）返回 null
function readRemoteCode(purpose, email) {
  try {
    const raw = execSync(`npx wrangler kv key get "code:${purpose}:${email}" --namespace-id ${NS} --remote`, {
      cwd: __dirname + '/../worker',
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return JSON.parse(raw.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').pop()).code;
  } catch {
    return null;
  }
}

let failed = 0;
const check = (name, cond, detail = '') => {
  if (cond) console.log(`PASS  ${name}`);
  else { failed++; console.log(`FAIL  ${name}  ${detail}`); }
};

(async () => {
  // 先请求重置验证码：服务端对未注册邮箱同样返回中性 200 但不发信，
  // 因此以 KV 里是否真出现验证码判断账号是否已存在，避免依赖已移除的 409 响应。
  let r = await postJson('/api/auth/reset/request-code', { email: EMAIL });
  check('重置验证码请求成功', r.status === 200 && r.data.ok, JSON.stringify(r.data));
  let token = null;
  const firstResetCode = readRemoteCode('reset', EMAIL);
  const existing = Boolean(firstResetCode);
  if (existing) {
    console.log('测试账号已存在，先走重置流程设置已知密码');
    const reset = await postJson('/api/auth/reset-password', { email: EMAIL, code: firstResetCode, new_password: PW1 });
    check('已有账号重置密码成功', reset.status === 200 && reset.data.token, JSON.stringify(reset.data));
    token = reset.data.token;
  } else {
    r = await postJson('/api/auth/register/request-code', { email: EMAIL });
    check('注册验证码已发送(Resend)', r.status === 200 && r.data.ok, JSON.stringify(r.data));
    const code = readRemoteCode('register', EMAIL);
    if (!code) {
      console.log('FAIL  未能读取注册验证码');
      process.exit(1);
    }
    const reg = await postJson('/api/auth/register', { email: EMAIL, password: PW1, code });
    check('注册成功并返回凭证', reg.status === 200 && reg.data.token, JSON.stringify(reg.data));
    token = reg.data.token;
  }

  const login1 = await postJson('/api/auth/login', { email: EMAIL, password: PW1 });
  check('密码登录', login1.status === 200 && login1.data.token, JSON.stringify(login1.data));
  token = login1.data.token || token;

  if (existing) {
    // 重置验证码有 60s 冷却，已有账号刚用过重置码：改走已登录的修改密码接口验证换密流程
    const changed = await fetchRetry(BASE + '/api/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ old_password: PW1, new_password: PW2 }),
    }).then(j);
    check('修改密码成功', changed.status === 200 && changed.data.token, JSON.stringify(changed.data));
  } else {
    r = await postJson('/api/auth/reset/request-code', { email: EMAIL });
    check('重置验证码已发送', r.status === 200 && r.data.ok, JSON.stringify(r.data));
    const resetCode = readRemoteCode('reset', EMAIL);
    if (!resetCode) {
      console.log('FAIL  未能读取重置验证码');
      process.exit(1);
    }

    const reset = await postJson('/api/auth/reset-password', { email: EMAIL, code: resetCode, new_password: PW2 });
    check('重置密码成功', reset.status === 200 && reset.data.token, JSON.stringify(reset.data));
  }

  const oldPw = await postJson('/api/auth/login', { email: EMAIL, password: PW1 });
  check('旧密码已失效', oldPw.status === 401, JSON.stringify(oldPw.data));

  const newPw = await postJson('/api/auth/login', { email: EMAIL, password: PW2 });
  check('新密码可登录', newPw.status === 200 && newPw.data.token, JSON.stringify(newPw.data));
  token = newPw.data.token || token;

  // 顺手验证登录态可用：保存一条收藏再删除
  if (token) {
    const save = await fetchRetry(BASE + '/api/links', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ url: 'https://github.com/', title: 'GitHub' }),
    }).then(j);
    check('登录态保存收藏', save.status === 200, JSON.stringify(save.data));
    const list = await fetchRetry(BASE + '/api/links?type=site', { headers: { Authorization: `Bearer ${token}` } }).then(j);
    const item = (list.data.items || []).find((i) => i.domain === 'github.com');
    if (item) {
      const del = await fetchRetry(BASE + `/api/links/${item.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }).then(j);
      console.log(`（清理测试收藏: ${del.status}）`);
    }
  }

  console.log(failed ? `\n${failed} 项失败` : '\n生产认证流程验证通过');
  process.exit(failed ? 1 : 0);
})();
