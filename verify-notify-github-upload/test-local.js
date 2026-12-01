/**
 * GitHub Actions 版本地自测（不连飞书、不发卡、不污染 state.json）
 * 运行：node test-local.js
 *
 * 验证：1) core.js 判定逻辑与 CloudBase 版一致  2) state.json 读写  3) 卡片文案
 */

const path = require('path');
const fs = require('fs');
const os = require('os');
const core = require('./core.js');

const HEADER = [
  '质检分配时间', '剧名', '语种', '抽检剧集号(X/X/X)', '分批交付时间', '完成后导出文件',
  'DDL(逾期不予结算)', '认领人', 'ID', '任务状态', 'PM侧抽检', '客户验收状态',
  '3集完成时长统计（分钟）', '最终交付版本', '备注', 'PO'
];
function makeRow(overrides) {
  const base = ['2026-11-20', '长安十二时辰', '日语', '1/3/5', '2026-11-25', 'drive/export_v1.zip',
    '2026-11-30', '张三', 'TASK-001', '', '', '', '', '', '', ''];
  return Object.assign(base, overrides || {});
}

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ ' + name); }
  else { fail++; console.log('  ❌ ' + name + (extra ? ' → ' + extra : '')); }
}

console.log('=== 1. core.js 判定逻辑（与 CloudBase 版共用同一文件） ===');
const parsed = core.parseSheet([HEADER, makeRow()], 0);
check('解析出 1 行', parsed.rows.length === 1);
check('认领人正确', parsed.rows[0].fields.owner === '张三');
let plan = core.planNotifications(parsed.rows, {});
check('首次填满 → 发卡', plan.notifications.length === 1);
plan = core.planNotifications(parsed.rows, plan.nextState);
check('再轮询不重复发', plan.notifications.length === 0);
const changed = core.planNotifications(core.parseSheet([HEADER, makeRow({ 3: '1/3/5/7' })], 0).rows, plan.nextState);
check('改剧集号 → 再发卡', changed.notifications.length === 1);
// 注意：基准状态里剧集号已是 1/3/5/7，这里必须保持三列不变、只动管理员列
const adminOnly = core.planNotifications(core.parseSheet([HEADER, makeRow({ 3: '1/3/5/7', 9: '已完成' })], 0).rows, changed.nextState);
check('只改管理员列 → 不发', adminOnly.notifications.length === 0);

console.log('\n=== 2. ID 撞车 / 中文乱码免疫 ===');
const collision = [HEADER,
  makeRow({ 1: '（葡）砚色峥嵘3', 2: '葡萄牙语', 8: '553044036354' }),
  makeRow({ 1: '（西）砚色峥嵘3', 2: '西班牙语', 8: '553044036354' })];
const cx = core.parseSheet(collision, 0).rows;
check('撞车 ID 生成不同 key', cx[0].key !== cx[1].key, cx[0].key + ' vs ' + cx[1].key);
const dramaBroken = core.parseSheet([HEADER, makeRow({ 1: '逆袭\ufffd通天财眼', 8: '427829340930' })], 0).rows;
const dramaNormal = core.parseSheet([HEADER, makeRow({ 1: '逆袭之通天财眼', 8: '427829340930' })], 0).rows;
check('剧名乱码前后 key 一致', dramaBroken[0].key === dramaNormal[0].key);

console.log('\n=== 3. 附件 fileToken 签名 ===');
const oldFile = [{ fileToken: 'TOKEN-OLD-001', text: '质检结果_1部.zip', type: 'attachment' }];
const newFileSameName = [{ fileToken: 'TOKEN-NEW-999', text: '质检结果_1部.zip', type: 'attachment' }];
const brokenName = [{ fileToken: 'TOKEN-NEW-999', text: '质检结果_漫剧机翻\ufffd配.zip', type: 'attachment' }];
function rowsWith(file, id) { return core.parseSheet([HEADER, makeRow({ 5: file, 8: id })], 0).rows; }
let fp = core.planNotifications(rowsWith(oldFile, 'TASK-SWAP'), {});
check('首次上传 → 发卡', fp.notifications.length === 1);
fp = core.planNotifications(rowsWith(newFileSameName, 'TASK-SWAP'), fp.nextState);
check('换同名新文件 → 再发卡', fp.notifications.length === 1);
fp = core.planNotifications(rowsWith(brokenName, 'TASK-SWAP'), fp.nextState);
check('同一文件文件名乱码 → 不误发', fp.notifications.length === 0);

console.log('\n=== 4. state.json 读写（用临时文件，不碰仓库 state.json） ===');
// 直接测试 index.js 导出的 loadState/saveState，通过临时路径注入
const tmpFile = path.join(os.tmpdir(), 'verify-notify-test-state-' + process.pid + '.json');
process.env.STATE_FILE = tmpFile;
const app = require('./index.js');
check('空状态读取为 {}', Object.keys(app.loadState()).length === 0);
app.saveState({ K1: { signature: 'abc', rowNumber: 2, notifiedAt: '2026-01-01T00:00:00.000Z' } });
const loaded = app.loadState();
check('写入后能读回', loaded.K1 && loaded.K1.signature === 'abc');
check('无 .tmp 残留', !fs.existsSync(tmpFile + '.tmp'));
fs.unlinkSync(tmpFile);

console.log('\n=== 5. 卡片文案 ===');
const card = core.buildCard({ fields: parsed.rows[0].fields, rowNumber: 2 }, { sheetUrl: 'https://example.com/sheet' });
const body = card.card.elements[0].text.content;
check('标题为「XX 修改了《剧名》」', card.card.header.title.content === '张三 修改了《长安十二时辰》', card.card.header.title.content);
check('正文含分批交付时间', body.includes('分批交付时间'));
check('正文不含导出文件', !body.includes('导出文件'));
check('有去验收按钮', card.card.elements.length === 2);

console.log('\n=== 结果 ===');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
if (fail > 0) process.exitCode = 1;
