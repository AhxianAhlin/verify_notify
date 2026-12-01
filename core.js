'use strict';

/**
 * 翻配验收提醒 - 纯逻辑层（不依赖任何云 SDK，可本地单测）
 *
 * 职责：
 *  1. 把电子表格的二维数组解析成带字段名的行
 *  2. 判断哪些行需要发卡（三列首次填满 / 三列被修改）
 *  3. 拼飞书互动卡片
 *
 * 关键规则（用户确认过）：
 *  - 只关注 3 个资源列：抽检剧集号、分批交付时间、完成后导出文件
 *  - 这 3 列第一次全部非空 → 发卡
 *  - 这 3 列任一发生变化 → 再发卡
 *  - 管理员填其他列（任务状态/PM侧抽检/客户验收状态/时长/最终版本等）→ 不发卡
 *  - 三列被清空后重新填满 → 再发卡
 */

const crypto = require('crypto');

// 资源须填的 3 列（判定基线）
const WATCHED = ['episodes', 'delivery', 'exportFile'];

// 全部列定义：letter 是兜底列位，names 用于在表头里按名匹配（更稳）
const FIELDS = [
  { key: 'assignTime',  letter: 'A', names: ['质检分配时间'] },
  { key: 'drama',       letter: 'B', names: ['剧名'] },
  { key: 'language',    letter: 'C', names: ['语种'] },
  { key: 'episodes',    letter: 'D', names: ['抽检剧集号'] },
  { key: 'delivery',    letter: 'E', names: ['分批交付时间'] },
  { key: 'exportFile',  letter: 'F', names: ['完成后导出文件'] },
  { key: 'ddl',         letter: 'G', names: ['DDL'] },
  { key: 'owner',       letter: 'H', names: ['认领人'] },
  { key: 'id',          letter: 'I', names: ['ID'] },
  { key: 'taskStatus',  letter: 'J', names: ['任务状态'] },
  { key: 'pmCheck',     letter: 'K', names: ['PM侧抽检'] },
  { key: 'clientAccept',letter: 'L', names: ['客户验收状态'] },
  { key: 'duration',    letter: 'M', names: ['3集完成时长统计'] },
  { key: 'finalVersion',letter: 'N', names: ['最终交付版本'] },
  { key: 'remark',      letter: 'O', names: ['备注'] },
  { key: 'po',          letter: 'P', names: ['PO'] }
];

function letterToIndex(letter) {
  return letter.charCodeAt(0) - 65; // A -> 0
}

/**
 * 单元格归一化
 * 真实数据里附件是对象数组：[{fileToken, text:"xx.zip", type:"attachment"}, {text:"\n", type:"text"}]
 * 这里只取附件的文件名，跳过纯换行文本，避免签名和卡片变成一大段 JSON
 */
function normalizeCell(v) {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) {
    const parts = [];
    for (const item of v) {
      if (item && typeof item === 'object') {
        // 附件对象：取文件名
        if (item.type === 'attachment' && item.text) { parts.push(String(item.text)); continue; }
        // 其他对象：取 text / link
        if (item.text !== undefined && String(item.text).trim()) { parts.push(String(item.text)); continue; }
        if (item.link !== undefined) { parts.push(String(item.link)); continue; }
        continue; // 纯换行等噪音文本跳过
      }
      const s = normalizeCell(item);
      if (s.trim()) parts.push(s);
    }
    return parts.join('、');
  }
  if (typeof v === 'object') {
    if (v.type === 'attachment' && v.text) return String(v.text);
    if (v.text !== undefined) return String(v.text);
    if (v.link !== undefined) return String(v.link);
    return JSON.stringify(v);
  }
  return String(v);
}

// 这些列在飞书里以 Excel 日期序列号返回，需转成 YYYY-MM-DD
const DATE_FIELDS = ['assignTime', 'delivery', 'ddl'];

/** Excel 序列号 → YYYY-MM-DD（飞书日期字段底层是序列号） */
function excelDateToISO(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 20000 || n > 80000) return null; // 非序列号（已是文本日期）直接跳过
  const d = new Date(Date.UTC(1899, 11, 30) + Math.floor(n) * 86400000);
  return d.toISOString().slice(0, 10);
}

/** 按字段类型归一化：日期列做序列号转换 */
function normalizeField(key, v) {
  const s = normalizeCell(v);
  if (DATE_FIELDS.indexOf(key) >= 0) {
    const iso = excelDateToISO(s);
    if (iso) return iso;
  }
  return s;
}

// 从单元格原始值里提取所有附件的 fileToken（飞书给每个文件的唯一 ID，纯 ASCII 稳定）
// 排序后拼接：即使飞书返回附件顺序抖动，签名也不受影响
function fileTokensOf(v) {
  const out = [];
  const arr = Array.isArray(v) ? v : (v ? [v] : []);
  for (const item of arr) {
    if (item && typeof item === 'object' && item.type === 'attachment' && item.fileToken) {
      out.push(String(item.fileToken));
    }
  }
  return out.sort().join(',');
}

function isEmpty(v) {
  return v === null || v === undefined || String(v).trim() === '';
}

function findColumnIndex(header, def) {
  const normalized = header.map(h => String(h == null ? '' : h).trim());
  // 先精确匹配（忽略大小写）
  for (const name of def.names) {
    const i = normalized.findIndex(h => h.toLowerCase() === name.toLowerCase());
    if (i >= 0) return i;
  }
  // 再包含匹配（应对全半角括号差异，如「抽检剧集号(X/X/X)」）
  for (const name of def.names) {
    const i = normalized.findIndex(h => h.includes(name));
    if (i >= 0) return i;
  }
  return letterToIndex(def.letter); // 兜底固定列位
}

function makeKey(fields, rowNumber, duplicateIds) {
  // 只用纯数字 ID：飞书 API 会偶发损坏中文字段（剧名/语种/附件名），
  // 用含中文的复合身份算 key 会导致同一行每次读出的 key 不同 → 误判为新行发卡。
  // 实测：ID+剧名+语种 12 次读抖动 8 行，纯数字 ID 零抖动。
  // ID 撞车（第 134/179 行都是 553044036354）时追加行号区分，避免两行状态互相覆盖。
  const id = isEmpty(fields.id) ? '' : String(fields.id).trim();
  if (!id) return 'row_' + rowNumber;
  const safe = /^[A-Za-z0-9_-]+$/.test(id) ? id : id.replace(/[^A-Za-z0-9_-]/g, '_');
  return (duplicateIds && duplicateIds[id]) ? safe + '_r' + rowNumber : safe;
}

/**
 * 把表格二维数组解析成行
 * @param {Array<Array>} values 飞书 values 返回的二维数组
 * @param {number} headerRowIndex 表头所在行（0-based）
 */
function parseSheet(values, headerRowIndex) {
  const list = Array.isArray(values) ? values : [];
  const header = list[headerRowIndex] || [];
  const rows = [];

  // 先找出所有非空行的 ID，统计重复项（撞车的 ID 要用行号区分）
  const idSeen = {};
  const idDup = {};
  for (let i = headerRowIndex + 1; i < list.length; i++) {
    const cells = list[i] || [];
    if (cells.every(isEmpty)) continue;
    const idIdx = findColumnIndex(header, FIELDS.find(f => f.key === 'id'));
    const rawId = idIdx >= 0 && idIdx < cells.length ? String(cells[idIdx] == null ? '' : cells[idIdx]).trim() : '';
    if (!rawId) continue;
    if (idSeen[rawId]) idDup[rawId] = true;
    else idSeen[rawId] = true;
  }

  for (let i = headerRowIndex + 1; i < list.length; i++) {
    const cells = list[i] || [];
    if (cells.every(isEmpty)) continue; // 跳过全空行

    const fields = {};
    for (const def of FIELDS) {
      const idx = findColumnIndex(header, def);
      const rawCell = idx >= 0 && idx < cells.length ? cells[idx] : '';
      fields[def.key] = normalizeField(def.key, rawCell);
      // 导出文件列额外保留 fileToken 序列（纯 ASCII，供签名识别"换了新文件"，哪怕同名）
      if (def.key === 'exportFile') fields._exportTokens = fileTokensOf(rawCell);
    }
    rows.push({ key: makeKey(fields, i + 1, idDup), rowNumber: i + 1, fields });
  }

  return { header, rows };
}

/** 只按 3 个资源列算签名，管理员列变化不会改变签名 */
function signatureOf(fields) {
  const parts = WATCHED.map(k => {
    // 导出文件列用附件的 fileToken（飞书给每个文件的唯一 ID）参与签名：
    //  - 纯 ASCII，不会像中文文件名那样被飞书 API 偶发损坏（实测 20 次读零抖动）
    //  - 换了新文件（哪怕同名）→ token 变 → 判定改动 → 发卡
    //  - 同一份文件 / 文件名乱码 / 附件顺序抖动 → token 不变 → 不误发
    // 兜底：没有 token 的历史/异常数据退化为"有无文件"标记
    if (k === 'exportFile') {
      const tokens = fields._exportTokens || '';
      return tokens ? 'TOK:' + tokens : (isEmpty(fields[k]) ? '' : 'FILE');
    }
    return String(fields[k] || '').trim();
  });
  return crypto.createHash('sha256').update(parts.join('\u0001')).digest('hex').slice(0, 16);
}

/**
 * 规划本轮要发的卡片
 * @param {Array} rows parseSheet 得到的行
 * @param {Object} prevState key -> { signature, notifiedAt, rowNumber }
 * @returns {{ notifications: Array, nextState: Object }}
 */
function planNotifications(rows, prevState) {
  const prev = prevState && typeof prevState === 'object' ? prevState : {};
  const notifications = [];
  const nextState = {};

  for (const row of rows) {
    const complete = WATCHED.every(k => !isEmpty(row.fields[k]));
    const signature = signatureOf(row.fields);
    const old = prev[row.key];

    if (complete && (!old || old.signature !== signature)) {
      // 首次填满，或三列有改动 → 发卡
      notifications.push({
        key: row.key,
        rowNumber: row.rowNumber,
        fields: row.fields,
        signature
      });
      nextState[row.key] = {
        signature,
        rowNumber: row.rowNumber,
        notifiedAt: new Date().toISOString()
      };
    } else if (complete && old) {
      // 三列没变（可能只是管理员填了别的列）→ 保留原状态，不发卡
      nextState[row.key] = old;
    }
    // 三列不完整 → 不写入 nextState：清空后重新填满会再次发卡
  }

  return { notifications, nextState };
}

/** 拼飞书互动卡片 */
function buildCard(notification, config) {
  const cfg = config || {};
  const f = notification.fields;
  const owner = f.owner || '资源';
  const drama = f.drama ? '《' + f.drama + '》' : '';
  const title = owner + ' 修改了' + (drama || '一项抽检');

  const lines = [
    '**剧集**：' + (f.episodes || '—'),
    '**分批交付时间**：' + (f.delivery || '—'),
    '**DDL**：' + (f.ddl || '—'),
    '**表格行**：第 ' + notification.rowNumber + ' 行'
  ];

  const elements = [{
    tag: 'div',
    text: { tag: 'lark_md', content: lines.join('\n') }
  }];

  if (cfg.sheetUrl) {
    elements.push({
      tag: 'action',
      actions: [{
        tag: 'button',
        text: { tag: 'plain_text', content: '去验收' },
        type: 'primary',
        url: cfg.sheetUrl
      }]
    });
  }

  return {
    msg_type: 'interactive',
    card: {
      config: { wide_screen_mode: true },
      header: { title: { tag: 'plain_text', content: title }, template: 'blue' },
      elements
    }
  };
}

module.exports = {
  WATCHED,
  FIELDS,
  parseSheet,
  signatureOf,
  planNotifications,
  buildCard,
  isEmpty,
  normalizeCell,
  normalizeField,
  excelDateToISO
};
