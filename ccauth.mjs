#!/usr/bin/env node
// ccauth — 在多个 Claude Code 账号之间秒切（跨平台：macOS / Linux / Windows）
//
// 原理：Claude Code 的登录凭据是一段 JSON（claudeAiOauth.{accessToken,refreshToken,...}）。
//   - macOS：存在 Keychain 的 "Claude Code-credentials" 条目；
//   - Linux/Windows：存在明文文件 ~/.claude/.credentials.json。
// 本工具把每个账号的凭据快照存成 ~/.ccauth/snapshots/<名字>.json，
// 切换 = 把某个快照写回 live 凭据。每个账号只需 /login 一次。
//
// 需要 Node 18+（用到内置 fetch）。装了 Claude Code 就有 Node。

import { spawnSync } from 'node:child_process';
import {
  readFileSync, writeFileSync, mkdirSync, readdirSync,
  existsSync, unlinkSync, chmodSync,
} from 'node:fs';
import { homedir, userInfo, platform } from 'node:os';
import { join } from 'node:path';

const IS_MAC = platform() === 'darwin';
const KC_SERVICE = 'Claude Code-credentials';   // macOS Keychain 里 live 凭据的 service
const OLD_SNAP_SERVICE = 'Claude-Code-account'; // 旧 bash 版在 Keychain 里存快照用的 service（迁移用）
const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const BETA = 'oauth-2025-04-20';
const UA = 'claude-cli/2.0.0 (external, cli)';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
const TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';

const CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
const CRED_FILE = join(CONFIG_DIR, '.credentials.json');
const TOOL_DIR = process.env.CCAUTH_DIR || join(homedir(), '.ccauth');
const SNAP_DIR = join(TOOL_DIR, 'snapshots');
const ACTIVE_FILE = join(TOOL_DIR, 'active');

const die = (msg) => { console.error('✗ ' + msg); process.exit(1); };
const ensureDirs = () => mkdirSync(SNAP_DIR, { recursive: true });
const validName = (n) => /^[A-Za-z0-9._-]+$/.test(n);

// ---------- live 凭据后端（按平台分） ----------
function sec(args, input) {
  return spawnSync('security', args, { input, encoding: 'utf8' });
}
let _macAcct;
function macAcct() {
  if (_macAcct) return _macAcct;
  const r = sec(['find-generic-password', '-s', KC_SERVICE, '-g']);
  const m = /"acct"<blob>="(.*)"/.exec(r.stderr || '');
  _macAcct = m ? m[1] : userInfo().username;
  return _macAcct;
}
function readLive() {
  if (IS_MAC) {
    const r = sec(['find-generic-password', '-s', KC_SERVICE, '-a', macAcct(), '-w']);
    return r.status === 0 ? (r.stdout.trim() || null) : null;
  }
  return existsSync(CRED_FILE) ? (readFileSync(CRED_FILE, 'utf8').trim() || null) : null;
}
function writeLive(json) {
  if (IS_MAC) {
    const r = sec(['add-generic-password', '-U', '-s', KC_SERVICE, '-a', macAcct(), '-w', json]);
    if (r.status !== 0) die('写入 Keychain 失败: ' + (r.stderr || '').trim());
    return;
  }
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CRED_FILE, json, { mode: 0o600 });
  try { chmodSync(CRED_FILE, 0o600); } catch {}
}

// ---------- 快照后端（统一用文件，权限 600） ----------
const snapPath = (name) => join(SNAP_DIR, name + '.json');
function listNames() {
  ensureDirs();
  return readdirSync(SNAP_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -5))
    .sort();
}
const readSnap = (name) => (existsSync(snapPath(name)) ? readFileSync(snapPath(name), 'utf8').trim() || null : null);
const snapExists = (name) => existsSync(snapPath(name));
function writeSnap(name, json) {
  ensureDirs();
  writeFileSync(snapPath(name), json, { mode: 0o600 });
  try { chmodSync(snapPath(name), 0o600); } catch {}
}
function removeSnap(name) { try { unlinkSync(snapPath(name)); } catch {} }
const activeName = () => { try { return readFileSync(ACTIVE_FILE, 'utf8').trim(); } catch { return ''; } };
const setActive = (name) => { ensureDirs(); writeFileSync(ACTIVE_FILE, name + '\n'); };

// ---------- 小工具 ----------
function describe(json) {
  try {
    const d = JSON.parse(json).claudeAiOauth;
    const left = (d.expiresAt || 0) / 1000 - Date.now() / 1000;
    let age;
    if (left > 3600) age = `${(left / 3600).toFixed(1)}h 后自动续`;
    else if (left > 0) age = `${Math.round(left / 60)}min 后自动续`;
    else age = '已过期，切回时自动续';
    const status = d.refreshToken ? '登录长期有效' : '⚠缺refresh token，需重新登录';
    return `  订阅:${d.subscriptionType || '?'}  ${status}（access token ${age}）`;
  } catch { return '  (无法解析)'; }
}
function until(iso) {
  const m = /(\d+)-(\d+)-(\d+)T(\d+):(\d+):(\d+)/.exec(iso || '');
  if (!m) return '';
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  const s = (t - Date.now()) / 1000;
  if (s <= 0) return '已重置';
  const h = s / 3600;
  return h >= 24 ? `${(h / 24).toFixed(1)}d后` : h >= 1 ? `${h.toFixed(1)}h后` : `${Math.round(s / 60)}min后`;
}
// 注意：Anthropic 的 API 按 TLS 指纹拦截 Node 自带的请求（fetch / https 都会被 403
// "Request not allowed"），但放行 curl。所以这里走 curl —— mac/Linux 自带，Windows 10+
// 也自带 curl.exe。切换功能不发网络请求，即使没有 curl 也只影响 usage 查额度。
function api(url, token, { method = 'GET', body } = {}) {
  const args = ['-s', '-S', '--max-time', '25', '-w', '\n%{http_code}', '-X', method,
    '-H', `anthropic-beta: ${BETA}`, '-H', `User-Agent: ${UA}`, '-H', 'Content-Type: application/json'];
  if (token) args.push('-H', `Authorization: Bearer ${token}`);
  if (body) args.push('-d', JSON.stringify(body));
  args.push(url);
  const r = spawnSync('curl', args, { encoding: 'utf8' });
  if (r.error) return { status: 0, data: null, err: 'curl 不可用（usage 需要 curl；切换功能不受影响）' };
  const out = r.stdout || '';
  const nl = out.lastIndexOf('\n');
  const status = parseInt(out.slice(nl + 1).trim(), 10) || 0;
  let data = null;
  try { data = JSON.parse(out.slice(0, Math.max(0, nl))); } catch {}
  return { status, data };
}

// ---------- 命令 ----------
function cmdSave(name) {
  if (!name) die('用法: ccauth save <账号名>');
  if (!validName(name)) die('账号名只能用字母数字 . _ -');
  const j = readLive();
  if (!j) die('读不到当前凭据，先用 claude /login 登录');
  writeSnap(name, j);
  setActive(name);
  console.log(`✓ 已保存当前账号为 '${name}'（现在也是 active）`);
  console.log(describe(j));
}

function cmdUse(name) {
  if (!name) die('用法: ccauth use <账号名>');
  if (!snapExists(name)) die(`没有账号 '${name}'，先 ccauth save ${name}`);
  const cur = activeName();
  if (cur && cur !== name && snapExists(cur)) {
    const live = readLive();
    if (live) writeSnap(cur, live); // 回存当前账号最新 token（refresh 可能已轮换）
  }
  const target = readSnap(name);
  if (!target) die(`读取 '${name}' 快照失败`);
  writeLive(target);
  setActive(name);
  console.log(`✓ 已切换到 '${name}'`);
  console.log(describe(target));
  console.log('  ↻ 重启 claude 生效（claude -c 可接回原对话）');
}

function cmdSwitch() {
  const list = listNames();
  if (list.length < 2) die(`只有 ${list.length} 个账号，至少存 2 个才能轮换`);
  const cur = activeName();
  const idx = list.indexOf(cur);
  cmdUse(list[(idx + 1) % list.length]);
}

function cmdList() {
  const cur = activeName();
  const list = listNames();
  if (!list.length) { console.log('（还没有保存任何账号，先 ccauth save）'); return; }
  for (const n of list) {
    console.log(`${n === cur ? '➤ ' : '  '}${n}`);
    console.log(describe(readSnap(n)));
  }
}

function cmdWhoami() {
  console.log('active: ' + (activeName() || '(未知)'));
  const j = readLive();
  console.log(j ? describe(j) : '  (读不到当前凭据)');
}

function cmdRemove(name) {
  if (!name) die('用法: ccauth rm <账号名>');
  removeSnap(name);
  console.log(`✓ 已删除账号 '${name}' 的快照`);
}

function fetchUsage(name) {
  const isActive = name === activeName();
  const raw = isActive ? readLive() : readSnap(name);
  if (!raw) return { error: '读不到凭据' };
  let cred;
  try { cred = JSON.parse(raw).claudeAiOauth; } catch { return { error: '凭据解析失败' }; }
  let tok = cred.accessToken;
  let { status, data, err } = api(USAGE_URL, tok);
  if (err) return { error: err };
  if (!data || !data.five_hour) {           // access token 失效（或被拒）
    if (isActive) return { error: 'token 已过期——发条消息或重启 claude 刷新后再查（不能从外部续，会搞乱当前会话）' };
    const r = api(TOKEN_URL, null, {
      method: 'POST',
      body: { grant_type: 'refresh_token', refresh_token: cred.refreshToken, client_id: CLIENT_ID },
    });
    if (r.status !== 200 || !r.data?.access_token) return { error: '凭据失效，需重新登录后 ccauth save 重存' };
    cred.accessToken = r.data.access_token;
    cred.refreshToken = r.data.refresh_token || cred.refreshToken;
    cred.expiresAt = Math.floor(Date.now() + (r.data.expires_in || 3600) * 1000);
    writeSnap(name, JSON.stringify({ claudeAiOauth: cred })); // 立刻存回：refresh token 一次性，旧的已作废
    tok = cred.accessToken;
    ({ status, data } = api(USAGE_URL, tok));
    if (!data || !data.five_hour) return { error: `查询失败(${status})` };
  }
  const { data: prof } = api(PROFILE_URL, tok);
  const email = prof?.account?.email_address || prof?.account?.email || '';
  return { usage: data, email };
}

function cmdUsage(filter) {
  const cur = activeName();
  let names = listNames();
  if (filter) names = names.filter((n) => n === filter);
  if (!names.length) { console.log('（没有账号，先 ccauth save）'); return; }
  let best = null;
  for (const n of names) {
    const mark = n === cur ? '➤ ' : '  ';
    const r = fetchUsage(n);
    if (r.error) { console.log(`${mark}${n}  ✗ ${r.error}`); continue; }
    const fh = r.usage.five_hour || {};
    const sd = r.usage.seven_day || {};
    const fr = 100 - (fh.utilization || 0);
    const sr = 100 - (sd.utilization || 0);
    const win = (label, rem, w) => {
      const u = until(w.resets_at);
      return `${label}: 剩 ${String(Math.round(rem)).padStart(3)}%${u ? `（${u}重置）` : ''}`;
    };
    console.log(`${mark}${n}  ${r.email}`);
    console.log(`     ${win('5小时', fr, fh)}   ${win('本周', sr, sd)}`);
    const score = Math.min(fr, sr);
    if (!best || score > best.score) best = { name: n, score };
  }
  if (best && names.length > 1) console.log(`\n建议用：${best.name}（瓶颈窗口剩 ${Math.round(best.score)}%）`);
}

function cmdMigrate() {
  if (!IS_MAC) { console.log('migrate 仅用于从旧的 mac Keychain 版迁移，本机非 mac，跳过'); return; }
  const oldDir = join(homedir(), '.claude-tools');
  const oldAccts = join(oldDir, 'accounts.txt');
  if (!existsSync(oldAccts)) { console.log('没找到旧的 ~/.claude-tools/accounts.txt，无需迁移'); return; }
  const names = readFileSync(oldAccts, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
  let n = 0;
  for (const name of names) {
    const r = sec(['find-generic-password', '-s', OLD_SNAP_SERVICE, '-a', name, '-w']);
    if (r.status === 0 && r.stdout.trim()) { writeSnap(name, r.stdout.trim()); n++; console.log(`  ✓ 迁移 ${name}`); }
    else console.log(`  ✗ ${name} 读取失败（可能已失效，需重新 /login + save）`);
  }
  const oldActive = join(oldDir, 'active.txt');
  if (existsSync(oldActive)) setActive(readFileSync(oldActive, 'utf8').trim());
  console.log(`完成，迁移 ${n} 个账号到 ${SNAP_DIR}`);
}

function help() {
  console.log(`ccauth — 多 Claude Code 账号秒切（跨平台）

  ccauth save <名字>    把"当前已登录"的账号存为快照
  ccauth use  <名字>    切换到指定账号
  ccauth switch         轮换到下一个账号（= next）
  ccauth list           列出所有账号，➤ 标记当前
  ccauth usage [名字]   查每个账号的额度（5h窗口 + 本周剩余）
  ccauth whoami         显示当前 live 账号信息
  ccauth rm <名字>      删除某账号快照
  ccauth migrate        （仅 mac）从旧 bash 版的 Keychain 快照迁移过来

首次配置（每个账号只做一次）：
  1) claude → /login 登录账号A，完成后退出 claude
  2) ccauth save A
  3) claude → /login，网页切到账号B，邮箱验证，完成后退出
  4) ccauth save B
之后切换只需：ccauth switch（无需浏览器/邮箱），再 claude -c 接回对话。

存储位置：快照在 ${SNAP_DIR}（文件，权限 600）。
平台：mac 读写 Keychain；Linux/Windows 读写 ${CRED_FILE}。`);
}

// ---------- 入口 ----------
const [cmd, arg] = process.argv.slice(2);
switch (cmd) {
  case 'save': cmdSave(arg); break;
  case 'use': cmdUse(arg); break;
  case 'switch': case 'next': cmdSwitch(); break;
  case 'list': case 'ls': cmdList(); break;
  case 'usage': case 'stat': case 'quota': cmdUsage(arg); break;
  case 'whoami': case 'current': cmdWhoami(); break;
  case 'remove': case 'rm': cmdRemove(arg); break;
  case 'migrate': cmdMigrate(); break;
  case undefined: case 'help': case '-h': case '--help': help(); break;
  default: console.error(`未知命令: ${cmd}\n`); help(); process.exit(1);
}
