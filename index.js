'use strict';

/**
 * 翻配验收提醒 — GitHub Actions 适配版（入口）
 *
 * 与 CloudBase 版的唯一差异：
 *   1. 状态从 PostgreSQL 改为仓库内的 state.json（纯本地文件，workflow 跑完 git commit 回去）
 *   2. 所有凭证从环境变量读取（GitHub Secrets），代码里不留任何明文密钥 —— 仓库公开也安全
 *   3. 飞书请求加超时 + 重试，应对海外 runner 访问国内飞书的偶发抖动
 * 判定逻辑（makeKey / signatureOf / planNotifications / buildCard）全部复用 core.js，未改动一行。
 *
 * 运行模式（环境变量 MODE 或命令行第一个参数）：
 *   normal    正常轮询，发卡 + 写状态（默认，定时器走这条）
 *   baseline  基线：把当前所有行标记为已处理，不发卡（恢复服务/首接入时跑）
 *   inspect   诊断：只返回对比结果，不发卡、不写状态
 *   dryRun    本地自测：配合 event.values 使用，不连飞书、不发卡、不写状态
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
const core = require('./core.js');

// ===== 配置：全部从环境变量读取，代码里没有任何明文凭证 =====
const CFG = {
  appId:      process.env.FEISHU_APP_ID || '',
  appSecret:  process.env.FEISHU_APP_SECRET || '',
  token:      process.env.FEISHU_TOKEN || '',
  sheetId:    process.env.FEISHU_SHEET_ID || '',
  headerRow:  Number(process.env.FEISHU_HEADER_ROW || 1),
  maxRow:     Number(process.env.FEISHU_MAX_ROW || 500),
  webhook:    process.env.FEISHU_WEBHOOK || '',
  sheetUrl:   process.env.FEISHU_SHEET_URL || '',
  stateFile:  process.env.STATE_FILE || path.join(__dirname, 'state.json'),
  timeoutMs:  Number(process.env.REQUEST_TIMEOUT_MS || 20000),   // 单次请求超时
  retries:    Number(process.env.REQUEST_RETRIES || 3)           // 网络错误重试次数
};
// ==========================================================

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

/** 带超时的 HTTPS JSON 请求 */
function request(method, url, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const data = body !== undefined ? JSON.stringify(body) : null;
    const h = Object.assign({}, headers || {});
    if (data) {
      h['Content-Type'] = 'application/json; charset=utf-8';
      h['Content-Length'] = Buffer.byteLength(data, 'utf8');
    }
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method, headers: h }, (res) => {
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => {
        const tag = method + ' ' + u.pathname + ' [status ' + res.statusCode + ']';
        if (res.statusCode >= 200 && res.statusCode < 300) {
          if (!buf) return resolve(null);
          try { return resolve(JSON.parse(buf)); }
          catch (e) { return reject(new Error('响应解析失败 ' + tag + ': ' + buf.slice(0, 300))); }
        }
        return reject(new Error('HTTP 错误 ' + tag + ': ' + buf.slice(0, 300)));
      });
    });
    req.setTimeout(CFG.timeoutMs, () => req.destroy(new Error('请求超时 ' + CFG.timeoutMs + 'ms')));
    req.on('error', reject);
    if (data) req.write(data, 'utf8');
    req.end();
  });
}

/** 仅对网络层错误（超时/连接中断）重试；业务 code 错误不重试，避免重复副作用 */
async function withRetry(fn, label) {
  let lastErr;
  for (let i = 1; i <= CFG.retries; i++) {
    try { return await fn(); }
    catch (e) {
      lastErr = e;
      const msg = String(e && e.message || e);
      const isNetwork = /超时|ECONN|ETIMEDOUT|EAI_AGAIN|socket|network|HTTP 错误 5\d\d/i.test(msg);
      if (!isNetwork || i === CFG.retries) throw e;
      console.warn('  [retry] ' + label + ' 第 ' + i + ' 次失败：' + msg + '，退避后重试');
      await sleep(800 * i);
    }
  }
  throw lastErr;
}

async function getTenantToken() {
  const r = await withRetry(() => request('POST', 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
    {}, { app_id: CFG.appId, app_secret: CFG.appSecret }), '获取 token');
  if (!r || r.code !== 0 || !r.tenant_access_token) throw new Error('获取 token 失败: ' + (r && r.code) + ' ' + ((r && r.msg) || ''));
  return r.tenant_access_token;
}

async function resolveSpreadsheetToken(token, bearer) {
  if (/^sht/.test(token)) return token;
  const r = await withRetry(() => request('GET',
    'https://open.feishu.cn/open-apis/wiki/v2/spaces/get_node?token=' + encodeURIComponent(token) + '&obj_type=wiki',
    { Authorization: 'Bearer ' + bearer }), 'wiki 节点转换');
  if (!r || r.code !== 0) throw new Error('wiki 节点转换失败: ' + (r && r.code) + ' ' + ((r && r.msg) || '') + '（确认应用已加为表格协作者）');
  const objToken = r.data && r.data.node && r.data.node.obj_token;
  if (!objToken) throw new Error('wiki 节点未返回 obj_token');
  return objToken;
}

async function getSheetId(spreadsheetToken, bearer) {
  if (CFG.sheetId) return CFG.sheetId;
  const r = await withRetry(() => request('GET',
    'https://open.feishu.cn/open-apis/sheets/v3/spreadsheets/' + encodeURIComponent(spreadsheetToken) + '/sheets/query',
    { Authorization: 'Bearer ' + bearer }), '查询数据表');
  if (!r || r.code !== 0) throw new Error('查询数据表失败: ' + (r && r.code) + ' ' + ((r && r.msg) || ''));
  const sheets = r.data && r.data.sheets;
  if (!sheets || !sheets.length) throw new Error('该表格没有数据表');
  return sheets[0].sheet_id;
}

async function readValues(spreadsheetToken, sheetId, bearer) {
  const range = encodeURIComponent(sheetId + '!A1:P' + CFG.maxRow);
  const r = await withRetry(() => request('GET',
    'https://open.feishu.cn/open-apis/sheets/v2/spreadsheets/' + encodeURIComponent(spreadsheetToken) + '/values/' + range,
    { Authorization: 'Bearer ' + bearer }), '读取表格');
  if (!r || r.code !== 0) throw new Error('读取表格数据失败: ' + (r && r.code) + ' ' + ((r && r.msg) || ''));
  return (r.data && r.data.valueRange && r.data.valueRange.values) || [];
}

/** 从仓库内的 state.json 读取状态（文件不存在视为空状态） */
function loadState() {
  try {
    const raw = fs.readFileSync(CFG.stateFile, 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : {};
  } catch (e) {
    if (e.code === 'ENOENT') return {};
    throw new Error('读取 state.json 失败: ' + e.message);
  }
}

/** 原子写回 state.json（先写临时文件再 rename，避免中途中断损坏状态） */
function saveState(nextState) {
  const tmp = CFG.stateFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(nextState, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, CFG.stateFile);
}

function checkConfig() {
  const required = [
    ['FEISHU_APP_ID', CFG.appId], ['FEISHU_APP_SECRET', CFG.appSecret],
    ['FEISHU_TOKEN', CFG.token], ['FEISHU_WEBHOOK', CFG.webhook],
    ['FEISHU_SHEET_URL', CFG.sheetUrl]
  ];
  const missing = required.filter(x => !x[1]).map(x => x[0]);
  if (missing.length) throw new Error('缺少环境变量（请在仓库 Settings → Secrets 配置）：' + missing.join(', '));
}

async function main(event = {}) {
  const mode = String(event.mode || process.env.MODE || (process.argv[2] || 'normal')).toLowerCase();

  // dryRun：本地自测，用自带 values 跑判定，不连飞书
  if (mode === 'dryrun' && Array.isArray(event.values)) {
    const parsed = core.parseSheet(event.values, (event.headerRow || CFG.headerRow) - 1);
    const plan = core.planNotifications(parsed.rows, event.prevState || {});
    const cards = plan.notifications.map(n => core.buildCard(n, { sheetUrl: CFG.sheetUrl }));
    return { dryRun: true, scanned: parsed.rows.length, toNotify: plan.notifications.length, nextState: plan.nextState, cards };
  }

  checkConfig();

  try {
    const bearer = await getTenantToken();
    const spreadsheetToken = await resolveSpreadsheetToken(CFG.token, bearer);
    const sheetId = await getSheetId(spreadsheetToken, bearer);
    const values = await readValues(spreadsheetToken, sheetId, bearer);

    const parsed = core.parseSheet(values, CFG.headerRow - 1);
    const prev = loadState();
    const plan = core.planNotifications(parsed.rows, prev);

    if (mode === 'inspect') {
      return {
        ok: true, inspect: true, scanned: parsed.rows.length,
        prevCount: Object.keys(prev).length, toNotifyCount: plan.notifications.length,
        header: parsed.header,
        toNotifySample: plan.notifications.slice(0, 10).map(n => ({
          key: n.key, row: n.rowNumber,
          oldSig: prev[n.key] ? prev[n.key].signature : '(库中无此行)',
          newSig: n.signature, episodes: n.fields.episodes, delivery: n.fields.delivery
        })),
        prevKeySample: Object.keys(prev).slice(0, 5)
      };
    }

    if (mode === 'baseline') {
      // 把当前所有完整行的签名写回状态、标记已处理，但不发卡
      saveState(plan.nextState);
      return { ok: true, baseline: true, scanned: parsed.rows.length, marked: Object.keys(plan.nextState).length, sent: 0 };
    }

    // normal：并发发卡（每批 5 张），只对发卡成功的 key 写状态；失败的下轮重试
    const results = [];
    for (let i = 0; i < plan.notifications.length; i += 5) {
      const batch = plan.notifications.slice(i, i + 5);
      const batchResults = await Promise.all(batch.map(async n => {
        try {
          const r = await withRetry(() => request('POST', CFG.webhook, {}, core.buildCard(n, { sheetUrl: CFG.sheetUrl })), '发卡 row' + n.rowNumber);
          return { key: n.key, row: n.rowNumber, code: r && r.code, msg: (r && r.msg) || '' };
        } catch (e) {
          return { key: n.key, row: n.rowNumber, code: 'SEND_ERROR', msg: String(e && e.message || e) };
        }
      }));
      results.push(...batchResults);
    }

    const okKeys = {};
    for (const r of results) if (r.code === 0) okKeys[r.key] = true;
    const nextState = {};
    for (const k of Object.keys(plan.nextState)) {
      if (okKeys[k]) nextState[k] = plan.nextState[k];          // 发卡成功 → 记新签名
      else if (prev[k]) nextState[k] = prev[k];                 // 没发 / 发失败 → 保留旧状态，下轮重试
    }
    saveState(nextState);

    const succeeded = results.filter(r => r.code === 0).length;
    return {
      ok: true, scanned: parsed.rows.length, prevCount: Object.keys(prev).length,
      notified: succeeded, failed: results.length - succeeded, results
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

if (require.main === module) {
  main().then(r => {
    console.log(JSON.stringify(r));
    if (r.ok === false) process.exitCode = 1;
  }).catch(e => {
    console.error(JSON.stringify({ ok: false, error: String(e && e.message || e) }));
    process.exitCode = 1;
  });
}

module.exports = { main, loadState, saveState, request, withRetry, CFG };
