/**
 * 網頁記帳（docs/ 的 PWA）同步：網頁把離線記的帳 POST 到同一個網頁應用程式網址，直接寫進帳本。
 *
 * 和 LINE Webhook 共用 doPost：body 有 action 才是網頁同步，LINE 的事件不受影響。
 *   { action: 'webPing', token }                 → 測試連線與密碼
 *   { action: 'webSync', token, entries: [...] } → 寫入帳本，回傳已同步的 id
 *   { action: 'webPull', token, since }         → 下載帳本 since（YYYY-MM-DD）之後的帳，手機用來雙向同步
 *   { action: 'webDelete', token, key, date, amount } → 刪除帳本裡的一筆（key 是 webPull 給的編號，日期、金額要對得上）
 *   { action: 'webRecurringList', token }        → 固定支出／固定收入清單
 *   { action: 'webRecurringSave', token, row, originalName, item } → 修改（有 row）或新增一項
 *   { action: 'webRecurringDelete', token, row, name }              → 刪除一項
 *
 * 安全：指令碼屬性 WEB_SYNC_TOKEN 是同步密碼，沒設定時一律拒絕。網址和密碼都只存在家人手機上，不放進程式碼。
 * 防重複：每筆帶網頁產生的 id，寫入時訊息 ID 欄存成「web:<id>」；同一個 id 再送一次會略過，網路斷線重送也不會記兩次。
 */

var WEB_SYNC_TOKEN_PROP = 'WEB_SYNC_TOKEN';
var WEB_SYNC_SOURCE = '網頁記帳';
var WEB_SYNC_MAX = 200;
var WEB_PULL_MAX = 5000;

function isWebSyncRequest_(body) {
  return !!body && /^web(Sync|Ping|Pull|Delete|RecurringList|RecurringSave|RecurringDelete)$/.test(String(body.action || ''));
}

function jsonOutput_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function handleWebSync_(body) {
  var token = getProp_(WEB_SYNC_TOKEN_PROP, false);
  if (!token) return { ok: false, error: '尚未設定同步密碼：請在 Apps Script 指令碼屬性新增 WEB_SYNC_TOKEN' };
  if (String(body.token || '') !== String(token)) return { ok: false, error: '同步密碼不正確' };
  if (body.action === 'webPing') return { ok: true, message: '連線成功' };
  if (body.action === 'webPull') return pullWebEntries_(body.since);
  if (body.action === 'webDelete') return withLock_(function () { return deleteWebEntry_(body); });
  if (body.action === 'webRecurringList') return { ok: true, items: webRecurringItems_() };
  if (body.action === 'webRecurringSave') return withLock_(function () { return saveWebRecurring_(body); });
  if (body.action === 'webRecurringDelete') return withLock_(function () { return deleteWebRecurring_(body); });

  var entries = Array.isArray(body.entries) ? body.entries.slice(0, WEB_SYNC_MAX) : [];
  if (!entries.length) return { ok: true, synced: [], skipped: [] };
  return withLock_(function () {
    return writeWebEntries_(entries);
  });
}

/** 檢查一筆網頁送來的帳，合格回傳要寫入的資料，不合格回傳 { error }。 */
function validateWebEntry_(e) {
  if (!e || typeof e !== 'object') return { error: '格式不正確' };
  var id = String(e.id || '');
  if (!/^[A-Za-z0-9_\-]{1,80}$/.test(id)) return { error: 'id 不正確' };
  var date = String(e.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(new Date(date + 'T00:00:00Z'))) return { id: id, error: '日期不正確' };
  var category = String(e.category || '');
  if (CATEGORIES.indexOf(category) < 0 && category !== INCOME_CATEGORY) return { id: id, error: '分類不正確：' + category };
  var amount = Math.round(Number(e.amount));
  if (!(amount > 0) || amount > 100000000) return { id: id, error: '金額不正確' };
  var item = String(e.item || '').trim().slice(0, 100) || category;
  return {
    id: id,
    date: date,
    category: category,
    item: item,
    amount: amount,
    recorder: String(e.recorder || '').trim().slice(0, 30) || '網頁',
    note: String(e.note || '').trim().slice(0, 200),
    payment: String(e.payment || '').trim().slice(0, 20),
    recordedAt: /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(String(e.recordedAt || '')) ? String(e.recordedAt) : ''
  };
}

/** 帳本裡已經有的訊息 ID（只讀那一欄）。 */
function existingMessageIds_(sheet) {
  var lastRow = sheet.getLastRow();
  var ids = {};
  if (lastRow < 2) return ids;
  sheet.getRange(2, COL.messageId + 1, lastRow - 1, 1).getValues().forEach(function (r) {
    ids[String(r[0])] = true;
  });
  return ids;
}

function writeWebEntries_(entries) {
  var sheet = getLedgerSheet_();
  var existing = existingMessageIds_(sheet);
  var now = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
  var synced = [];
  var skipped = [];
  var written = [];
  entries.forEach(function (raw) {
    var e = validateWebEntry_(raw);
    if (e.error) {
      skipped.push({ id: e.id || String((raw && raw.id) || ''), reason: e.error });
      return;
    }
    var messageId = 'web:' + e.id;
    // 之前已經寫過（例如回應沒收到又重送）：當作已同步，不再寫一次
    if (existing[messageId]) {
      synced.push(e.id);
      return;
    }
    var row = [];
    row[COL.createdAt] = e.recordedAt || now;
    row[COL.date] = e.date;
    row[COL.category] = e.category;
    row[COL.item] = e.item;
    row[COL.amount] = e.amount;
    row[COL.recorder] = e.recorder;
    row[COL.note] = e.note;
    row[COL.source] = WEB_SYNC_SOURCE;
    row[COL.userId] = '';
    row[COL.messageId] = "'" + messageId;
    row[COL.payment] = e.payment;
    sheet.appendRow(row);
    existing[messageId] = true;
    synced.push(e.id);
    written.push(e);
  });
  // 和 LINE 記帳一樣：品項對得上購物清單的自動劃掉
  try {
    if (written.length) shoppingAfterRecord_(written);
  } catch (err) {
    console.warn('購物清單更新失敗：' + (err.message || err));
  }
  return { ok: true, synced: synced, written: written.length, skipped: skipped };
}

/**
 * 下載帳本給手機：since 之後（含）的每一筆，最多 WEB_PULL_MAX 筆（取最新的）。
 * key 是每筆的固定編號：有訊息 ID 就用訊息 ID（網頁記的是「web:<id>」，LINE、固定支出各有自己的），
 * 沒有的（例如直接在試算表輸入的）用記錄時間＋內容組一個，同一列每次下載都一樣。
 */
function rowRecordedAt_(r) {
  return r[COL.createdAt] instanceof Date
    ? Utilities.formatDate(r[COL.createdAt], TIMEZONE, 'yyyy-MM-dd HH:mm:ss')
    : String(r[COL.createdAt] || '');
}

/**
 * 帳本每一列（金額大於 0）的固定編號，回傳 [{ key, index, row }]，index 是 readRows_ 裡的位置（列號 = index + 2）。
 * 下載和刪除用同一套編號，手機刪除時才找得到同一列。
 */
function ledgerKeyedRows_() {
  var seen = {};
  var out = [];
  readRows_().forEach(function (r, index) {
    if (!(Number(r[COL.amount]) > 0)) return;
    var key = String(r[COL.messageId] || '').trim();
    if (!key) key = 'row:' + rowRecordedAt_(r) + '|' + r[COL.date] + '|' + r[COL.item] + '|' + r[COL.amount];
    // 同一則訊息記了好幾筆（例如照片裡的多個品項）：加上序號區分
    var n = (seen[key] = (seen[key] || 0) + 1);
    if (n > 1) key += '#' + n;
    out.push({ key: key, index: index, row: r });
  });
  return out;
}

function pullWebEntries_(since) {
  var start = /^\d{4}-\d{2}-\d{2}$/.test(String(since || '')) ? String(since) : Utilities.formatDate(new Date(), TIMEZONE, 'yyyy') + '-01-01';
  var keyed = ledgerKeyedRows_().filter(function (k) {
    return k.row[COL.date] >= start;
  });
  var truncated = keyed.length > WEB_PULL_MAX;
  if (truncated) keyed = keyed.slice(-WEB_PULL_MAX);
  var entries = keyed.map(function (k) {
    var r = k.row;
    var recordedAt = rowRecordedAt_(r);
    return {
      key: k.key,
      recordedAt: recordedAt,
      date: r[COL.date],
      category: String(r[COL.category] || ''),
      item: String(r[COL.item] || ''),
      amount: Math.round(Number(r[COL.amount]) || 0),
      recorder: String(r[COL.recorder] || ''),
      note: String(r[COL.note] || ''),
      source: String(r[COL.source] || ''),
      payment: String(r[COL.payment] || '')
    };
  });
  return { ok: true, since: start, entries: entries, truncated: truncated };
}

/**
 * 手機刪除一筆已同步的帳：用 key 找到那一列，日期和金額也要一樣才刪（避免刪錯）。
 * 找不到（例如已經在 LINE 或試算表刪掉了）也算成功，手機照樣刪掉。
 */
function deleteWebEntry_(body) {
  var key = String(body.key || '');
  if (!key) return { ok: false, error: '缺少編號' };
  var hit = null;
  ledgerKeyedRows_().some(function (k) {
    if (k.key !== key) return false;
    hit = k;
    return true;
  });
  if (!hit) return { ok: true, deleted: false };
  var r = hit.row;
  if (String(r[COL.date]) !== String(body.date || '') || Math.round(Number(r[COL.amount])) !== Math.round(Number(body.amount))) {
    return { ok: false, error: '試算表裡這筆的日期或金額不一樣，請先按「立即同步」再刪' };
  }
  getLedgerSheet_().deleteRow(hit.index + 2);
  return { ok: true, deleted: true };
}

// ===== 固定支出／固定收入：手機直接修改 =====

function webRecurringSheet_() {
  var today = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
  ensureRecurringSheet_(today);
  var sheet = getSpreadsheet_().getSheetByName(RECURRING_SHEET_NAME);
  if (String(sheet.getRange(1, RCOL.owner + 1).getValue() || '') === '') sheet.getRange(1, RCOL.owner + 1).setValue('成員');
  return sheet;
}

/** 清單，每項帶列號（row），修改、刪除時用來找回同一列。 */
function webRecurringItems_() {
  var sheet = webRecurringSheet_();
  var last = sheet.getLastRow();
  if (last < 2) return [];
  var items = [];
  sheet.getRange(2, 1, last - 1, RECURRING_HEADERS.length).getValues().forEach(function (r, i) {
    var item = readRecurringRow_(r);
    if (!item) return;
    item.row = i + 2;
    // 金額空白＝不固定（只提醒）
    item.amount = String(r[RCOL.amount]).trim() === '' ? null : item.amount;
    items.push(item);
  });
  return items;
}

/** 確認 row 那一列還是原本那一項（避免別人同時改過、刪過而改錯列）。 */
function webRecurringRowMatches_(sheet, row, name) {
  row = Math.round(Number(row));
  if (!(row >= 2 && row <= sheet.getLastRow())) return false;
  return String(sheet.getRange(row, RCOL.name + 1).getValue()).trim() === String(name || '').trim();
}

function saveWebRecurring_(body) {
  var it = body.item || {};
  var name = String(it.name || '').trim().slice(0, 40);
  if (!name) return { ok: false, error: '請填名稱' };
  var category = String(it.category || '其他');
  if (CATEGORIES.indexOf(category) < 0 && category !== INCOME_CATEGORY) return { ok: false, error: '分類不正確' };
  var amount = it.amount === null || it.amount === '' || it.amount === undefined ? '' : Math.round(Number(it.amount));
  if (amount !== '' && !(amount > 0 && amount <= 100000000)) return { ok: false, error: '金額不正確（不固定請留空）' };
  var day = Math.round(Number(it.day));
  if (!(day >= 1 && day <= 31)) return { ok: false, error: '扣款日要是 1～31' };
  var every = Math.round(Number(it.every)) || 1;
  if (!(every >= 1 && every <= 12)) return { ok: false, error: '週期要是 1～12 個月' };
  var owner = String(it.owner || '').trim().slice(0, 30);
  if (owner === '全家' || owner === FAMILY_RECORDER) owner = '';
  var today = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
  var next = /^\d{4}-\d{2}-\d{2}$/.test(String(it.next || '')) ? String(it.next) : firstDueDate_(today, day);
  if (next < today) return { ok: false, error: '下次扣款日不能早於今天' };

  var sheet = webRecurringSheet_();
  var values = [name, amount, category, day, every, next, '是', owner];
  if (body.row) {
    if (!webRecurringRowMatches_(sheet, body.row, body.originalName)) {
      return { ok: false, error: '這一項剛被改過或刪掉了，請重新整理清單再改' };
    }
    sheet.getRange(Math.round(Number(body.row)), 1, 1, RECURRING_HEADERS.length).setValues([values]);
  } else {
    sheet.appendRow(values);
  }
  return { ok: true, items: webRecurringItems_() };
}

function deleteWebRecurring_(body) {
  var sheet = webRecurringSheet_();
  if (!webRecurringRowMatches_(sheet, body.row, body.name)) {
    return { ok: false, error: '這一項剛被改過或刪掉了，請重新整理清單' };
  }
  sheet.deleteRow(Math.round(Number(body.row)));
  return { ok: true, items: webRecurringItems_() };
}
