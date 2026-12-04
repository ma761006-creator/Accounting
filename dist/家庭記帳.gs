// 自動產生，請勿直接修改。原始檔在 gas/，修改後執行 node scripts/bundle.js

// ===== Config.gs =====

/**
 * 設定檔：分類、模型、試算表欄位。
 *
 * 金鑰不要寫在這裡，請放在「專案設定 → 指令碼屬性」：
 *   LINE_CHANNEL_ACCESS_TOKEN  LINE Messaging API 的 Channel access token
 *   GEMINI_API_KEY             （選填）Gemini API 金鑰，設定後改用 AI 解析
 *   ANTHROPIC_API_KEY          （選填）Claude API 金鑰，設定後改用 AI 解析
 *   （兩個都沒設定時，使用免費的規則辨識，見 Rules.gs）
 *   SPREADSHEET_ID             （選填）帳本試算表 ID；若程式是從試算表「擴充功能」建立的可省略
 *   LINE_BOT_USER_ID           （選填）機器人的 userId（U 開頭），設定後只接受送給這個機器人的事件
 */

// 記帳分類。「其他」用來接住不屬於前四類的消費，不需要可以刪掉。
/** 固定支出自動記帳時的記錄人：屬於全家，不屬於任何一位家人。 */
var FAMILY_RECORDER = '🏠 全家';

/** 收入記在同一本帳裡，分類是「收入」；支出的統計都會排除它。 */
var INCOME_CATEGORY = '收入';

var CATEGORIES = ['餐飲', '交通', '日用品', '醫療', '育兒', '旅遊', '娛樂', '寵物', '學費', '其他'];

/**
 * 不算在每月支出的分類：學期才繳一次的大筆費用，放進每月統計、預算、分析會失真。
 * 查詢時另外列出「另計」，今年合計與年度計畫照算。
 */
var NON_MONTHLY_CATEGORIES = ['學費'];

function isNonMonthly_(category) {
  return NON_MONTHLY_CATEGORIES.indexOf(String(category)) >= 0;
}

var CLAUDE_MODEL = 'claude-haiku-5-5';

var SHEET_NAME = '帳本';

var HEADERS = ['記錄時間', '消費日期', '分類', '品項', '金額', '記錄人', '備註', '來源', 'LINE userId', '訊息ID', '支付方式'];

// HEADERS 中各欄的位置（從 0 開始）
var COL = {
  createdAt: 0,
  date: 1,
  category: 2,
  item: 3,
  amount: 4,
  recorder: 5,
  note: 6,
  source: 7,
  userId: 8,
  messageId: 9,
  payment: 10
};

var TIMEZONE = 'Asia/Taipei';

function getProp_(key, required) {
  var value = PropertiesService.getScriptProperties().getProperty(key);
  if (required && !value) {
    throw new Error('缺少指令碼屬性：' + key);
  }
  return value;
}

// ===== Sheet.gs =====

/**
 * Google 試算表讀寫。
 */

function getSpreadsheet_() {
  var id = getProp_('SPREADSHEET_ID', false);
  var ss = id ? SpreadsheetApp.openById(id) : SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error('找不到試算表，請設定指令碼屬性 SPREADSHEET_ID');
  }
  return ss;
}

function getLedgerSheet_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAME);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADERS);
    sheet.setFrozenRows(1);
  } else if (String(sheet.getRange(1, COL.payment + 1).getValue() || '') === '') {
    // 舊帳本補上「支付方式」欄標題（網頁記帳會填現金、信用卡等）
    sheet.getRange(1, COL.payment + 1).setValue(HEADERS[COL.payment]);
  }
  return sheet;
}

/**
 * @param {Array} entries  Claude 解析出的 entries
 * @param {Object} meta    { recorder, userId, messageId, source }
 */
function appendEntries_(entries, meta) {
  var sheet = getLedgerSheet_();
  var now = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
  entries.forEach(function (e) {
    var row = [];
    row[COL.createdAt] = now;
    row[COL.date] = e.date;
    row[COL.category] = e.category;
    row[COL.item] = e.item;
    row[COL.amount] = e.amount;
    row[COL.recorder] = meta.recorder;
    row[COL.note] = e.note;
    row[COL.source] = meta.source;
    row[COL.userId] = meta.userId;
    // 加 ' 讓試算表當文字存，避免 18 位數的訊息 ID 被轉成數字而失去精度
    row[COL.messageId] = "'" + meta.messageId;
    sheet.appendRow(row);
  });
}

/** 讀出所有資料列（不含標題），日期統一轉成 YYYY-MM-DD 字串。 */
function readRows_() {
  var sheet = getLedgerSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var values = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
  return values.map(function (r) {
    var d = r[COL.date];
    if (d instanceof Date) {
      r[COL.date] = Utilities.formatDate(d, TIMEZONE, 'yyyy-MM-dd');
    } else {
      r[COL.date] = String(d);
    }
    return r;
  });
}

/**
 * 統計區間內的花費。keyword 有值時只算品項或備註包含關鍵字的紀錄。
 * @return {{ total: number, count: number, byCategory: Object, byRecorder: Object, rows: Array }}
 *   rows 依日期排序，供列出明細
 */
function summarize_(startDate, endDate, category, keyword) {
  // family：固定支出（全家共同），不算進個人
  // extra：學費這類不算在每月支出的，另外加總
  var result = { total: 0, count: 0, byCategory: {}, byRecorder: {}, family: 0, income: 0, extra: 0, rows: [] };
  var kw = String(keyword || '').toLowerCase();
  readRows_().forEach(function (r) {
    var date = r[COL.date];
    if (date < startDate || date > endDate) return;
    // 收入另外算：查「全部」時只統計支出，另外附上收入總額
    var isIncome = r[COL.category] === INCOME_CATEGORY;
    if (isIncome && category !== INCOME_CATEGORY) {
      if (category === '全部' && !kw) result.income += Number(r[COL.amount]) || 0;
      return;
    }
    if (isNonMonthly_(r[COL.category]) && category !== r[COL.category]) {
      if (category === '全部' && !kw) result.extra += Number(r[COL.amount]) || 0;
      return;
    }
    if (category !== '全部' && r[COL.category] !== category) return;
    if (kw && (String(r[COL.item]) + ' ' + String(r[COL.note])).toLowerCase().indexOf(kw) < 0) return;
    var amount = Number(r[COL.amount]) || 0;
    result.rows.push(r);
    result.total += amount;
    result.count += 1;
    result.byCategory[r[COL.category]] = (result.byCategory[r[COL.category]] || 0) + amount;
    if (r[COL.source] === '固定支出' || r[COL.source] === '固定收入') {
      result.family += amount;
    } else {
      result.byRecorder[r[COL.recorder]] = (result.byRecorder[r[COL.recorder]] || 0) + amount;
    }
  });
  result.rows.sort(function (a, b) {
    return a[COL.date] < b[COL.date] ? -1 : a[COL.date] > b[COL.date] ? 1 : 0;
  });
  return result;
}

/**
 * 刪除這位使用者最近一次記帳（同一則訊息記下的多筆會一起刪除）。
 * @return {Array} 被刪除的資料列；沒有可刪的則回傳空陣列
 */
function deleteLastEntry_(userId) {
  var sheet = getLedgerSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var values = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();

  var targetMessageId = null;
  for (var i = values.length - 1; i >= 0; i--) {
    if (values[i][COL.userId] === userId) {
      targetMessageId = values[i][COL.messageId];
      break;
    }
  }
  if (targetMessageId === null) return [];

  var deleted = [];
  // 由下往上刪，列號才不會跑掉
  for (var j = values.length - 1; j >= 0; j--) {
    if (values[j][COL.userId] === userId && values[j][COL.messageId] === targetMessageId) {
      deleted.unshift(values[j]);
      sheet.deleteRow(j + 2);
    }
  }
  return deleted;
}

// ===== Line.gs =====

/**
 * LINE Messaging API 相關函式。
 */

function lineFetch_(url, options) {
  options = options || {};
  options.headers = options.headers || {};
  options.headers.Authorization = 'Bearer ' + getProp_('LINE_CHANNEL_ACCESS_TOKEN', true);
  options.muteHttpExceptions = true;
  return UrlFetchApp.fetch(url, options);
}

/**
 * @param {Array<{label: string, text: string}>=} quickItems
 *   選填的快速選單按鈕：顯示在輸入框上方，點了就會送出 text，和自己打字一樣。
 */
function replyText_(replyToken, text, quickItems) {
  // LINE 單則文字上限 5000 字
  var message = { type: 'text', text: text.slice(0, 5000) };
  if (quickItems && quickItems.length) {
    // LINE 限制：最多 13 個按鈕，每個標籤最多 20 字
    message.quickReply = {
      items: quickItems.slice(0, 13).map(function (q) {
        return { type: 'action', action: { type: 'message', label: q.label.slice(0, 20), text: q.text } };
      })
    };
  }
  var res = lineFetch_('https://api.line.me/v2/bot/message/reply', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ replyToken: replyToken, messages: [message] })
  });
  if (res.getResponseCode() !== 200) {
    console.error('LINE 回覆失敗 ' + res.getResponseCode() + '：' + res.getContentText());
  }
}

/** 主動推播（會用掉官方帳號每月的免費訊息則數，只用在每日提醒）。 */
function pushText_(to, text) {
  var res = lineFetch_('https://api.line.me/v2/bot/message/push', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ to: to, messages: [{ type: 'text', text: text.slice(0, 5000) }] })
  });
  if (res.getResponseCode() !== 200) {
    console.error('LINE 推播失敗 ' + res.getResponseCode() + '：' + res.getContentText());
  }
}

/** 取得使用者顯示名稱，快取 6 小時。 */
function getDisplayName_(source) {
  var userId = source.userId;
  if (!userId) return '（未知）';

  var cache = CacheService.getScriptCache();
  var cacheKey = 'name:' + userId;
  var cached = cache.get(cacheKey);
  if (cached) return cached;

  var url;
  if (source.type === 'group') {
    url = 'https://api.line.me/v2/bot/group/' + source.groupId + '/member/' + userId;
  } else if (source.type === 'room') {
    url = 'https://api.line.me/v2/bot/room/' + source.roomId + '/member/' + userId;
  } else {
    url = 'https://api.line.me/v2/bot/profile/' + userId;
  }

  var res = lineFetch_(url, { method: 'get' });
  if (res.getResponseCode() !== 200) {
    return '（未知）';
  }
  var name = JSON.parse(res.getContentText()).displayName || '（未知）';
  cache.put(cacheKey, name, 6 * 60 * 60);
  return name;
}

/** 下載使用者傳來的圖片，回傳 { imageBase64, mediaType }。 */
function getImageContent_(message) {
  // 從其他 App 分享的照片可能存在外部網址（contentProvider.type = external），要直接從那裡下載
  var provider = message.contentProvider || {};
  var res = provider.type === 'external' && provider.originalContentUrl
    ? UrlFetchApp.fetch(provider.originalContentUrl, { muteHttpExceptions: true })
    : lineFetch_('https://api-data.line.me/v2/bot/message/' + message.id + '/content', { method: 'get' });
  if (res.getResponseCode() !== 200) {
    // 詳細原因只寫在執行紀錄，不回給使用者
    console.error('下載圖片失敗 ' + res.getResponseCode() + '：' + res.getContentText().slice(0, 500) +
      '｜contentProvider=' + JSON.stringify(provider));
    // LINE 的錯誤說明（例如 Authentication failed）不含金鑰，附在回覆裡方便排查
    var reason = '';
    try {
      reason = JSON.parse(res.getContentText()).message || '';
    } catch (e) {
      reason = res.getContentText().slice(0, 100);
    }
    throw new Error('照片下載失敗（' + res.getResponseCode() + (reason ? '：' + reason : '') + '）');
  }
  var blob = res.getBlob();
  return {
    imageBase64: Utilities.base64Encode(blob.getBytes()),
    mediaType: blob.getContentType() || 'image/jpeg'
  };
}

// ===== Rules.gs =====

/**
 * 不用 AI 的規則辨識：沒有設定任何 AI 金鑰時使用，完全免費。
 *
 * 記帳格式：[日期] 品項 金額 [分類]，多筆用「、」「，」或換行隔開
 *   午餐 120 / 昨天 加油 1200 / 10/8 全聯 560 / 掛號 150 醫療 / 加油 1200、停車 60
 * 查詢格式：今天、本週、本月、上月、今年，可加分類或關鍵字（「本月 餐飲」「全聯花多少」），加「明細」列出每一筆
 *
 * 分類依關鍵字判斷，可在試算表的「關鍵字」工作表自行新增（優先於內建關鍵字）。
 */

var KEYWORD_SHEET_NAME = '關鍵字';

// 以函式回傳而不是全域變數：Apps Script 依檔案順序載入
function getDefaultKeywords_() {
  return {
    '餐飲': [
      '早餐', '午餐', '晚餐', '宵夜', '早午餐', '點心', '零食', '飲料', '咖啡', '手搖', '珍奶', '茶',
      '便當', '麵', '飯', '火鍋', '水果', '買菜', '菜市場', '外送', 'ubereats', 'foodpanda',
      '食材', '生鮮', '魚', '肉', '蛋', '蔬菜', '青菜', '豆腐', '牛奶',
      '麥當勞', '肯德基', '摩斯', '星巴克',
      '7-11', '711', '7－11', '小七', '統一超商', '全家', '萊爾富'
    ],
    '交通': [
      '中油', '台塑石油', '加油', '油錢', '停車', '捷運', '公車', '客運', '高鐵', '台鐵', '火車',
      '計程車', '小黃', 'uber', '過路費', 'etag', '悠遊卡', '一卡通', '保養', '洗車'
    ],
    '日用品': [
      '全聯', '家樂福', '好市多', 'costco', '屈臣氏', '康是美', '寶雅', '大創',
      '衛生紙', '洗衣精', '洗碗精', '牙膏', '牙刷', '洗髮精', '沐浴乳', '垃圾袋', '清潔', '電池'
    ],
    '學費': ['學費', '學分費', '學雜費', '註冊費', '學貸'],
    '育兒': [
      '尿布', '紙尿褲', '奶粉', '奶瓶', '奶嘴', '副食品', '嬰兒', '寶寶', '幼兒', '兒童', '童裝', '童鞋',
      '玩具', '繪本', '托嬰', '保母', '褓姆', '幼兒園', '幼稚園', '安親班', '才藝', '補習',
      '親子', '麗嬰房', '玩具反斗城'
    ],
    '旅遊': [
      '旅遊', '旅行', '出國', '機票', '住宿', '飯店', '旅館', '民宿', '訂房', 'agoda', 'booking', 'airbnb',
      '旅行社', '行程', '伴手禮', '露營', '溫泉', '雄獅', '易遊網', 'klook', 'kkday'
    ],
    '寵物': [
      '寵物', '毛孩', '狗狗', '貓咪', '飼料', '貓砂', '尿墊', '貓罐', '狗罐', '主食罐', '寵物零食', '逗貓棒',
      '獸醫', '動物醫院', '寵物美容', '寵物旅館', '結紮', '驅蟲', '除蚤', '心絲蟲', '狂犬病', '東森寵物', '魚缸'
    ],
    '娛樂': [
      '電影', '威秀', '國賓', 'ktv', '錢櫃', '好樂迪', '遊樂園', '樂園', '展覽', '演唱會', '門票', '健身',
      '游泳', '運動中心', '球場', '遊戲', 'switch', 'steam', 'netflix', 'spotify', 'youtube', 'disney',
      '桌遊', '漫畫', '書店', '誠品'
    ],
    // 收入：拿到的錢，不算在支出統計裡
    '收入': ['收入', '薪水', '薪資', '獎金', '年終', '股利', '分紅', '入帳', '進帳'],
    '醫療': [
      '掛號', '看診', '診所', '醫院', '藥局', '藥', '牙醫', '牙科', '保健', '維他命', '眼科', '復健', '疫苗'
    ]
  };
}

/**
 * 多筆黏在一起沒有分隔：「晚餐$150晚餐義大利麵$205飲料$120」→ 每個金額後面補「、」。
 * 只在有兩個以上「$金額」時處理，避免動到一般句子。
 */
function splitDollarEntries_(text) {
  var s = String(text);
  if ((s.match(/\$\s*\d/g) || []).length < 2) return s;
  return s.replace(/((?:NT)?\$\s*\d[\d,]*(?:\.\d+)?)(?=\s*[^\s\d、，,；;\n.])/gi, '$1、');
}

/**
 * 「晚餐150晚餐義大利麵205」：金額後面直接接下一個品項（中文字）就拆開。
 * 「7-11咖啡」「3杯」「5號」這類數字不拆。
 */
function splitGluedEntries_(t) {
  if (!/\d\s*(元|塊錢|塊)?$/.test(t)) return t;
  return t.replace(/(^|[^\d\-\/.:])(\d{2,}(?:\.\d+)?)(\s*(?:元|塊錢|塊))?(?=[\u4e00-\u9fff])(?![元塊號日月年點個次份杯片包瓶罐顆張件盒入折倍歲樓分秒週人支條台公斤克])/g,
    function (all, pre, num, unit) {
      return pre + num + (unit || '') + '、';
    });
}

function parseWithRules_(text, today) {
  var t = normalizeText_(splitDollarEntries_(text));
  var analysis = parseAnalysis_(t, today);
  if (analysis) {
    return { intent: 'analysis', entries: [], query: analysis };
  }
  var query = parseQuery_(t, today);
  if (query) {
    return { intent: 'query', entries: [], query: query };
  }

  var keywords = loadKeywords_();
  var segments = splitGluedEntries_(t).split(/[、，,；;\n]+/).map(function (s) {
    return s.trim();
  }).filter(function (s) {
    return s;
  });

  var entries = [];
  var statedTotal = null;
  for (var i = 0; i < segments.length; i++) {
    // 「金額1125元」「合計 1125」這類總計行不是另一筆消費，只拿來核對
    var totalLine = segments[i].match(/^(金額|合計|總計|總共|共計|小計|總額|共|total)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(元|塊錢|塊)?$/i);
    if (totalLine && segments.length > 1) {
      statedTotal = Math.round(Number(totalLine[2]));
      continue;
    }
    var entry = parseEntry_(segments[i], today, keywords);
    // 有任何一段看不懂就當作不是記帳，避免把聊天內容誤記
    if (!entry) {
      return { intent: 'other', entries: [], query: emptyQuery_(today) };
    }
    entries.push(entry);
  }
  if (entries.length === 0) {
    return { intent: 'other', entries: [], query: emptyQuery_(today) };
  }
  return { intent: 'record', entries: entries, query: emptyQuery_(today), statedTotal: statedTotal };
}

function emptyQuery_(today) {
  return { start_date: today, end_date: today, category: '全部', keyword: '', detail: false };
}

/** 全形數字與符號轉半形、去掉千分位與貨幣符號。 */
function normalizeText_(text) {
  return String(text)
    .replace(/[０-９]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    })
    .replace(/[／]/g, '/')
    .replace(/[－]/g, '-')
    .replace(/[．]/g, '.')
    .replace(/　/g, ' ')
    .replace(/(\d),(?=\d{3}(\D|$))/g, '$1')
    .replace(/NT\$|\$/gi, ' ')
    .trim();
}

/** 解析一筆「[日期] 品項 金額 [分類]」，不符合格式回傳 null。 */
var UNSPECIFIED_ITEM = '未說明';

function parseEntry_(segment, today, keywords) {
  // 「我今天花了120元」：去掉開頭的「我」，讓後面的日期能被認出來
  var s = segment.replace(/^我\s*/, '');

  var date = today;
  var dateMatch = matchDatePrefix_(s, today) || matchMonthPrefix_(s, today);
  if (dateMatch) {
    date = dateMatch.date;
    s = s.slice(dateMatch.length).trim();
  }

  var category = null;
  var tokens = s.split(/\s+/);
  var cats = CATEGORIES.concat([INCOME_CATEGORY]);
  if (tokens.length > 1 && cats.indexOf(tokens[tokens.length - 1]) >= 0) {
    category = tokens.pop();
  } else if (tokens.length > 1 && cats.indexOf(tokens[0]) >= 0) {
    category = tokens.shift();
  }
  s = tokens.join(' ');

  // 金額必須在最後，例如「午餐 120」「午餐120元」
  var m = s.match(/^(.*?)\s*(\d+(?:\.\d+)?)\s*(元|塊錢|塊)?$/);
  if (!m) return null;
  var item = m[1].trim();
  var amount = Math.round(Number(m[2]));
  // 「午餐花了120」→ 品項「午餐」；「花了120」沒說用途 → 品項「未說明」，回覆時請記帳的人補上
  var spentWord = /(花了|花掉|用了|付了|買了|共花|總共)$/;
  if (spentWord.test(item)) {
    item = item.replace(spentWord, '').trim() || UNSPECIFIED_ITEM;
  }
  // 「買咖啡」→「咖啡」；只剩一個字時保留（「買菜」）
  item = item.replace(/^(買了?|去|在)\s*(?=\S{2,})/, '');
  // 「本月 7-11」這類被數字切開的品項不算記帳
  if (!item || /[-~～]$/.test(item) || !(amount > 0)) return null;

  return {
    date: date,
    category: category || guessCategory_(item, keywords),
    item: item,
    amount: amount,
    note: ''
  };
}

/** 開頭的日期：今天、昨天、前天、10/8、10月8日、2026-10-08。 */
function matchDatePrefix_(s, today) {
  var relative = { '今天': 0, '昨天': -1, '前天': -2 };
  for (var word in relative) {
    if (s.indexOf(word) === 0) {
      return { date: addDays_(today, relative[word]), length: word.length };
    }
  }

  var full = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})(?=\s|[^\d]|$)/);
  if (full) {
    return { date: ymd_(+full[1], +full[2], +full[3]), length: full[0].length };
  }

  var md = s.match(/^(\d{1,2})(?:\/|月)(\d{1,2})日?(?=\s|[^\d]|$)/);
  if (md) {
    var year = +today.slice(0, 4);
    var date = ymd_(year, +md[1], +md[2]);
    // 比今天晚的日期當作去年
    if (date > today) date = ymd_(year - 1, +md[1], +md[2]);
    return { date: date, length: md[0].length };
  }
  return null;
}

/** 查詢的月份：「9月」「9月份」「2026年9月」→ 那個月 1 號到月底（本月到今天；比今天晚就當作去年）。 */
function matchMonthRange_(s, today) {
  var m = s.match(/^(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月份?(?![\d號日])/);
  if (!m || +m[2] < 1 || +m[2] > 12) return null;
  var month = +m[2];
  var y = m[1] ? +m[1] : +today.slice(0, 4);
  var start = ymd_(y, month, 1);
  if (!m[1] && start > today) {
    y -= 1;
    start = ymd_(y, month, 1);
  }
  var end = ymd_(y, month, daysInMonth_(y, month));
  if (end > today) end = today;
  return { range: [start, end], length: m[0].length };
}

/** 開頭只有月份：「9月薪水」「3月份電費」→ 那個月的同一天（比今天晚就當作去年）。 */
function matchMonthPrefix_(s, today) {
  var m = s.match(/^(\d{1,2})月份?(?![\d號日])\s*/);
  if (!m || +m[1] < 1 || +m[1] > 12) return null;
  return { date: monthDate_(+m[1], today, today), length: m[0].length };
}

/** 把 baseDate 換到指定月份的同一天（月底自動調整）；比今天晚就當作去年。 */
function monthDate_(month, baseDate, today) {
  var day = +String(baseDate).slice(8, 10) || 1;
  var make = function (y) {
    return ymd_(y, month, Math.min(day, daysInMonth_(y, month)));
  };
  var y = +today.slice(0, 4);
  return make(y) > today ? make(y - 1) : make(y);
}

/**
 * 查詢：今天、昨天、本週、本月、上月、今年、查詢，可加分類或關鍵字，加「明細」會列出每一筆。
 *   本月 / 本月 餐飲 / 上個月餐飲多少 / 全聯花多少 / 本月 全聯 / 本月 明細 / 7-11 明細
 */
function parseQuery_(t, today) {
  var plain = t.replace(/[?？!！。]/g, '').trim();
  if (!plain) return null;
  var detail = /明細|清單/.test(plain);
  var s = plain.replace(/明細|清單/g, ' ').trim();
  var withoutSuffix = s.replace(/(花了?多少錢?|多少錢?|花費|統計|支出)$/, '').trim();
  var askedHowMuch = withoutSuffix !== s;
  s = withoutSuffix;
  // 有「花多少」「明細」這類字眼，才確定是查詢
  var explicit = askedHowMuch || detail;
  if (explicit) {
    // 「我這個月花多少錢」「我們家今天總共花多少」：去掉主詞和「總共」，不然會被當成搜尋字
    s = s.replace(/^(我們家|我們|我家|全家|家裡|大家|我)\s*/, '').replace(/\s*(總共|一共|全部|共)$/, '').trim();
    if (s === '全部' || s === '總共') s = '';
  }

  var category = '全部';
  var tokens = s.split(/\s+/).filter(function (p) {
    if (!p) return false;
    if (CATEGORIES.indexOf(p) >= 0 || p === INCOME_CATEGORY) {
      category = p;
      return false;
    }
    return true;
  });
  // 也接受「上個月餐飲」這種沒有空白的寫法
  if (category === '全部' && tokens.length) {
    var last = tokens[tokens.length - 1];
    CATEGORIES.concat([INCOME_CATEGORY]).forEach(function (c) {
      if (category === '全部' && last.length > c.length && last.slice(-c.length) === c) {
        category = c;
        tokens[tokens.length - 1] = last.slice(0, -c.length);
      }
    });
  }

  var y = +today.slice(0, 4);
  var mo = +today.slice(5, 7);
  var monthStart = ymd_(y, mo, 1);
  var lastMonth = [ymd_(mo === 1 ? y - 1 : y, mo === 1 ? 12 : mo - 1, 1), addDays_(monthStart, -1)];
  var periods = {
    '今天': [today, today],
    '昨天': [addDays_(today, -1), addDays_(today, -1)],
    '本週': [startOfWeek_(today), today],
    '這週': [startOfWeek_(today), today],
    '這禮拜': [startOfWeek_(today), today],
    '上週': [addDays_(startOfWeek_(today), -7), addDays_(startOfWeek_(today), -1)],
    '上禮拜': [addDays_(startOfWeek_(today), -7), addDays_(startOfWeek_(today), -1)],
    '本月': [monthStart, today],
    '這個月': [monthStart, today],
    '上月': lastMonth,
    '上個月': lastMonth,
    '今年': [ymd_(y, 1, 1), today],
    '查詢': [monthStart, today]
  };
  var periodWords = Object.keys(periods).sort(function (a, b) {
    return b.length - a.length;
  });

  var range = null;
  var keyword = '';
  var monthHit = tokens.length ? matchMonthRange_(tokens.join(' '), today) : null;
  if (monthHit && (monthHit.length === tokens[0].length || explicit)) {
    // 「9月」「9月 餐飲」「2026年9月 明細」「9月全聯花多少」
    range = monthHit.range;
    keyword = tokens.join(' ').slice(monthHit.length).trim();
  } else if (tokens.length && periods.hasOwnProperty(tokens[0])) {
    // 「本月」「本月 全聯」
    range = periods[tokens[0]];
    keyword = tokens.slice(1).join(' ');
  } else if (explicit) {
    // 「這個月花多少」「全聯花多少」「7-11 明細」
    var joined = tokens.join(' ');
    for (var i = 0; i < periodWords.length; i++) {
      if (joined.indexOf(periodWords[i]) === 0) {
        range = periods[periodWords[i]];
        keyword = joined.slice(periodWords[i].length).trim();
        break;
      }
    }
    if (!range) {
      range = [monthStart, today];
      keyword = joined;
    }
  } else if (tokens.length === 0 && category !== '全部') {
    // 只傳分類名稱「醫療」
    range = [monthStart, today];
  } else {
    return null;
  }

  // 「昨天 加油 1200」是記帳不是查詢
  if (!explicit && /\d+(\.\d+)?\s*(元|塊錢|塊)?$/.test(keyword)) return null;

  return { start_date: range[0], end_date: range[1], category: category, keyword: keyword, detail: detail };
}

function guessCategory_(item, keywords) {
  var lower = item.toLowerCase();
  for (var i = 0; i < keywords.length; i++) {
    if (lower.indexOf(keywords[i].word) >= 0) return keywords[i].category;
  }
  return '其他';
}

/** 合併試算表「關鍵字」工作表與內建關鍵字，自訂的優先，同來源中長的關鍵字優先。 */
function loadKeywords_() {
  var custom = readCustomKeywords_();
  var builtIn = [];
  var defaults = getDefaultKeywords_();
  Object.keys(defaults).forEach(function (category) {
    defaults[category].forEach(function (word) {
      builtIn.push({ word: word.toLowerCase(), category: category });
    });
  });
  var byLength = function (a, b) {
    return b.word.length - a.word.length;
  };
  return custom.sort(byLength).concat(builtIn.sort(byLength));
}

function readCustomKeywords_() {
  var sheet = getSpreadsheet_().getSheetByName(KEYWORD_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, 2).getValues()
    .filter(function (r) {
      return String(r[0]).trim() && !/^（例）/.test(String(r[0]).trim()) && CATEGORIES.indexOf(String(r[1]).trim()) >= 0;
    })
    .map(function (r) {
      return { word: String(r[0]).trim().toLowerCase(), category: String(r[1]).trim() };
    });
}

/** 建立「關鍵字」工作表（setup 時呼叫）。 */
/**
 * 用 LINE 管理自訂關鍵字：
 *   關鍵字                → 列出自訂關鍵字
 *   關鍵字 健身房 其他      → 品項有「健身房」就歸到「其他」（已存在就更新）
 *   健身房 歸類到 醫療      → 同上
 *   關鍵字 刪除 健身房      → 刪除
 * 不是關鍵字指令回傳 null。
 */
function parseKeywordCommand_(text) {
  var t = normalizeText_(text).trim();
  var catPattern = '(' + CATEGORIES.join('|') + ')';
  var natural = t.match(new RegExp('^(.+?)\\s*(?:歸類到|歸類為|歸類|歸到|分類到|分類為|分到)\\s*' + catPattern + '$'));
  // 「這筆歸類到交通」是要改某一筆帳，不是新增關鍵字
  if (natural && !/^(這|那|剛剛|剛才|最近|上一|前一)/.test(natural[1])) {
    return { action: 'upsert', word: natural[1].trim(), category: natural[2] };
  }

  var m = t.match(/^(?:關鍵字|關鍵詞)\s*(.*)$/);
  if (!m) return null;
  var rest = m[1].trim();
  if (!rest || /^(清單|列表|查詢|有哪些)$/.test(rest)) return { action: 'list' };
  var del = rest.match(/^(?:刪除|移除)\s*(.+)$/);
  if (del) return { action: 'delete', word: del[1].trim() };
  var add = rest.match(new RegExp('^(.+?)\\s*[=＝:：→]?\\s*' + catPattern + '$'));
  if (add && add[1].trim()) return { action: 'upsert', word: add[1].trim(), category: add[2] };
  return { action: 'invalid' };
}

function keywordUsage_() {
  return [
    '自訂分類關鍵字的用法：',
    '・關鍵字 健身房 其他 → 品項有「健身房」就記成其他',
    '・健身房 歸類到 醫療 → 同上，換成醫療',
    '・關鍵字 刪除 健身房',
    '・關鍵字 → 看目前的自訂關鍵字',
    '',
    '分類：' + CATEGORIES.join('、')
  ].join('\n');
}

function applyKeywordCommand_(cmd) {
  if (cmd.action === 'invalid') return keywordUsage_();
  ensureKeywordSheet_();
  var sheet = getSpreadsheet_().getSheetByName(KEYWORD_SHEET_NAME);
  if (cmd.action === 'list') {
    var list = readCustomKeywords_();
    if (!list.length) return '目前沒有自訂關鍵字。\n\n' + keywordUsage_();
    return '🏷️ 自訂關鍵字（優先於內建）\n' + list.map(function (k) {
      return '・' + k.word + ' → ' + k.category;
    }).join('\n') + '\n\n新增：關鍵字 健身房 其他｜刪除：關鍵字 刪除 健身房';
  }

  var target = cmd.word.toLowerCase();
  var row = 0;
  if (sheet.getLastRow() >= 2) {
    var words = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
    for (var i = 0; i < words.length; i++) {
      if (String(words[i][0]).trim().toLowerCase() === target) {
        row = i + 2;
        break;
      }
    }
  }
  if (cmd.action === 'delete') {
    if (!row) return '找不到關鍵字「' + cmd.word + '」。傳「關鍵字」可以看目前的清單。';
    sheet.deleteRow(row);
    return '🗑️ 已刪除關鍵字「' + cmd.word + '」';
  }
  if (row) {
    sheet.getRange(row, 1, 1, 2).setValues([[cmd.word, cmd.category]]);
  } else {
    sheet.appendRow([cmd.word, cmd.category]);
  }
  return '🏷️ 已' + (row ? '更新' : '新增') + '關鍵字：' + cmd.word + ' → ' + cmd.category +
    '\n之後品項有「' + cmd.word + '」就會記成' + cmd.category + '（AI 記帳也一樣）。\n已經記好的帳不會改，要改請傳「修改 ' + cmd.category + '」。';
}

/** AI 記帳後套用自訂關鍵字：家人設定的分類優先於 AI 的判斷。 */
function applyCustomKeywords_(entries) {
  var custom = readCustomKeywords_().sort(function (a, b) {
    return b.word.length - a.word.length;
  });
  if (!custom.length) return entries;
  entries.forEach(function (e) {
    if (e.category === INCOME_CATEGORY) return;
    var text = (e.item + ' ' + (e.note || '')).toLowerCase();
    for (var i = 0; i < custom.length; i++) {
      if (text.indexOf(custom[i].word) >= 0) {
        e.category = custom[i].category;
        break;
      }
    }
  });
  return entries;
}

function ensureKeywordSheet_() {
  var ss = getSpreadsheet_();
  if (ss.getSheetByName(KEYWORD_SHEET_NAME)) return;
  var sheet = ss.insertSheet(KEYWORD_SHEET_NAME);
  sheet.appendRow(['關鍵字', '分類']);
  sheet.appendRow(['（例）菜市場', '餐飲']);
  sheet.setFrozenRows(1);
}

function ymd_(y, m, d) {
  var date = new Date(Date.UTC(y, m - 1, d));
  return date.toISOString().slice(0, 10);
}

function addDays_(ymd, n) {
  var date = new Date(ymd + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
}

/** 本週一。 */
function startOfWeek_(ymd) {
  var day = new Date(ymd + 'T00:00:00Z').getUTCDay(); // 0 = 週日
  return addDays_(ymd, day === 0 ? -6 : 1 - day);
}

// ===== Recurring.gs =====

/**
 * 固定支出：房租、水電這類定期的花費。
 *
 * 試算表「固定支出」工作表每列一項：
 *   名稱 | 金額 | 分類 | 扣款日 | 每幾個月 | 下次扣款日 | 啟用 | 成員
 * - 成員：設定的家人。不同家人可以有同名的項目（例如各自的薪水、電話費）；空白代表全家共用。
 * - 金額有填：到了下次扣款日自動記帳。
 * - 金額空白（例如每期不同的水電費）：只提醒，繳費後再自己記。
 * - 扣款前一天會在群組提醒。
 *
 * dailyJob 由 setup 建立的每日觸發條件執行（每天早上 8 點左右）。
 */

var RECURRING_SHEET_NAME = '固定支出';
var RECURRING_HEADERS = ['名稱', '金額', '分類', '扣款日', '每幾個月', '下次扣款日', '啟用', '成員'];
var RCOL = { name: 0, amount: 1, category: 2, day: 3, every: 4, next: 5, enabled: 6, owner: 7 };

/** 「薪水（媽媽）」；全家共用的只顯示名稱。 */
function recurringLabel_(item) {
  return item.owner ? item.name + '（' + item.owner + '）' : item.name;
}

/** 每日執行：自動記帳到期的固定支出，並提醒明天要扣款的項目。 */
function dailyJob() {
  var today = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
  var messages = withLock_(function () {
    return processRecurring_(today);
  });
  if (messages.length === 0) return;

  var target = getProp_('NOTIFY_TARGET_ID', false);
  if (!target) {
    console.log('尚未設定通知對象（把機器人加入群組後會自動設定）：\n' + messages.join('\n'));
    return;
  }
  pushText_(target, messages.join('\n\n'));
}

/** @return {Array<string>} 要通知的訊息 */
function processRecurring_(today) {
  var sheet = getSpreadsheet_().getSheetByName(RECURRING_SHEET_NAME);
  if (!sheet || sheet.getLastRow() < 2) return [];

  var tomorrow = addDays_(today, 1);
  var values = sheet.getRange(2, 1, sheet.getLastRow() - 1, RECURRING_HEADERS.length).getValues();
  var messages = [];

  values.forEach(function (r, i) {
    var item = readRecurringRow_(r);
    if (!item) return;
    var rowNumber = i + 2;

    if (!item.next) {
      item.next = firstDueDate_(today, item.day);
      sheet.getRange(rowNumber, RCOL.next + 1).setValue(item.next);
    }

    // 到期（含之前漏掉的）就記帳並排到下一期；最多補 12 期避免設定錯誤時跑太多次
    var guard = 0;
    while (item.next <= today && guard < 12) {
      guard++;
      var isIncome = item.category === INCOME_CATEGORY;
      if (item.amount > 0) {
        appendEntries_([{
          date: item.next,
          category: item.category,
          item: item.name,
          amount: item.amount,
          note: isIncome ? '固定收入自動記帳' : '固定支出自動記帳'
        }], {
          // 記錄人寫設定的家人（全家共用的寫「全家」）；查詢時固定收支一律歸在全家
          recorder: item.owner || FAMILY_RECORDER,
          userId: '',
          messageId: 'recurring:' + item.name + ':' + item.owner + ':' + item.next,
          source: isIncome ? '固定收入' : '固定支出'
        });
        messages.push((isIncome ? '💰 已自動記收入：' : '🔁 已自動記帳：') + recurringLabel_(item) + ' $' + formatMoney_(item.amount) + '（' + item.next + '）');
      } else if (isIncome) {
        messages.push('📅 今天是「' + recurringLabel_(item) + '」入帳日，金額不固定。\n入帳後請傳「收入 ' + item.name + ' 金額」。');
      } else {
        messages.push('📅 今天是「' + recurringLabel_(item) + '」繳費日，金額不固定。\n繳費後請傳「' + item.name + ' 金額」記帳。');
      }
      item.next = addMonths_(item.next, item.every, item.day);
      sheet.getRange(rowNumber, RCOL.next + 1).setValue(item.next);
    }

    if (item.next === tomorrow && item.category !== INCOME_CATEGORY) {
      var amountText = item.amount > 0 ? ' $' + formatMoney_(item.amount) : '';
      messages.push('⏰ 提醒：明天（' + tomorrow + '）要繳「' + recurringLabel_(item) + '」' + amountText);
    }
  });
  return messages;
}

/** 把一列轉成物件；未啟用或名稱空白回傳 null。 */
function readRecurringRow_(r) {
  var name = String(r[RCOL.name]).trim();
  var enabled = String(r[RCOL.enabled]).trim();
  if (!name || ['否', 'N', 'n', 'FALSE', 'false', '0'].indexOf(enabled) >= 0) return null;
  if (r[RCOL.enabled] === false) return null;

  var day = Math.round(Number(r[RCOL.day]));
  if (!(day >= 1 && day <= 31)) return null;
  var every = Math.round(Number(r[RCOL.every])) || 1;
  var category = String(r[RCOL.category]).trim();
  var next = r[RCOL.next];
  if (next instanceof Date) {
    next = Utilities.formatDate(next, TIMEZONE, 'yyyy-MM-dd');
  } else {
    next = /^\d{4}-\d{2}-\d{2}$/.test(String(next).trim()) ? String(next).trim() : '';
  }

  return {
    name: name,
    amount: Math.round(Number(r[RCOL.amount])) || 0,
    category: CATEGORIES.indexOf(category) >= 0 || category === INCOME_CATEGORY ? category : '其他',
    day: day,
    every: Math.max(1, every),
    next: next,
    owner: String(r[RCOL.owner] || '').trim()
  };
}

/** 從今天起算，第一個「每月 day 號」（今天就是扣款日則為今天）。 */
function firstDueDate_(today, day) {
  var y = +today.slice(0, 4);
  var m = +today.slice(5, 7);
  var thisMonth = ymd_(y, m, Math.min(day, daysInMonth_(y, m)));
  return thisMonth >= today ? thisMonth : addMonths_(thisMonth, 1, day);
}

/** 加 n 個月，日期固定為 day 號（該月沒有這天就用月底）。 */
function addMonths_(ymd, n, day) {
  var y = +ymd.slice(0, 4);
  var m = +ymd.slice(5, 7) + n;
  y += Math.floor((m - 1) / 12);
  m = (((m - 1) % 12) + 12) % 12 + 1;
  return ymd_(y, m, Math.min(day, daysInMonth_(y, m)));
}

function daysInMonth_(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 「每月 5 號」「每 2 個月 20 號」「每年 3/15」 */
function cycleText_(item) {
  if (item.every === 12 && item.next) return '每年 ' + (+item.next.slice(5, 7)) + '/' + item.day;
  return (item.every === 1 ? '每月' : '每 ' + item.every + ' 個月') + ' ' + item.day + ' 號';
}

/** 「10/2 扣款、每 2 個月一次」：從那次扣款日往後推，找出今天以後的第一次。 */
function nextFromAnchor_(today, month, day, every) {
  var y = +today.slice(0, 4);
  var next = ymd_(y, month, Math.min(day, daysInMonth_(y, month)));
  // 說的日期還沒到，就是下次扣款日；已經過了就往後推週期
  while (next < today) next = addMonths_(next, every, day);
  return next;
}

/** 從今天起算，下一個「month 月 day 號」。 */
function nextYearlyDate_(today, month, day) {
  var y = +today.slice(0, 4);
  var thisYear = ymd_(y, month, Math.min(day, daysInMonth_(y, month)));
  return thisYear >= today ? thisYear : ymd_(y + 1, month, Math.min(day, daysInMonth_(y + 1, month)));
}

/** 列出固定支出；filterName 有值時只列那一項。 */
function formatRecurringList_(filterName) {
  var items = listRecurringItems_().filter(function (item) {
    return !filterName || item.name === filterName;
  });
  if (items.length === 0) {
    return '目前沒有固定支出。\n' + recurringUsage_();
  }
  var line = function (item) {
    var amount = item.amount > 0 ? '$' + formatMoney_(item.amount) : '金額不固定（只提醒）';
    return '・' + recurringLabel_(item) + '｜' + amount + '｜' + cycleText_(item) + '｜下次 ' + (item.next || '未設定');
  };
  var expenses = items.filter(function (item) {
    return item.category !== INCOME_CATEGORY;
  });
  var incomes = items.filter(function (item) {
    return item.category === INCOME_CATEGORY;
  });
  var parts = [];
  if (expenses.length) parts.push('🔁 固定支出\n' + expenses.map(line).join('\n'));
  if (incomes.length) parts.push('💰 固定收入\n' + incomes.map(line).join('\n'));
  var footer = filterName ? '' : '\n\n新增或修改：「固定支出 Netflix 390 每月15號」「固定收入 薪水 85000 每月5號」\n刪除：「固定支出 刪除 Netflix」';
  return parts.join('\n\n') + footer;
}

/** 建立「固定支出」工作表，預設放房租和水電（金額、扣款日請改成實際的）。 */
function ensureRecurringSheet_(today) {
  var ss = getSpreadsheet_();
  if (ss.getSheetByName(RECURRING_SHEET_NAME)) return;
  var sheet = ss.insertSheet(RECURRING_SHEET_NAME);
  sheet.appendRow(RECURRING_HEADERS);
  // 房租：金額請填上；水電：台灣多為兩個月一期且金額不固定，預設只提醒
  sheet.appendRow(['房租', '', '其他', 5, 1, firstDueDate_(today, 5), '是', '']);
  sheet.appendRow(['水電', '', '其他', 20, 2, firstDueDate_(today, 20), '是', '']);
  sheet.setFrozenRows(1);
}

/** 建立每天早上執行 dailyJob 的觸發條件（已存在就略過）。 */
function ensureDailyTrigger_() {
  var exists = ScriptApp.getProjectTriggers().some(function (t) {
    return t.getHandlerFunction() === 'dailyJob';
  });
  if (exists) return;
  ScriptApp.newTrigger('dailyJob').timeBased().everyDays(1).atHour(8).inTimezone(TIMEZONE).create();
}

/**
 * 解析「固定支出」開頭的指令，不是這類指令回傳 null。
 *   固定支出                         → 列出
 *   固定支出 Netflix 390 每月15號     → 新增或更新
 *   固定支出 電費 不固定 每2個月 20號 → 金額不固定（只提醒）
 *   固定支出 房租 16000               → 只改金額
 *   固定支出 刪除 Netflix             → 刪除
 * 「訂閱」開頭也可以。
 */
var LAST_RECURRING_KEY = 'lastrec:';

/** 10 分鐘內剛新增的固定支出（給「刪除」用），沒有回傳 null。 */
function takeLastRecurring_(userId) {
  var cache = CacheService.getScriptCache();
  var raw = userId ? cache.get(LAST_RECURRING_KEY + userId) : null;
  if (!raw) return null;
  cache.remove(LAST_RECURRING_KEY + userId);
  return JSON.parse(raw);
}

/**
 * 沒寫「固定支出」，但改的是已設定的固定項目：「修改 iCloud+ 扣款日期 每月3號」「Netflix 改成每月20號」。
 * 名稱要和固定支出／固定收入清單裡的項目一樣才算，回傳固定支出指令；否則回傳 null。
 */
function parseRecurringEditByName_(text) {
  var t = normalizeCycleText_(text).replace(/\s+/g, ' ').trim();
  var m = t.match(/^(?:修改|更改|更新|調整|設定|改)?\s*(.+?)\s*的?\s*(?:扣款日期|扣款日|扣款|日期|週期)?\s*(?:改成|改為|改|為|成|到|[:：])?\s*(每(?:個)?(?:月|年|\d+\s*個月)[\s\S]*)$/);
  // 「水費 下次扣款 12/11」「水費下次扣款改成12/11」
  if (!m) m = t.match(/^(?:修改|更改|更新|調整|設定|改)?\s*(.+?)\s*的?\s*(下一?次(?:扣款|入帳)?(?:日|日期)?\s*(?:改成|改為|為|是|到|[:：])?\s*\d{1,2}\s*[\/月]\s*\d{1,2}\s*[日號]?)$/);
  if (!m) return null;
  var name = m[1].trim().toLowerCase();
  if (!name) return null;
  var item = listRecurringItems_().filter(function (i) {
    return i.name.toLowerCase() === name;
  })[0];
  if (!item) return null;
  var kind = item.category === INCOME_CATEGORY ? '固定收入' : '固定支出';
  return parseRecurringCommand_(kind + ' ' + item.name + ' ' + m[2]);
}

function parseRecurringCommand_(text) {
  var t = normalizeCycleText_(text);
  // 「修改固定支出房租…」「刪除固定支出 房租」：開頭的動詞
  var m = t.match(/^(修改|更改|更新|調整|設定|新增|改|刪除|移除|取消)?\s*(固定支出|訂閱|固定收入)([\s\S]*)$/);
  if (!m) return null;
  return parseRecurringBody_(m[1] || '', m[2], m[3]);
}

/** 各種週期說法統一成「每月」「每N個月」「每年」，去掉「扣款一次」這類贅字。 */
function normalizeCycleText_(text) {
  return normalizeText_(text)
    .replace(/每個月/g, '每月')
    .replace(/每(兩|二)個?月/g, '每2個月')
    .replace(/每三個?月/g, '每3個月')
    // 「兩個月一次」「隔月」「半年一次」「一年一次」
    .replace(/(兩|二)個?月(一次|扣一次|繳一次)|隔月/g, '每2個月')
    .replace(/三個?月(一次|扣一次|繳一次)|每季/g, '每3個月')
    .replace(/(\d+)\s*個月(一次|扣一次|繳一次)/g, '每$1個月')
    .replace(/半年(一次|扣一次|繳一次)?|每半年/g, '每6個月')
    .replace(/(一年|每年)(一次|扣一次|繳一次)/g, '每年')
    .replace(/每月(一次|扣一次|繳一次)/g, '每月')
    // 「每兩個月扣款一次」「每月繳費一次」：週期後面的贅字
    .replace(/(每\d+個月|每月|每年)\s*(扣款|扣|繳費|繳|付款|付|入帳)?\s*一次/g, '$1');
}

function parseRecurringBody_(verb, kind, body0) {
  var m = [null, verb, kind, body0];
  // 從清單複製的格式：「・股票定期定額（李宗諭）｜$17,000｜每月 10 號｜下次 2026-11-10」
  // 「10/2扣款」「從10月2日開始」：某一次的扣款日，用來算週期（「每年 3/15」是每年的日期，不算）
  var anchor = null;
  var body = m[3].replace(/(^|[^年\d\/\-])\s*(?:從\s*)?(\d{1,2})\s*(?:\/|月)\s*(\d{1,2})\s*(?:日|號)?\s*(?:開始)?\s*(?:扣款|扣|繳費|繳|入帳)?(?=\s|$)/,
    function (all, pre, mo, d) {
      if (anchor || +mo < 1 || +mo > 12 || +d < 1 || +d > 31) return all;
      anchor = { month: +mo, day: +d };
      return pre + ' ';
    });
  var rest = body
    .replace(/[｜|]/g, ' ')
    .replace(/(^|\n)\s*[・•]\s*/g, '$1')
    .replace(/下次(扣款|入帳)?\s*[:：]?\s*\d{4}-\d{1,2}-\d{1,2}/g, ' ')
    .replace(/每年\s*(\d{1,2})\s*\/\s*(\d{1,2})/g, '每年$1月 $2號')
    .replace(/金額不固定（只提醒）/g, '不固定')
    .replace(/[ \t]+/g, ' ')
    .trim();
  if (!rest) return verb && /刪除|移除|取消/.test(verb) ? { action: 'invalid' } : { action: 'list' };

  // 一次設定多項：「固定支出」後面每一行一項
  var lines = rest.split(/\n+/).map(function (l) {
    return l.trim();
  }).filter(function (l) {
    return l;
  });
  if (lines.length > 1) {
    return {
      action: 'batch',
      cmds: lines.map(function (line) {
        var c = parseRecurringCommand_(verb + kind + ' ' + line);
        return c && c.action !== 'list' ? c : { action: 'invalid', line: line };
      })
    };
  }
  // 「房租9900元每月1號」這種黏在一起的寫法，先拆成「房租 9900 每月 1號」
  rest = rest
    .replace(/每\s*(\d+)\s*個?月/g, ' 每$1個月 ')
    .replace(/每月/g, ' 每月 ')
    .replace(/(\d{1,2})\s*(號|日)/g, ' $1$2 ')
    .replace(/(\d+)\s*(元|塊錢|塊)/g, ' $1 ')
    .replace(/([^\d\s\-－每])(\d+)(?=\s|$)/g, '$1 $2')
    .trim();

  // 「固定支出 刪除 X」或「刪除固定支出 X」：只取名稱和家人，金額、日期不用管
  var del = rest.match(/^(刪除|移除)\s*(.+)$/);
  if (del || /刪除|移除|取消/.test(verb)) {
    var target = parseRecurringCommand_(kind + ' ' + (del ? del[2] : rest));
    var delName = target && target.name ? target.name : (del ? del[2] : rest).trim();
    var delOwner = target && target.name ? target.owner : undefined;
    if (delOwner === undefined) {
      var ownerOnly = delName.match(/^(.+?)\s*[（(]\s*(.+?)\s*[)）]$/);
      if (ownerOnly) {
        delName = ownerOnly[1];
        delOwner = ownerOnly[2] === '全家' ? '' : ownerOnly[2];
      }
    }
    var delCmd = { action: 'delete', name: delName };
    if (delOwner !== undefined) delCmd.owner = delOwner;
    return delCmd;
  }

  var cmd = { action: 'upsert', name: '', amount: null, amountBlank: false, day: null, every: null, month: null, category: null };
  var nameParts = [];
  rest.split(/\s+/).forEach(function (token) {
    var cycleDay = token.match(/^每(月|(\d+)個?月)(?:(\d{1,2})(?:號|日)?)?$/);
    var yearly = token.match(/^每年(?:(\d{1,2})月)?$/);
    var day = token.match(/^(\d{1,2})(號|日)$/);
    var amount = token.match(/^(\d+)(元)?$/);
    if (yearly) {
      cmd.every = 12;
      if (yearly[1]) cmd.month = +yearly[1];
    } else if (cycleDay) {
      cmd.every = cycleDay[2] ? +cycleDay[2] : 1;
      if (cycleDay[3]) cmd.day = +cycleDay[3];
    } else if (day) {
      cmd.day = +day[1];
    } else if (amount && nameParts.length > 0) {
      cmd.amount = +amount[1];
    } else if (token === '不固定' || token === '金額不固定' || token === '只提醒') {
      cmd.amountBlank = true;
    } else if ((/^(扣款|扣|繳費|繳|付款|入帳|一次|扣款日)$/.test(token) || /^下一?次(扣款|入帳)?(日|日期)?(改成|改為|為|是|到)?$/.test(token)) && nameParts.length > 0) {
      // 「20號扣款」的贅字，不算名稱
    } else if (CATEGORIES.indexOf(token) >= 0) {
      cmd.category = token;
    } else {
      nameParts.push(token);
    }
  });
  cmd.name = nameParts.join(' ');
  // 「薪水（媽媽）」指定是哪位家人的
  var ownerMatch = cmd.name.match(/^(.+?)\s*[（(]\s*(.+?)\s*[)）]$/);
  if (ownerMatch) {
    cmd.name = ownerMatch[1];
    // 「房租（全家）」：全家共用，不屬於任何一位家人
    cmd.owner = ownerMatch[2] === '全家' ? '' : ownerMatch[2];
  }
  if (kind === '固定收入') cmd.category = INCOME_CATEGORY;
  if (anchor) {
    cmd.anchorMonth = anchor.month;
    if (cmd.day === null) cmd.day = anchor.day;
    if (cmd.every === 12 && cmd.month === null) cmd.month = anchor.month;
  }
  if (!cmd.name) return { action: 'invalid' };
  // 沒有金額、日期、週期的不算指令（例如「固定支出好多」「固定支出有哪些」），交給問句判斷
  if (cmd.amount === null && !cmd.amountBlank && cmd.day === null && cmd.every === null && !cmd.category) return null;
  if (cmd.day !== null && !(cmd.day >= 1 && cmd.day <= 31)) return { action: 'invalid' };
  if (cmd.every !== null && !(cmd.every >= 1 && cmd.every <= 12)) return { action: 'invalid' };
  if (cmd.month !== null && !(cmd.month >= 1 && cmd.month <= 12)) return { action: 'invalid' };
  return cmd;
}

/** 「我有哪些固定支出」「房租什麼時候繳」這類問句：回傳要篩選的名稱（'' 表示全部），不是則回傳 null。 */
function matchRecurringQuestion_(text) {
  var t = normalizeText_(text);
  var asking = /什麼時候|幾號|哪天|何時|多少|哪些|清單|列表|有沒有|查|[?？]/.test(t);
  if (/固定支出|固定收入|訂閱/.test(t) && asking) return '';
  if (!asking) return null;
  var names = listRecurringItems_().map(function (item) {
    return item.name;
  });
  for (var i = 0; i < names.length; i++) {
    if (t.toLowerCase().indexOf(names[i].toLowerCase()) >= 0) return names[i];
  }
  return null;
}

function listRecurringItems_() {
  var sheet = getSpreadsheet_().getSheetByName(RECURRING_SHEET_NAME);
  var items = [];
  if (sheet && sheet.getLastRow() >= 2) {
    sheet.getRange(2, 1, sheet.getLastRow() - 1, RECURRING_HEADERS.length).getValues().forEach(function (r) {
      var item = readRecurringRow_(r);
      if (item) items.push(item);
    });
  }
  return items;
}

/** 執行固定支出指令，回傳要回覆的文字。 */
function applyRecurringCommand_(cmd, today, setter, userId) {
  if (cmd.action === 'batch') {
    return cmd.cmds.map(function (c) {
      if (c.action === 'invalid') return '⚠️ 看不懂「' + (c.line || '') + '」，請寫成「名稱 金額 每月幾號」';
      return applyRecurringCommand_(c, today, setter, userId);
    }).join('\n\n');
  }
  if (cmd.action === 'list') return formatRecurringList_();
  if (cmd.action === 'invalid') return recurringUsage_();

  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(RECURRING_SHEET_NAME);
  if (!sheet) {
    ensureRecurringSheet_(today);
    sheet = ss.getSheetByName(RECURRING_SHEET_NAME);
  }
  if (String(sheet.getRange(1, RCOL.owner + 1).getValue() || '') === '') {
    sheet.getRange(1, RCOL.owner + 1).setValue('成員');
  }
  // 項目屬於設定的人；「薪水（媽媽）」可以指定別人
  var owner = String(cmd.owner !== undefined && cmd.owner !== null ? cmd.owner : setter || '').trim();

  if (cmd.action === 'delete') {
    var target = findRecurringRow_(sheet, cmd.name, owner, true);
    if (target === -1) {
      return '有好幾位家人都有「' + cmd.name + '」，請指定是誰的，例如「固定支出 刪除 ' + cmd.name + '（媽媽）」。';
    }
    if (!target) return '找不到固定支出「' + cmd.name + '」。傳「固定支出」可以看目前的項目。';
    var deletedOwner = String(sheet.getRange(target, RCOL.owner + 1).getValue() || '').trim() ||
      cleanRecurringName_(sheet.getRange(target, RCOL.name + 1).getValue()).owner;
    sheet.deleteRow(target);
    return '🗑️ 已刪除「' + recurringLabel_({ name: cmd.name, owner: deletedOwner }) + '」';
  }
  var rowNumber = findRecurringRow_(sheet, cmd.name, owner, false);

  var item;
  if (rowNumber) {
    var r = sheet.getRange(rowNumber, 1, 1, RECURRING_HEADERS.length).getValues()[0];
    var name = String(r[RCOL.name]).trim();
    var day = cmd.day || Math.round(Number(r[RCOL.day])) || +today.slice(8);
    var every = cmd.every || Math.round(Number(r[RCOL.every])) || 1;
    var amount = cmd.amountBlank ? '' : (cmd.amount !== null ? cmd.amount : r[RCOL.amount]);
    var oldCategory = String(r[RCOL.category]);
    var category = cmd.category || (CATEGORIES.indexOf(oldCategory) >= 0 || oldCategory === INCOME_CATEGORY ? oldCategory : '其他');
    var current = readRecurringRow_(r);
    // 改了扣款日，或原本沒有下次扣款日，就重新計算；只改週期的話，下次扣款日不變（這期可能已經扣過了）
    var next = cmd.month ? nextYearlyDate_(today, cmd.month, day)
      : cmd.anchorMonth ? nextFromAnchor_(today, cmd.anchorMonth, day, every)
      : (cmd.day || !current || !current.next || current.next < today) ? firstDueDate_(today, day) : current.next;
    // 原本沒有成員（舊資料）的，改成這位家人的
    var rowOwner = String(r[RCOL.owner] || '').trim() || owner;
    item = { name: name, amount: amount, category: category, day: day, every: every, next: next, owner: rowOwner };
    sheet.getRange(rowNumber, 1, 1, RECURRING_HEADERS.length).setValues([[
      name, amount, category, day, every, next, '是', rowOwner
    ]]);
  } else {
    var newDay = cmd.day || +today.slice(8);
    var newEvery = cmd.every || 1;
    // 沒說幾號就用今天的日期，從下一期開始（今天這期多半已經付了）
    var newNext = cmd.month ? nextYearlyDate_(today, cmd.month, newDay)
      : cmd.anchorMonth ? nextFromAnchor_(today, cmd.anchorMonth, newDay, newEvery)
      : cmd.day ? firstDueDate_(today, newDay) : addMonths_(today, newEvery, newDay);
    item = {
      name: cmd.name,
      amount: cmd.amountBlank || cmd.amount === null ? '' : cmd.amount,
      category: cmd.category || guessCategory_(cmd.name, loadKeywords_()),
      day: newDay,
      every: newEvery,
      next: newNext,
      owner: owner
    };
    sheet.appendRow([item.name, item.amount, item.category, item.day, item.every, item.next, '是', item.owner]);
    // 剛新增完馬上傳「刪除」，刪的是這筆固定支出，而不是帳本裡最近一筆
    if (userId) CacheService.getScriptCache().put(LAST_RECURRING_KEY + userId, JSON.stringify({ name: item.name, owner: item.owner }), 10 * 60);
    // 別的家人已經有同名項目：提醒這是另外一筆，避免房租這類共用支出算兩次
    var others = listRecurringItems_().filter(function (x) {
      return x.name.toLowerCase() === item.name.toLowerCase() && x.owner !== item.owner;
    });
    if (others.length) {
      var notice = '\n\n⚠️ ' + others.map(recurringLabel_).join('、') + ' 也有「' + item.name + '」，這是另外一筆。' +
        '\n如果是同一筆，請傳「固定支出 刪除 ' + recurringLabel_(item) + '」。';
    }
  }

  var amountText = item.amount !== '' && Number(item.amount) > 0 ? '$' + formatMoney_(item.amount) : '金額不固定（只提醒）';
  if (item.category === INCOME_CATEGORY) {
    return (rowNumber ? '✏️ 已更新' : '✅ 已新增') + '固定收入\n' +
      '・' + recurringLabel_(item) + '｜' + amountText + '｜' + cycleText_(item) + '\n' +
      '・下次入帳：' + item.next + '（當天自動記成收入）' + (notice || '');
  }
  return (rowNumber ? '✏️ 已更新' : '✅ 已新增') + '固定支出\n' +
    '・' + recurringLabel_(item) + '｜' + amountText + '｜' + cycleText_(item) + '\n' +
    '・下次扣款：' + item.next + '（前一天會在群組提醒）' + (notice || '');
}

/**
 * 找出要更新或刪除的那一列。
 * - 名稱和成員都相同的優先
 * - 其次是同名、沒有成員的（舊資料或全家共用）
 * - 刪除時：只有一列同名就是它；好幾位家人都有同名的回傳 -1，請對方指定
 */
/**
 * 舊版把「股票定期定額Iris ｜ 17000 ｜（李宗諭）」整串當成名稱存起來；
 * 比對時拆回名稱與家人，才找得到、刪得掉。一般名稱（例如 7-11）原樣不動。
 */
function cleanRecurringName_(raw) {
  var s = String(raw).trim();
  if (!/[｜|]|^[・•]/.test(s)) return { name: s, owner: '' };
  s = s.replace(/[｜|]/g, ' ').replace(/^[・•\s]+/, '').replace(/(^|\s)\$?\d[\d,]*(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ').trim();
  var m = s.match(/^(.+?)\s*[（(]\s*(.+?)\s*[)）]$/);
  return m ? { name: m[1].trim(), owner: m[2] === '全家' ? '' : m[2] } : { name: s, owner: '' };
}

function findRecurringRow_(sheet, name, owner, forDelete) {
  if (sheet.getLastRow() < 2) return 0;
  var rows = sheet.getRange(2, 1, sheet.getLastRow() - 1, RECURRING_HEADERS.length).getValues();
  var target = String(name).trim().toLowerCase();
  var who = String(owner || '').trim();
  var same = [];
  for (var i = 0; i < rows.length; i++) {
    var cleaned = cleanRecurringName_(rows[i][RCOL.name]);
    if (cleaned.name.toLowerCase() === target) {
      same.push({ row: i + 2, owner: String(rows[i][RCOL.owner] || '').trim() || cleaned.owner });
    }
  }
  var exact = same.filter(function (x) {
    return x.owner === who;
  })[0];
  if (exact) return exact.row;
  var shared = same.filter(function (x) {
    return !x.owner;
  })[0];
  if (!forDelete) return shared ? shared.row : 0;
  if (same.length === 1) return same[0].row;
  return same.length > 1 ? -1 : 0;
}

function recurringUsage_() {
  return [
    '固定支出的用法：',
    '・固定支出 → 列出全部',
    '・固定支出 Netflix 390 每月15號 → 新增或更新',
    '・固定支出 電費 不固定 每2個月 20號 → 金額不固定，只提醒',
    '・固定支出 房租 16000 → 只改金額',
    '・固定支出 保險 36000 每年3月15號 → 一年一次',
    '・固定支出 刪除 Netflix → 刪除',
    '・固定收入 薪水 85000 每月5號 → 每月自動記收入',
    '',
    '每一項都算設定的那位家人的，家人可以各自有「薪水」「電話費」；',
    '全家共用的寫「房租（全家）」，指定別人的寫「薪水（媽媽）」。'
  ].join('\n');
}

/** 「近期扣款」「最近要繳什麼」「這週要扣什麼」這類問句。 */
function matchDueSoonQuestion_(text) {
  var t = normalizeText_(text);
  return /(近期|最近|即將|快要|這週|本週|下週|接下來).*(扣款|繳|付|扣)/.test(t) ||
    /^(扣款|繳費)(提醒|清單|查詢)?$/.test(t);
}

/** 列出接下來 days 天內要扣款的固定支出。 */
function formatDueSoon_(today, days) {
  var limit = addDays_(today, days - 1);
  var items = listRecurringItems_().filter(function (item) {
    return item.category !== INCOME_CATEGORY && item.next && item.next >= today && item.next <= limit;
  }).sort(function (a, b) {
    return a.next < b.next ? -1 : 1;
  });
  if (items.length === 0) {
    return '⏰ 接下來 ' + days + ' 天沒有要扣款的固定支出。\n傳「固定支出」可以看全部項目。';
  }
  var total = 0;
  var lines = items.map(function (item) {
    var left = daysBetween_(today, item.next);
    var when = left === 0 ? '今天' : left === 1 ? '明天' : left + ' 天後';
    if (item.amount > 0) total += item.amount;
    return '・' + (+item.next.slice(5, 7)) + '/' + (+item.next.slice(8)) + '（' + when + '）' + recurringLabel_(item) + '｜' +
      (item.amount > 0 ? '$' + formatMoney_(item.amount) : '金額不固定');
  });
  return '⏰ 接下來 ' + days + ' 天要扣款\n' + lines.join('\n') +
    (total > 0 ? '\n\n已知金額合計 $' + formatMoney_(total) : '');
}

// ===== Analysis.gs =====

/**
 * 消費分析：總支出、日常平均每天、最大支出分類、和上一期比較。
 *
 * 金額都由程式從試算表計算（AI 只負責判斷要分析哪段期間）。
 * 固定支出（房租、水電等自動記帳）和日常花費分開看，
 * 不然房租這種大筆金額會讓「最大支出」永遠是同一項。
 */

var FIXED_SOURCE = '固定支出';

/**
 * 上一個比較期間：
 * - 從 1 號開始的期間（本月、上月）→ 上個月的同幾天，例如 10/1～10/9 對 9/1～9/9
 * - 其他期間 → 緊接在前、天數相同的期間，例如本週對上週
 */
function previousPeriod_(start, end) {
  var days = daysBetween_(start, end) + 1;
  if (start.slice(8) === '01') {
    var y = +start.slice(0, 4);
    var m = +start.slice(5, 7) - 1;
    if (m === 0) {
      y -= 1;
      m = 12;
    }
    var prevStart = ymd_(y, m, 1);
    var prevMonthEnd = ymd_(y, m, daysInMonth_(y, m));
    var prevEnd = addDays_(prevStart, days - 1);
    return [prevStart, prevEnd < prevMonthEnd ? prevEnd : prevMonthEnd];
  }
  var pEnd = addDays_(start, -1);
  return [addDays_(pEnd, -(days - 1)), pEnd];
}

function daysBetween_(a, b) {
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
}

/** 統計一段期間，把固定支出和日常花費分開。 */
function tally_(rows, start, end) {
  var t = { total: 0, daily: 0, fixed: 0, income: 0, extra: 0, count: 0, byCategory: {}, byRecorder: {}, fixedItems: {}, byDate: {}, maxRow: null };
  rows.forEach(function (r) {
    var date = r[COL.date];
    if (date < start || date > end) return;
    var amount = Number(r[COL.amount]) || 0;
    if (r[COL.category] === INCOME_CATEGORY) {
      t.income += amount;
      return;
    }
    if (isNonMonthly_(r[COL.category])) {
      t.extra += amount;
      return;
    }
    t.total += amount;
    t.count += 1;
    if (r[COL.source] === FIXED_SOURCE) {
      t.fixed += amount;
      t.fixedItems[r[COL.item]] = (t.fixedItems[r[COL.item]] || 0) + amount;
      return;
    }
    t.daily += amount;
    t.byDate[date] = (t.byDate[date] || 0) + amount;
    if (!t.maxRow || amount > Number(t.maxRow[COL.amount])) t.maxRow = r;
    t.byCategory[r[COL.category]] = (t.byCategory[r[COL.category]] || 0) + amount;
    t.byRecorder[r[COL.recorder]] = (t.byRecorder[r[COL.recorder]] || 0) + amount;
  });
  return t;
}

/**
 * @param {string} start  YYYY-MM-DD
 * @param {string} end    YYYY-MM-DD（超過今天的部分不算天數）
 */
function analyze_(start, end, today) {
  if (end > today) end = today;
  if (start > end) start = end;
  var rows = readRows_();
  var prev = previousPeriod_(start, end);
  return {
    start: start,
    end: end,
    days: daysBetween_(start, end) + 1,
    prevStart: prev[0],
    prevEnd: prev[1],
    cur: tally_(rows, start, end),
    prev: tally_(rows, prev[0], prev[1])
  };
}

function formatAnalysis_(a) {
  var md = function (s) {
    return +s.slice(5, 7) + '/' + +s.slice(8);
  };
  var cur = a.cur;
  var lines = ['📊 消費分析（' + md(a.start) + '～' + md(a.end) + '）'];

  if (cur.count === 0 && !cur.income) {
    lines.push('這段期間沒有紀錄。');
    return lines.join('\n');
  }

  // 總覽
  lines.push('');
  if (cur.fixed > 0) {
    lines.push('💵 總支出 $' + formatMoney_(cur.total) + '（日常 $' + formatMoney_(cur.daily) + '＋固定支出 $' + formatMoney_(cur.fixed) + '）');
  } else {
    lines.push('💵 總支出 $' + formatMoney_(cur.total));
  }
  if (cur.extra > 0) lines.push('📚 學費另計 $' + formatMoney_(cur.extra) + '（不算在每月支出）');
  if (cur.income > 0) {
    var saved = cur.income - cur.total;
    lines.push('💰 收入 $' + formatMoney_(cur.income) + '｜' + (saved >= 0 ? '結餘 $' + formatMoney_(saved) +
      '（存下 ' + Math.round((saved / cur.income) * 100) + '%）' : '⚠️ 赤字 $' + formatMoney_(-saved)));
  }
  lines.push('📅 日常花費平均每天 $' + formatMoney_(cur.daily / a.days) + '（' + a.days + ' 天）');

  // 和上一期比較（只比日常花費，固定支出每期差不多）
  var compareLabel = a.start.slice(8) === '01' ? '上月同期' : '前一段時間';
  var period = '（' + md(a.prevStart) + '～' + md(a.prevEnd) + '）';
  if (a.prev.daily > 0) {
    var diff = cur.daily - a.prev.daily;
    var pct = Math.round((Math.abs(diff) / a.prev.daily) * 100);
    if (Math.abs(diff) < 1 || pct === 0) {
      lines.push('📈 日常花費和' + compareLabel + period + '差不多');
    } else {
      lines.push((diff > 0 ? '📈' : '📉') + ' 日常花費比' + compareLabel + period +
        (diff > 0 ? '多' : '少') + ' $' + formatMoney_(Math.abs(diff)) + '（' + (diff > 0 ? '+' : '-') + pct + '%）');
    }
  } else {
    lines.push('📈 ' + compareLabel + period + '沒有日常花費紀錄，還無法比較');
  }

  // 最大支出分類與提醒
  var cats = Object.keys(cur.byCategory).sort(function (x, y) {
    return cur.byCategory[y] - cur.byCategory[x];
  });
  if (cats.length && cur.daily > 0) {
    var top = cats[0];
    var share = cur.byCategory[top] / cur.daily;
    lines.push('', '🔥 最大支出：' + top + ' $' + formatMoney_(cur.byCategory[top]) + '（' + Math.round(share * 100) + '%）');
    lines.push('💡 ' + insight_(top, share, cats.length));

    // 增加最多的分類
    var rising = cats.map(function (c) {
      return { c: c, d: cur.byCategory[c] - (a.prev.byCategory[c] || 0) };
    }).filter(function (x) {
      return a.prev.daily > 0 && x.d > 0;
    }).sort(function (x, y) {
      return y.d - x.d;
    })[0];
    // 最高單筆、最高單日（只看日常花費）
    if (cur.maxRow) {
      lines.push('🏆 最高單筆：' + cur.maxRow[COL.item] + ' $' + formatMoney_(cur.maxRow[COL.amount]) +
        '（' + md(String(cur.maxRow[COL.date])) + '，' + cur.maxRow[COL.recorder] + '）');
    }
    var days = Object.keys(cur.byDate);
    if (days.length > 1) {
      var topDay = days.sort(function (x, y) {
        return cur.byDate[y] - cur.byDate[x];
      })[0];
      lines.push('📆 最高單日：' + md(topDay) + ' $' + formatMoney_(cur.byDate[topDay]));
    }
    if (rising) {
      lines.push('📌 ' + rising.c + '比' + compareLabel + '多 $' + formatMoney_(rising.d) + '，是增加最多的項目');
    }

    lines.push('', '📂 日常花費分類');
    cats.forEach(function (c) {
      var line = '・' + c + ' $' + formatMoney_(cur.byCategory[c]) + '（' + Math.round((cur.byCategory[c] / cur.daily) * 100) + '%）';
      if (a.prev.daily > 0) {
        var d = cur.byCategory[c] - (a.prev.byCategory[c] || 0);
        if (Math.abs(d) >= 1) line += ' ' + (d > 0 ? '▲ +$' : '▼ -$') + formatMoney_(Math.abs(d));
      }
      lines.push(line);
    });
  }

  var fixedNames = Object.keys(cur.fixedItems);
  if (fixedNames.length) {
    lines.push('', '🔁 固定支出（全家共同）');
    fixedNames.forEach(function (n) {
      lines.push('・' + n + ' $' + formatMoney_(cur.fixedItems[n]));
    });
  }

  var people = Object.keys(cur.byRecorder);
  if (people.length > 1) {
    lines.push('', '👨‍👩‍👧 各家人（日常花費）');
    people.sort(function (x, y) {
      return cur.byRecorder[y] - cur.byRecorder[x];
    }).forEach(function (n) {
      lines.push('・' + n + ' $' + formatMoney_(cur.byRecorder[n]));
    });
  }
  return lines.join('\n');
}

function insight_(top, share, categoryCount) {
  if (categoryCount === 1) return '這段期間的日常花費都在「' + top + '」。';
  if (share >= 0.6) return top + '占了日常花費的' + Math.round(share * 10) + '成左右，是主要的花費來源。';
  if (share >= 0.4) return top + '是目前最大的花費，約占' + Math.round(share * 100) + '%。';
  return '各分類花費分布平均，沒有特別集中在哪一項。';
}

/**
 * 規則模式的分析指令：「分析」「本月分析」「上月分析」「幫我分析這個月的消費」「本週分析」。
 * 不是分析指令則回傳 null。
 */
/** 「每月」「每月收支」「各月」「月報」→ 今年每個月的支出、收入、結餘。 */
function parseMonthlyCommand_(text) {
  var t = normalizeText_(text).replace(/\s+/g, '');
  return /^(今年)?(每月|每個月|各月|逐月|歷月|月報|月份)(收支|花費|支出|統計|總覽|比較|報表)?$/.test(t);
}

function formatMonthly_(today) {
  var y = +today.slice(0, 4);
  var thisMonth = +today.slice(5, 7);
  var months = {};
  readRows_().forEach(function (r) {
    var d = String(r[COL.date]);
    if (+d.slice(0, 4) !== y) return;
    var m = +d.slice(5, 7);
    var b = months[m] || (months[m] = { expense: 0, fixed: 0, income: 0, extra: 0 });
    var amount = Number(r[COL.amount]) || 0;
    if (r[COL.category] === INCOME_CATEGORY) b.income += amount;
    else if (isNonMonthly_(r[COL.category])) b.extra += amount;
    else {
      b.expense += amount;
      if (r[COL.source] === FIXED_SOURCE) b.fixed += amount;
    }
  });
  var lines = ['📅 ' + y + ' 每月收支'];
  var total = { expense: 0, income: 0, extra: 0 };
  var any = false;
  for (var m = 1; m <= thisMonth; m++) {
    var b = months[m];
    if (!b) continue;
    any = true;
    total.expense += b.expense;
    total.income += b.income;
    total.extra += b.extra;
    var net = b.income - b.expense;
    lines.push('', m + ' 月' + (m === thisMonth ? '（到今天）' : ''));
    lines.push('・支出 $' + formatMoney_(b.expense) + (b.fixed > 0 ? '（固定 $' + formatMoney_(b.fixed) + '）' : ''));
    if (b.extra > 0) lines.push('・學費（另計）$' + formatMoney_(b.extra));
    if (b.income > 0) {
      lines.push('・收入 $' + formatMoney_(b.income) + '｜' + (net >= 0 ? '結餘 $' + formatMoney_(net) : '⚠️ 赤字 $' + formatMoney_(-net)));
    }
  }
  if (!any) return '今年還沒有記帳紀錄。';
  // 今年合計：學費也是真的花掉的錢，結餘要扣
  var totalNet = total.income - total.expense - total.extra;
  lines.push('', '今年合計：支出 $' + formatMoney_(total.expense) + (total.extra > 0 ? '｜學費 $' + formatMoney_(total.extra) : '') +
    '｜收入 $' + formatMoney_(total.income) + '｜' +
    (totalNet >= 0 ? '結餘 $' + formatMoney_(totalNet) : '赤字 $' + formatMoney_(-totalNet)));
  lines.push('', '看某個月：「9月」「9月 明細」「9月收入」「9月分析」');
  return lines.join('\n');
}

function parseAnalysis_(text, today) {
  var t = normalizeText_(text);
  if (!/分析/.test(t)) return null;
  var s = t.replace(/幫我|請|分析|消費|花費|支出|一下|的|[?？!！。]/g, '').trim();
  var monthStart = today.slice(0, 8) + '01';
  if (!s) return { start_date: monthStart, end_date: today, category: '全部', keyword: '', detail: false };
  var q = parseQuery_(s, today);
  if (!q || q.keyword) return null;
  return { start_date: q.start_date, end_date: q.end_date, category: '全部', keyword: '', detail: false };
}

// ===== Plan.gs =====

/**
 * 年度收支計畫：依「個人收支計畫書」的格式，用固定收入、固定支出算出今年的計畫結餘，
 * 再和今年實際記到的收入、支出比較，並顯示離存錢目標還差多少。
 *
 *   年度計畫／收支計畫／年度總結 → 顯示計畫
 *   存錢目標 100萬               → 設定今年的存錢目標
 *   存錢目標                     → 顯示計畫（含目標）
 *   存錢目標 刪除                → 清除目標
 *
 * 存錢目標存在指令碼屬性 SAVING_GOAL，不需要另外的工作表。
 */

var SAVING_GOAL_PROP = 'SAVING_GOAL';

function parsePlanCommand_(text) {
  var t = normalizeText_(text).replace(/\s+/g, ' ').trim();
  if (/^(年度|收支|今年)(計畫|計劃|總結|收支|規劃)$/.test(t) || /^(收支計畫|收支計劃)書?$/.test(t)) {
    return { action: 'plan' };
  }
  var m = t.match(/^(?:今年)?(?:存錢|儲蓄|存款)目標\s*(.*)$/);
  if (!m) return null;
  var rest = m[1].replace(/^(設定|設為|改成|是|為|[:：])\s*/, '').trim();
  if (!rest) return { action: 'plan' };
  if (/^(刪除|清除|取消)$/.test(rest)) return { action: 'clearGoal' };
  var amount = parseMoneyText_(rest);
  return amount > 0 ? { action: 'setGoal', amount: amount } : { action: 'invalid' };
}

/** 「100萬」「1,000,000」「150萬元」「1.5萬」→ 數字；看不懂回傳 0。 */
function parseMoneyText_(s) {
  var m = String(s).replace(/元|塊/g, '').trim().match(/^(\d+(?:\.\d+)?)\s*(萬)?$/);
  if (!m) return 0;
  return Math.round(Number(m[1]) * (m[2] ? 10000 : 1));
}

function getSavingGoal_() {
  var raw = getProp_(SAVING_GOAL_PROP, false);
  var n = Math.round(Number(raw));
  return n > 0 ? n : 0;
}

function applyPlanCommand_(cmd, today) {
  var props = PropertiesService.getScriptProperties();
  if (cmd.action === 'setGoal') {
    props.setProperty(SAVING_GOAL_PROP, String(cmd.amount));
    return '🎯 已設定今年存錢目標 $' + formatMoney_(cmd.amount) + '\n\n' + formatPlan_(today);
  }
  if (cmd.action === 'clearGoal') {
    props.deleteProperty(SAVING_GOAL_PROP);
    return '已清除存錢目標。';
  }
  if (cmd.action === 'invalid') {
    return '存錢目標的用法：「存錢目標 100萬」「存錢目標 600000」\n看計畫：「年度計畫」';
  }
  return formatPlan_(today);
}

/** 一年發生幾次：每月 12 次、每 2 個月 6 次、每年 1 次。 */
function timesPerYear_(every) {
  return 12 / Math.max(1, every);
}

function formatPlan_(today) {
  var year = today.slice(0, 4);
  var items = listRecurringItems_();
  var goal = getSavingGoal_();
  var lines = ['📋 ' + year + ' 年度收支計畫'];

  var section = function (title, list, unit) {
    lines.push('', title);
    var sum = 0;
    if (!list.length) lines.push('・（還沒有設定）');
    list.forEach(function (item) {
      if (!(item.amount > 0)) {
        lines.push('・' + recurringLabel_(item) + '｜金額不固定（未計入）');
        return;
      }
      var value = unit === 'year' ? item.amount * timesPerYear_(item.every) : item.amount;
      sum += value;
      var extra = unit === 'year' ? '（' + cycleText_(item) + ' $' + formatMoney_(item.amount) + '）' : '';
      lines.push('・' + recurringLabel_(item) + ' $' + formatMoney_(value) + extra);
    });
    return sum;
  };

  // 貳、月淨收入：每月入帳的固定收入；每幾個月一次的收入平均到每月
  var incomes = items.filter(function (i) {
    return i.category === INCOME_CATEGORY;
  });
  var monthlyIncome = 0;
  lines.push('', '貳、月淨收入（固定收入）');
  if (!incomes.length) lines.push('・（還沒有設定，例如「固定收入 薪水 85000 每月5號」）');
  incomes.forEach(function (item) {
    if (!(item.amount > 0)) {
      lines.push('・' + recurringLabel_(item) + '｜金額不固定（未計入）');
      return;
    }
    var perMonth = item.amount / Math.max(1, item.every);
    monthlyIncome += perMonth;
    lines.push('・' + recurringLabel_(item) + ' $' + formatMoney_(perMonth) + (item.every > 1 ? '（' + cycleText_(item) + ' $' + formatMoney_(item.amount) + '，平均每月）' : ''));
  });
  lines.push('合計 $' + formatMoney_(monthlyIncome) + ' × 12 = $' + formatMoney_(monthlyIncome * 12) + ' / 年');

  // 參、月固定支出；肆、年固定支出（每幾個月一次的，換算成一年）
  var expenses = items.filter(function (i) {
    return i.category !== INCOME_CATEGORY;
  });
  var monthlyFixed = section('參、月固定支出', expenses.filter(function (i) {
    return i.every === 1;
  }), 'month');
  lines.push('合計 $' + formatMoney_(monthlyFixed) + ' × 12 = $' + formatMoney_(monthlyFixed * 12) + ' / 年');
  var yearlyFixed = section('肆、年固定支出（每幾個月或每年一次）', expenses.filter(function (i) {
    return i.every > 1;
  }), 'year');
  lines.push('合計 $' + formatMoney_(yearlyFixed) + ' / 年');

  // 伍、年度總結（計畫）
  var a = monthlyIncome * 12;
  var b = monthlyFixed * 12 + yearlyFixed;
  var net = a - b;
  lines.push('', '伍、年度總結（依固定收支）');
  lines.push('・年淨收入（A）$' + formatMoney_(a));
  lines.push('・年固定支出（B）$' + formatMoney_(b));
  lines.push('・年度淨損益（A−B）' + (net >= 0 ? '+$' : '−$') + formatMoney_(Math.abs(net)) + (net >= 0 ? '（結餘）' : '（赤字）'));
  lines.push('・平均每月 ' + (net >= 0 ? '+$' : '−$') + formatMoney_(Math.abs(net) / 12));
  if (goal > 0) {
    var gap = goal - net;
    // 計畫只算固定收支，日常花費要從結餘裡出
    lines.push('・存錢目標 $' + formatMoney_(goal) + '：' + (gap <= 0
      ? '日常花費每月控制在 $' + formatMoney_(-gap / 12) + ' 以內就能達成'
      : '固定收支就已經不夠，還差 $' + formatMoney_(gap) + '（每月要再多 $' + formatMoney_(gap / 12) + '）'));
  }

  // 今年實際：1/1 到今天記到的收入與支出（含日常花費）
  var start = year + '-01-01';
  var actualIncome = 0;
  var actualExpense = 0;
  readRows_().forEach(function (r) {
    if (r[COL.date] < start || r[COL.date] > today) return;
    var amount = Number(r[COL.amount]) || 0;
    if (r[COL.category] === INCOME_CATEGORY) actualIncome += amount;
    else actualExpense += amount;
  });
  var actualNet = actualIncome - actualExpense;
  var months = +today.slice(5, 7) - 1 + (+today.slice(8)) / daysInMonth_(+year, +today.slice(5, 7));
  lines.push('', '📊 今年實際（1/1～' + (+today.slice(5, 7)) + '/' + (+today.slice(8)) + '，含日常花費）');
  lines.push('・收入 $' + formatMoney_(actualIncome));
  lines.push('・支出 $' + formatMoney_(actualExpense));
  lines.push('・' + (actualNet >= 0 ? '結餘 $' : '⚠️ 赤字 $') + formatMoney_(Math.abs(actualNet)));
  if (goal > 0 && months > 0) {
    var pace = actualNet / months * 12;
    lines.push('・照目前速度，全年約可存 $' + formatMoney_(Math.max(0, pace)) + (pace >= goal ? '，可以達成目標 🎉' : '，離目標還差 $' + formatMoney_(goal - Math.max(0, pace))));
  }
  if (goal <= 0) lines.push('', '設定存錢目標：「存錢目標 100萬」');
  if (!incomes.length) lines.push('記收入：「收入 醫院 85000」，或設定「固定收入 薪水 85000 每月5號」');
  return lines.join('\n');
}

// ===== Budget.gs =====

/**
 * 每月預算：總預算與分類預算，記帳後接近或超過預算時提醒。
 *
 *   預算                 → 本月預算使用狀況（剩多少、每天可以花多少）
 *   預算 30000           → 設定每月總預算
 *   預算 餐飲 8000       → 設定分類預算（也可以說「餐飲預算 8000」）
 *   預算 交通 10%        → 依總預算的比例分配，改總預算時會跟著變
 *   預算 餐飲 刪除       → 刪除分類預算；「預算 刪除」清除全部
 *   預算建議／631        → 依收入用 631 法則建議，並列出上月各分類花費當參考
 *
 * 預算存在指令碼屬性 BUDGETS（JSON），全家共用。只算日常花費：不含固定支出（房租、保險等），也不含收入。
 */

var BUDGET_PROP = 'BUDGETS';
var BUDGET_WARN_RATIO = 0.8;

function parseBudgetCommand_(text) {
  var t = normalizeText_(text).replace(/\s+/g, ' ').trim();
  if (/^(631|631法則|預算(建議|分配|規劃))$/.test(t)) return { action: 'suggest' };
  var cats = CATEGORIES.join('|');
  // 「修改預算為 20000」「把餐飲預算改成 5000」「調整總預算 3萬」
  var m = t.replace(/^(把|將)\s*/, '').replace(/^(修改|更改|更新|調整|設定|改)\s*/, '')
    .match(new RegExp('^(?:每月|本月|這個月)?(' + cats + '|總)?預算\\s*(.*)$'));
  if (!m) return null;
  var category = m[1] && m[1] !== '總' ? m[1] : '';
  var rest = m[2];
  var c = rest.match(new RegExp('^(' + cats + '|總|總共|全部)\\s*(.*)$'));
  if (c && !category) {
    category = CATEGORIES.indexOf(c[1]) >= 0 ? c[1] : '';
    rest = c[2];
  }
  rest = rest.replace(/^(設定|設為|設成|改成|改為|調整為|調整成|調成|改|是|為|成|到|[:：])\s*/, '').replace(/^(每月|一個月|每個月)\s*/, '').trim();
  if (!rest) return { action: 'status' };
  if (/^(刪除|清除|取消)$/.test(rest)) return { action: 'clear', category: category };
  var pct = rest.match(/^(\d+(?:\.\d+)?)\s*[%％]$/);
  if (pct) {
    var p = Number(pct[1]);
    return category && p > 0 && p <= 100 ? { action: 'set', category: category, percent: p } : { action: 'invalid' };
  }
  var amount = parseMoneyText_(rest);
  return amount > 0 ? { action: 'set', category: category, amount: amount } : { action: 'invalid' };
}

function getBudgets_() {
  var raw = getProp_(BUDGET_PROP, false);
  var data = {};
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch (err) {
    data = {};
  }
  return { total: Number(data.total) > 0 ? Number(data.total) : 0, categories: data.categories || {} };
}

function saveBudgets_(b) {
  var props = PropertiesService.getScriptProperties();
  if (!b.total && !Object.keys(b.categories).length) {
    props.deleteProperty(BUDGET_PROP);
    return;
  }
  props.setProperty(BUDGET_PROP, JSON.stringify(b));
}

/** 分類預算的金額：比例的換算成總預算的幾 %；總預算沒設定時比例的不算。 */
function categoryBudget_(b, category) {
  var v = b.categories[category];
  if (v === undefined) return 0;
  if (typeof v === 'string' && /%$/.test(v)) return Math.round(b.total * parseFloat(v) / 100);
  return Number(v) || 0;
}

function applyBudgetCommand_(cmd, today) {
  if (cmd.action === 'suggest') return formatBudgetSuggestion_(today);
  if (cmd.action === 'invalid') {
    return '預算的用法：\n・預算 30000（每月總預算）\n・預算 餐飲 8000\n・預算 交通 10%（總預算的比例）\n・預算 餐飲 刪除\n看狀況：「預算」';
  }
  var b = getBudgets_();
  if (cmd.action === 'clear') {
    if (!cmd.category) {
      saveBudgets_({ total: 0, categories: {} });
      return '已清除所有預算。';
    }
    if (b.categories[cmd.category] === undefined) return '「' + cmd.category + '」沒有設定預算。';
    delete b.categories[cmd.category];
    saveBudgets_(b);
    return '已刪除「' + cmd.category + '」的預算。\n\n' + formatBudgetStatus_(today);
  }
  if (cmd.action === 'set') {
    if (cmd.percent && !b.total) return '要先設定總預算，才能用比例分配，例如「預算 30000」。';
    var label;
    if (!cmd.category) {
      b.total = cmd.amount;
      label = '每月總預算 $' + formatMoney_(cmd.amount);
    } else {
      b.categories[cmd.category] = cmd.percent ? cmd.percent + '%' : cmd.amount;
      label = cmd.category + '每月預算 $' + formatMoney_(categoryBudget_(b, cmd.category)) + (cmd.percent ? '（總預算的 ' + cmd.percent + '%）' : '');
    }
    saveBudgets_(b);
    return '📌 已設定' + label + '\n\n' + formatBudgetStatus_(today);
  }
  return formatBudgetStatus_(today);
}

/** 期間內的日常花費（不含固定支出）：總額、各分類，另外回傳固定支出金額。 */
function dailySpending_(start, end) {
  var s = summarize_(start, end, '全部', '');
  var result = { total: 0, byCategory: {}, fixed: 0 };
  s.rows.forEach(function (r) {
    var amount = Number(r[COL.amount]) || 0;
    if (r[COL.source] === FIXED_SOURCE) {
      result.fixed += amount;
      return;
    }
    result.total += amount;
    result.byCategory[r[COL.category]] = (result.byCategory[r[COL.category]] || 0) + amount;
  });
  return result;
}

function monthSpending_(today) {
  return dailySpending_(today.slice(0, 8) + '01', today);
}

function budgetBar_(ratio) {
  var filled = Math.min(10, Math.round(ratio * 10));
  return '▓'.repeat(filled) + '░'.repeat(10 - filled);
}

function budgetLine_(budget, spent, daysLeft) {
  var pct = Math.round(spent / budget * 100);
  var left = budget - spent;
  if (left < 0) return '已花 $' + formatMoney_(spent) + '（' + pct + '%）｜🚨 超支 $' + formatMoney_(-left);
  return '已花 $' + formatMoney_(spent) + '（' + pct + '%）｜剩 $' + formatMoney_(left) + '，每天 $' + formatMoney_(Math.floor(left / daysLeft)) +
    (spent >= budget * BUDGET_WARN_RATIO ? ' ⚠️' : '');
}

function formatBudgetStatus_(today) {
  var b = getBudgets_();
  var cats = CATEGORIES.filter(function (c) {
    return categoryBudget_(b, c) > 0;
  });
  if (!b.total && !cats.length) {
    return '還沒有設定預算。\n・預算 30000（每月總預算）\n・預算 餐飲 8000（分類預算）\n・預算建議（用 631 法則算給你看）';
  }
  var y = +today.slice(0, 4);
  var mo = +today.slice(5, 7);
  var daysLeft = daysInMonth_(y, mo) - +today.slice(8) + 1;
  var spend = monthSpending_(today);
  var lines = ['📌 ' + mo + ' 月預算（含今天還有 ' + daysLeft + ' 天）'];
  if (b.total) {
    lines.push('', '總預算 $' + formatMoney_(b.total) + '  ' + budgetBar_(spend.total / b.total));
    lines.push(budgetLine_(b.total, spend.total, daysLeft));
    if (spend.fixed > 0) lines.push('（固定支出 $' + formatMoney_(spend.fixed) + ' 另計，不算在預算內）');
  }
  if (cats.length) {
    lines.push('', '分類預算：');
    var sum = 0;
    cats.forEach(function (c) {
      var budget = categoryBudget_(b, c);
      sum += budget;
      lines.push('・' + c + ' $' + formatMoney_(budget) + '｜' + budgetLine_(budget, spend.byCategory[c] || 0, daysLeft));
    });
    if (b.total && sum > b.total) lines.push('⚠️ 分類預算加總 $' + formatMoney_(sum) + '，超過總預算');
  }
  return lines.join('\n');
}

/**
 * 記帳後檢查預算：這次記帳讓花費超過 80% 或超支時提醒；已經超支的分類每次記帳都提醒。
 * 只看本月的支出，沒設預算時回傳空字串。
 */
function budgetAlerts_(entries, today) {
  var b = getBudgets_();
  if (!b.total && !Object.keys(b.categories).length) return '';
  var month = today.slice(0, 7);
  var added = { total: 0 };
  entries.forEach(function (e) {
    if (e.category === INCOME_CATEGORY || isNonMonthly_(e.category) || String(e.date).slice(0, 7) !== month) return;
    added.total += e.amount;
    added[e.category] = (added[e.category] || 0) + e.amount;
  });
  if (!added.total) return '';
  var spend = monthSpending_(today);
  var alerts = [];
  var check = function (label, budget, after, add) {
    if (!(budget > 0)) return;
    var before = after - add;
    if (after > budget) {
      alerts.push('🚨 ' + label + '已超支 $' + formatMoney_(after - budget) + '（預算 $' + formatMoney_(budget) + '）');
    } else if (after >= budget * BUDGET_WARN_RATIO && before < budget * BUDGET_WARN_RATIO) {
      alerts.push('⚠️ ' + label + '預算只剩 $' + formatMoney_(budget - after) + '（已用 ' + Math.round(after / budget * 100) + '%）');
    }
  };
  check('本月', b.total, spend.total, added.total);
  CATEGORIES.forEach(function (c) {
    if (added[c]) check('本月' + c, categoryBudget_(b, c), spend.byCategory[c] || 0, added[c]);
  });
  return alerts.join('\n');
}

/** 每月收入：固定收入換算成每月；沒有固定收入就用上個月記到的收入。另外回傳每月固定支出。 */
function monthlyIncome_(today) {
  var income = 0;
  var fixed = 0;
  listRecurringItems_().forEach(function (i) {
    if (!(i.amount > 0)) return;
    if (i.category === INCOME_CATEGORY) income += i.amount / Math.max(1, i.every);
    else fixed += i.amount / Math.max(1, i.every);
  });
  if (income > 0) return { amount: income, from: '固定收入', fixed: fixed };
  var last = lastMonthRange_(today);
  var s = summarize_(last.start, last.end, INCOME_CATEGORY, '');
  return { amount: s.total, from: '上月收入', fixed: fixed };
}

function lastMonthRange_(today) {
  var y = +today.slice(0, 4);
  var m = +today.slice(5, 7) - 1;
  if (m === 0) {
    m = 12;
    y -= 1;
  }
  var mm = (m < 10 ? '0' : '') + m;
  return { start: y + '-' + mm + '-01', end: y + '-' + mm + '-' + daysInMonth_(y, m), month: m };
}

function formatBudgetSuggestion_(today) {
  var lines = ['💡 631 法則：收入的 60% 生活、30% 儲蓄投資、10% 保險'];
  var income = monthlyIncome_(today);
  if (income.amount > 0) {
    var a = Math.round(income.amount);
    lines.push('', '每月收入 $' + formatMoney_(a) + '（' + income.from + '）');
    lines.push('・60% 生活支出 $' + formatMoney_(a * 0.6));
    var daily = Math.round(a * 0.6 - income.fixed);
    if (income.fixed > 0) {
      lines.push('  扣掉每月固定支出 $' + formatMoney_(income.fixed) + (daily > 0
        ? '，日常花費預算 $' + formatMoney_(daily) + ' → 傳「預算 ' + daily + '」'
        : '，已經超過 60%，建議檢視固定支出'));
    } else {
      lines.push('  → 傳「預算 ' + daily + '」');
    }
    lines.push('・30% 儲蓄投資 $' + formatMoney_(a * 0.3));
    lines.push('・10% 保險防護 $' + formatMoney_(a * 0.1));
  } else {
    lines.push('', '還沒有收入紀錄，先設定「固定收入 薪水 85000 每月5號」或記「收入 薪水 85000」。');
  }
  var last = lastMonthRange_(today);
  var s = dailySpending_(last.start, last.end);
  if (s.total > 0) {
    lines.push('', '📊 ' + last.month + ' 月日常花費（不含固定支出，可當分類預算的參考）');
    CATEGORIES.forEach(function (c) {
      if (s.byCategory[c]) {
        lines.push('・' + c + ' $' + formatMoney_(s.byCategory[c]) + '（' + Math.round(s.byCategory[c] / s.total * 100) + '%）');
      }
    });
    lines.push('合計 $' + formatMoney_(s.total));
  }
  lines.push('', '每個家庭狀況不同，有小孩、房貸的生活比例會比較高。先記帳一個月，再依實際花費調整，例如「預算 餐飲 8000」。');
  return lines.join('\n');
}

// ===== Shopping.gs =====

/**
 * 購物規劃：全家共用的購物清單，以及想買的大東西的存錢計畫。
 *
 * 購物清單（工作表「購物清單」）：
 *   要買 衛生紙、牛奶     → 加進清單
 *   購物清單／要買什麼    → 列出還沒買的
 *   買好了 衛生紙         → 劃掉（記帳時品項對得上也會自動劃掉）
 *   購物清單 清空         → 全部清掉
 *
 * 存錢計畫（指令碼屬性 WISHLIST）：
 *   想買 iPhone 36000 3月前   → 加入；可以不寫期限
 *   購物計畫                 → 每項還要存多久、每月要存多少
 *   想買 刪除 iPhone          → 移除（買到了也用這個）
 */

var SHOPPING_SHEET_NAME = '購物清單';
var SHOPPING_HEADERS = ['品項', '加入者', '加入時間', '狀態'];
var WISHLIST_PROP = 'WISHLIST';

// ===== 購物清單 =====

function parseShoppingCommand_(text) {
  var t = normalizeText_(text).replace(/[ \t]+/g, ' ').trim();
  if (/^(購物清單|待買清單|採買清單|要買什麼|要買哪些|還要買什麼|買什麼)[?？]?$/.test(t)) return { action: 'list' };
  if (/^(購物清單|待買清單)\s*(清空|全部刪除|清除)$/.test(t)) return { action: 'clear' };
  var add = t.match(/^(?:要買|待買|記得買|購物清單\s*(?:加|新增|加入)?|加入購物清單|幫我記(?:得)?買)\s*[:：]?\s*([\s\S]+)$/);
  if (add) {
    // 「要買衛生紙 560」是記帳；「要買票嗎？」是聊天，都不是購物清單
    if (/(嗎|呢|吧|[?？])$/.test(add[1])) return null;
    if (/\d+\s*(元|塊)?\s*$/.test(add[1]) && !/[、，,\n]/.test(add[1])) return null;
    var items = splitShoppingItems_(add[1]);
    return items.length ? { action: 'add', items: items } : null;
  }
  var done = t.match(/^(?:買好了|買好|已買|買到了|劃掉)\s*[:：]?\s*([\s\S]+)$/);
  if (done && !/^\d/.test(done[1])) {
    var names = splitShoppingItems_(done[1]);
    return names.length ? { action: 'done', items: names } : null;
  }
  return null;
}

function splitShoppingItems_(s) {
  return String(s).split(/[、，,\n]+|\s+(?:和|跟|還有)\s+|\s+/).map(function (x) {
    return x.replace(/^(和|跟|還有)/, '').trim();
  }).filter(function (x) {
    return x && x.length <= 30;
  });
}

function getShoppingSheet_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(SHOPPING_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(SHOPPING_SHEET_NAME);
    sheet.appendRow(SHOPPING_HEADERS);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

/** 還沒買的：[{ row, name, by }] */
function pendingShopping_(sheet) {
  var last = sheet.getLastRow();
  if (last < 2) return [];
  var items = [];
  sheet.getRange(2, 1, last - 1, SHOPPING_HEADERS.length).getValues().forEach(function (r, i) {
    if (String(r[0]).trim() && String(r[3]) !== '已買') items.push({ row: i + 2, name: String(r[0]).trim(), by: String(r[1] || '') });
  });
  return items;
}

function formatShoppingList_(sheet) {
  var items = pendingShopping_(sheet);
  if (!items.length) return '🛒 購物清單是空的。\n加東西：「要買 衛生紙、牛奶」';
  return '🛒 購物清單（' + items.length + ' 項）\n' + items.map(function (x) {
    return '・' + x.name + (x.by ? '（' + x.by + '）' : '');
  }).join('\n') + '\n\n買好了傳「買好了 ' + items[0].name + '」，或記帳時會自動劃掉。';
}

function applyShoppingCommand_(cmd, who) {
  var sheet = getShoppingSheet_();
  if (cmd.action === 'list') return formatShoppingList_(sheet);
  if (cmd.action === 'clear') {
    var pending = pendingShopping_(sheet);
    for (var i = pending.length - 1; i >= 0; i--) sheet.deleteRow(pending[i].row);
    return '🧹 已清空購物清單（' + pending.length + ' 項）。';
  }
  if (cmd.action === 'add') {
    var existing = pendingShopping_(sheet).map(function (x) {
      return x.name.toLowerCase();
    });
    var now = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm');
    var added = [];
    cmd.items.forEach(function (name) {
      if (existing.indexOf(name.toLowerCase()) >= 0) return;
      sheet.appendRow([name, who || '', now, '未買']);
      existing.push(name.toLowerCase());
      added.push(name);
    });
    var head = added.length ? '🛒 已加入：' + added.join('、') : '這些都已經在清單上了。';
    return head + '\n\n' + formatShoppingList_(sheet);
  }
  if (cmd.action === 'done') {
    var crossed = crossOffShopping_(cmd.items);
    if (!crossed.length) return '購物清單上找不到「' + cmd.items.join('、') + '」。\n\n' + formatShoppingList_(sheet);
    return '✅ 已劃掉：' + crossed.join('、') + '\n\n' + formatShoppingList_(sheet);
  }
  return formatShoppingList_(sheet);
}

/** 把清單上名稱對得上的劃掉（任一方包含另一方），回傳劃掉的品項。 */
function crossOffShopping_(names) {
  var sheet = getSpreadsheet_().getSheetByName(SHOPPING_SHEET_NAME);
  if (!sheet) return [];
  var crossed = [];
  pendingShopping_(sheet).forEach(function (x) {
    var key = x.name.toLowerCase();
    var hit = names.some(function (n) {
      var k = String(n).toLowerCase();
      return k && (k.indexOf(key) >= 0 || key.indexOf(k) >= 0);
    });
    if (hit) {
      sheet.getRange(x.row, 4).setValue('已買');
      crossed.push(x.name);
    }
  });
  return crossed;
}

/** 記帳後：品項對得上購物清單的自動劃掉，回傳要附在回覆後面的文字。 */
function shoppingAfterRecord_(entries) {
  var names = entries.filter(function (e) {
    return e.category !== INCOME_CATEGORY;
  }).map(function (e) {
    return e.item;
  });
  if (!names.length) return '';
  var crossed = crossOffShopping_(names);
  return crossed.length ? '🛒 已從購物清單劃掉：' + crossed.join('、') : '';
}

/** 「購物規劃」：購物清單和存錢計畫一起看。 */
function formatShoppingPlan_(today) {
  return formatShoppingList_(getShoppingSheet_()) + '\n\n' + formatWishes_(today);
}

// ===== 想買的東西：存錢計畫 =====

function parseWishCommand_(text) {
  var t = normalizeText_(text).replace(/\s+/g, ' ').trim();
  if (/^(購物計畫|購物計劃|想買清單|想買什麼|存錢計畫|願望清單)$/.test(t)) return { action: 'list' };
  var m = t.match(/^(?:想買|想要買|計畫買|打算買|存錢買)\s*([\s\S]+)$/);
  if (!m) return null;
  var rest = m[1].trim();
  var del = rest.match(/^(?:刪除|移除|取消|買了|買到了)\s*(.+)$/);
  if (del) return { action: 'delete', name: del[1].trim() };
  var deadline = '';
  rest = rest.replace(/\s*((?:\d{4}\s*年\s*)?\d{1,2}\s*月(?:前|底|之前)?|年底(?:前)?|明年|\d+\s*個月(?:內|後|之內)?)\s*$/, function (all) {
    deadline = all.trim();
    return '';
  }).trim();
  var price = rest.match(/^(.+?)\s*(\d+(?:\.\d+)?)\s*(萬)?\s*(元|塊)?$/);
  if (!price || !price[1].trim()) return { action: 'invalid' };
  var amount = Math.round(Number(price[2]) * (price[3] ? 10000 : 1));
  if (!(amount > 0)) return { action: 'invalid' };
  return { action: 'add', name: price[1].trim(), price: amount, deadline: deadline };
}

/** 期限文字 → 'YYYY-MM'（那個月底前要買到）；看不懂或沒寫回傳 ''。 */
function wishDeadline_(text, today) {
  if (!text) return '';
  var y = +today.slice(0, 4);
  var mo = +today.slice(5, 7);
  var pad = function (yy, mm) {
    return yy + '-' + (mm < 10 ? '0' : '') + mm;
  };
  var n = text.match(/(\d+)\s*個月/);
  if (n) {
    // 「6個月內」：含這個月共 6 個月
    var total = mo + +n[1] - 1;
    return pad(y + Math.floor((total - 1) / 12), ((total - 1) % 12) + 1);
  }
  if (/年底/.test(text)) return pad(y, 12);
  if (/明年/.test(text)) return pad(y + 1, 12);
  var m = text.match(/(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月/);
  if (!m || +m[2] < 1 || +m[2] > 12) return '';
  var yy = m[1] ? +m[1] : (+m[2] < mo ? y + 1 : y);
  return pad(yy, +m[2]);
}

function getWishes_() {
  try {
    var list = JSON.parse(getProp_(WISHLIST_PROP, false) || '[]');
    return Array.isArray(list) ? list : [];
  } catch (err) {
    return [];
  }
}

function saveWishes_(list) {
  var props = PropertiesService.getScriptProperties();
  if (list.length) props.setProperty(WISHLIST_PROP, JSON.stringify(list));
  else props.deleteProperty(WISHLIST_PROP);
}

function applyWishCommand_(cmd, today, who) {
  if (cmd.action === 'invalid') {
    return '存錢計畫的用法：\n・想買 iPhone 36000 3月前\n・想買 冷氣 4.5萬\n・購物計畫（看進度）\n・想買 刪除 iPhone';
  }
  var list = getWishes_();
  if (cmd.action === 'delete') {
    var key = cmd.name.toLowerCase();
    var left = list.filter(function (w) {
      return String(w.name).toLowerCase() !== key;
    });
    if (left.length === list.length) return '購物計畫裡沒有「' + cmd.name + '」。\n\n' + formatWishes_(today);
    saveWishes_(left);
    return '🗑️ 已移除「' + cmd.name + '」\n\n' + formatWishes_(today);
  }
  if (cmd.action === 'add') {
    var by = wishDeadline_(cmd.deadline, today);
    list = list.filter(function (w) {
      return String(w.name).toLowerCase() !== cmd.name.toLowerCase();
    });
    list.push({ name: cmd.name, price: cmd.price, by: by, who: who || '', added: today });
    saveWishes_(list);
    return '🎯 已加入購物計畫：' + cmd.name + ' $' + formatMoney_(cmd.price) + (by ? '（' + by.replace('-', '/') + ' 前）' : '') +
      '\n\n' + formatWishes_(today);
  }
  return formatWishes_(today);
}

/** 最近 3 個完整月份的平均每月結餘（收入 − 支出），沒有收入紀錄回傳 null。 */
function averageMonthlySaving_(today) {
  var y = +today.slice(0, 4);
  var m = +today.slice(5, 7);
  var months = [];
  for (var i = 1; i <= 3; i++) {
    var mm = m - i;
    var yy = y;
    while (mm <= 0) {
      mm += 12;
      yy -= 1;
    }
    months.push(yy + '-' + (mm < 10 ? '0' : '') + mm);
  }
  var income = 0;
  var expense = 0;
  var seen = {};
  readRows_().forEach(function (r) {
    var key = String(r[COL.date]).slice(0, 7);
    if (months.indexOf(key) < 0) return;
    var amount = Number(r[COL.amount]) || 0;
    if (r[COL.category] === INCOME_CATEGORY) {
      income += amount;
      seen[key] = true;
    } else {
      expense += amount;
    }
  });
  var n = Object.keys(seen).length;
  if (!n) return null;
  return Math.round((income - expense) / n);
}

function monthsUntil_(today, by) {
  var diff = (+by.slice(0, 4) - +today.slice(0, 4)) * 12 + (+by.slice(5, 7) - +today.slice(5, 7)) + 1;
  return Math.max(1, diff);
}

function formatWishes_(today) {
  var list = getWishes_();
  if (!list.length) return '🎯 購物計畫是空的。\n加入想買的東西：「想買 iPhone 36000 3月前」';
  var saving = averageMonthlySaving_(today);
  var lines = ['🎯 購物計畫'];
  var needPerMonth = 0;
  var total = 0;
  list.forEach(function (w) {
    total += w.price;
    var line = '・' + w.name + ' $' + formatMoney_(w.price);
    if (w.by) {
      var months = monthsUntil_(today, w.by);
      var per = Math.ceil(w.price / months);
      needPerMonth += per;
      line += '｜' + w.by.replace('-', '/') + ' 前，還有 ' + months + ' 個月，每月要存 $' + formatMoney_(per);
    } else if (saving > 0) {
      line += '｜照目前結餘約 ' + Math.max(1, Math.ceil(w.price / saving)) + ' 個月可以買';
    }
    lines.push(line);
  });
  lines.push('', '合計 $' + formatMoney_(total));
  if (saving === null) {
    lines.push('還沒有收入紀錄，算不出每月結餘。記收入：「收入 薪水 85000」');
  } else {
    lines.push('最近 3 個月平均每月結餘 $' + formatMoney_(saving));
    if (needPerMonth > 0) {
      lines.push(needPerMonth <= saving
        ? '✅ 有期限的項目每月要存 $' + formatMoney_(needPerMonth) + '，目前的結餘夠'
        : '⚠️ 有期限的項目每月要存 $' + formatMoney_(needPerMonth) + '，比結餘多 $' + formatMoney_(needPerMonth - saving) + '，可能要延後或調整預算');
    }
  }
  lines.push('', '買到了傳「想買 刪除 ' + list[0].name + '」');
  return lines.join('\n');
}

// ===== WebSync.gs =====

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

// ===== Modify.gs =====

/**
 * 修改與刪除記帳。只能改、刪自己記的帳。
 *
 * 修改：
 *   修改 150            → 最近一筆的金額改成 150
 *   修改 交通            → 最近一筆的分類改成交通
 *   修改 品項 早餐        → 最近一筆的品項改成早餐
 *   修改 午餐 150        → 最近一筆「午餐」的金額改成 150
 *   午餐改成150、鯖魚改成 餐飲
 *   修改 日期 9/30、修改 薪水 月份 9月、薪水改成9月 → 改日期（只說月份就改到那個月的同一天）
 * 刪除：
 *   刪除                → 最近一次記的帳（同一則訊息的多筆一起刪）
 *   刪除 午餐            → 最近一筆「午餐」
 *   刪除 昨天 停車 60     → 昨天、品項含「停車」、金額 60 的那筆
 *
 * 回傳的指令物件：
 *   { action: 'edit', keyword, date, amount, newAmount, newCategory, newItem, newDate, newMonth }
 *   { action: 'delete', keyword, date, amount }
 *   { action: 'invalid', usage }
 */

function parseModifyCommand_(text, today) {
  var t = normalizeText_(text);
  // 提到固定支出的交給固定支出指令或 AI，不改帳本
  if (/固定支出|固定收入|訂閱/.test(t)) return null;

  // 「重複記帳了，刪除」「刪除重複」：刪掉自己最近重複的那筆
  if (/重複|重覆|記兩次|記了兩次/.test(t) && /刪|移除|取消|撤銷/.test(t)) return { action: 'dedupe' };

  // 復原上一次的刪除或修改
  if (/^(恢復|復原|還原|取消刪除|撤銷刪除|undo)$/i.test(t)) return { action: 'undo' };
  if (/^確認刪除$/.test(t)) return { action: 'delete', keyword: '', date: '', amount: null, confirmed: true };

  // 「取消」只能單獨使用；指定刪除哪筆要用「刪除」，避免「取消聚餐」這種聊天誤刪
  if (t === '取消') return { action: 'delete', keyword: '', date: '', amount: null };
  var del = t.match(/^刪除\s*(.*)$/);
  if (del) {
    var target = parseTarget_(del[1].trim(), today);
    if (!target) return { action: 'invalid', usage: modifyUsage_() };
    target.action = 'delete';
    return target;
  }

  // 「午餐改成150」「鯖魚改成 餐飲」
  var inline = t.match(/^(.+?)\s*改(?:成|為)?\s*(.+)$/);
  var edit = t.match(/^(修改|更正|更改|改成)\s*(.*)$/);
  if (!inline && !edit) return null;

  var cmd = { action: 'edit', keyword: '', date: '', month: '', amount: null, newAmount: null, newCategory: '', newItem: '', newDate: '', newMonth: 0 };
  var keywordPart;
  var changePart;
  if (inline && !edit) {
    keywordPart = inline[1].replace(/的?(日期|月份)$/, '');
    changePart = inline[2];
  } else {
    // 「修改 午餐 品項 早餐」「修改 150」「修改 午餐 金額 150」「修改薪水月份為9月」
    var rest = edit[2].trim();
    var dateMatch = rest.match(/^(.*?)\s*的?(?:日期|月份)\s*(?:改成|改為|為|成|到|[:：])?\s*(.+)$/);
    var itemMatch = rest.match(/^(.*?)\s*(?:品項|改名|名稱)\s*[:：]?\s*(.+)$/);
    if (dateMatch) {
      keywordPart = dateMatch[1];
      changePart = dateMatch[2];
    } else if (itemMatch) {
      keywordPart = itemMatch[1];
      cmd.newItem = itemMatch[2].trim();
      changePart = '';
    } else {
      var tokens = rest.split(/\s+/).filter(function (x) {
        return x;
      });
      var last = tokens.pop() || '';
      keywordPart = tokens.join(' ');
      changePart = last;
    }
  }

  var change = String(changePart || '').replace(/^(金額|分類)\s*[:：]?\s*/, '').trim();
  if (change) {
    var num = change.match(/^(\d+(?:\.\d+)?)\s*(元|塊錢|塊)?$/);
    var newDate = parseDateValue_(change, today);
    if (newDate) {
      if (newDate.date > today) return { action: 'invalid', usage: modifyUsage_() };
      cmd.newDate = newDate.date || '';
      cmd.newMonth = newDate.month || 0;
    } else if (num) {
      cmd.newAmount = Math.round(Number(num[1]));
    } else if (CATEGORIES.indexOf(change) >= 0) {
      cmd.newCategory = change;
    } else if (inline && !edit) {
      // 「計畫改成明天」這種聊天不是修改指令
      return null;
    } else if (/\d/.test(change)) {
      // 「修改 房租 9900元每月1號」這種看不懂的寫法，不要直接拿來當品項名稱
      return { action: 'invalid', usage: modifyUsage_() };
    } else {
      cmd.newItem = change;
    }
  }
  if (!(cmd.newAmount > 0) && !cmd.newCategory && !cmd.newItem && !cmd.newDate && !cmd.newMonth) {
    return { action: 'invalid', usage: modifyUsage_() };
  }

  var target2 = parseTarget_(String(keywordPart || '').replace(/(金額|分類)$/, '').trim(), today);
  if (!target2) return { action: 'invalid', usage: modifyUsage_() };
  cmd.keyword = target2.keyword;
  cmd.date = target2.date;
  cmd.month = target2.month;
  cmd.amount = target2.amount;
  return cmd;
}

/** 要改成的日期：「9/30」「昨天」「2026-09-05」→ { date }；「9月」「上個月」→ { month }。 */
function parseDateValue_(s, today) {
  s = s.replace(/^(改成|改為|為|成|到)\s*/, '').trim();
  var d = matchDatePrefix_(s, today);
  if (d && d.length === s.length) return { date: d.date };
  var m = s.match(/^(\d{1,2})月份?$/);
  if (m && +m[1] >= 1 && +m[1] <= 12) return { month: +m[1] };
  if (/^(上個月|上月)$/.test(s)) return { month: (+today.slice(5, 7) + 10) % 12 + 1 };
  if (/^(這個月|本月)$/.test(s)) return { month: +today.slice(5, 7) };
  return null;
}

/** 「昨天 停車 60」「9月 薪水」→ { date, month, keyword, amount }，空字串代表「最近一筆」。 */
function parseTarget_(s, today) {
  var target = { keyword: '', date: '', month: '', amount: null };
  s = s.replace(/^(剛剛|剛才|最近一筆|上一筆|那筆|的)\s*/, '').replace(/(那筆|的)$/, '').trim();
  // 從明細複製的「09-11 薪水 $89,000（李宗諭）」：去掉記錄人、$ 與千分位
  s = s.replace(/\s*[（(][^（）()]*[）)]$/, '').replace(/\$\s*/g, '').replace(/(\d),(?=\d{3}(?!\d))/g, '$1').trim();
  if (!s) return target;
  // 明細的日期格式「09-11」（兩位數補零，避免把「7-11」這種店名當成日期）
  var md = s.match(/^(\d{2})-(\d{2})(?=\s)/);
  if (md && +md[1] >= 1 && +md[1] <= 12) s = +md[1] + '/' + +md[2] + s.slice(md[0].length);
  var d = matchDatePrefix_(s, today);
  if (d) {
    target.date = d.date;
    s = s.slice(d.length).trim();
  } else {
    var mo = matchMonthPrefix_(s, today);
    if (mo) {
      target.month = mo.date.slice(0, 7);
      s = s.slice(mo.length).trim();
    }
  }
  var m = s.match(/^(.*?)\s*(\d+(?:\.\d+)?)\s*(元|塊錢|塊)?$/);
  if (m && m[1].trim()) {
    target.amount = Math.round(Number(m[2]));
    s = m[1].trim();
  }
  target.keyword = s.replace(/^的|的$/g, '').trim();
  return target;
}

/**
 * 找出要修改或刪除的列。
 * @return {{ rows: Array<{row: number, values: Array}>, ambiguous: boolean }}
 *   沒有條件時回傳最近一則訊息的所有列；有條件時回傳最近一筆符合的列。
 */
function findTargetRows_(userId, target) {
  var sheet = getLedgerSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return { rows: [] };
  var values = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
  var dateOf = function (v) {
    return v instanceof Date ? Utilities.formatDate(v, TIMEZONE, 'yyyy-MM-dd') : String(v);
  };

  var hasCriteria = target.keyword || target.date || target.month || target.amount;
  for (var i = values.length - 1; i >= 0; i--) {
    var r = values[i];
    if (r[COL.userId] !== userId) continue;
    if (!hasCriteria) {
      var messageId = r[COL.messageId];
      var group = [];
      for (var j = i; j >= 0; j--) {
        if (values[j][COL.userId] === userId && values[j][COL.messageId] === messageId) {
          group.unshift({ row: j + 2, values: values[j] });
        }
      }
      return { rows: group };
    }
    var text = (String(r[COL.item]) + ' ' + String(r[COL.note])).toLowerCase();
    if (target.keyword && text.indexOf(target.keyword.toLowerCase()) < 0) continue;
    if (target.date && dateOf(r[COL.date]) !== target.date) continue;
    if (target.month && dateOf(r[COL.date]).slice(0, 7) !== target.month) continue;
    if (target.amount && Number(r[COL.amount]) !== target.amount) continue;
    return { rows: [{ row: i + 2, values: r }] };
  }
  return { rows: [] };
}

function describeRow_(r) {
  var d = r[COL.date] instanceof Date ? Utilities.formatDate(r[COL.date], TIMEZONE, 'yyyy-MM-dd') : String(r[COL.date]);
  return d + ' ' + r[COL.category] + ' ' + r[COL.item] + ' $' + formatMoney_(r[COL.amount]);
}

function notFound_(target, userId) {
  if (!target.keyword && !target.date && !target.month && !target.amount) return '找不到你可以修改或刪除的紀錄。';
  var month = target.month ? +target.month.slice(5) + '月' : '';
  var desc = [target.date || month, target.keyword, target.amount ? '$' + target.amount : ''].filter(function (x) {
    return x;
  }).join(' ');
  var text = '找不到你記的「' + desc + '」。';
  // 指定了日期或月份卻找不到：可能是當初記錯日期，列出同名的那筆，教他先改日期
  if ((target.date || target.month) && target.keyword && userId) {
    var other = findTargetRows_(userId, { keyword: target.keyword, date: '', month: '', amount: target.amount }).rows[0];
    if (other) {
      return text + '\n你最近記的「' + target.keyword + '」是：' + describeRow_(other.values) +
        '\n如果這筆其實是' + (month || target.date) + '的，先傳「修改 ' + other.values[COL.item] + ' ' + Number(other.values[COL.amount]) +
        ' ' + (month ? '月份 ' + month : '日期 ' + target.date) + '」，再修改金額。';
    }
  }
  return text + '\n只能修改或刪除自己記的帳；其他人記的可以到試算表直接改。';
}

/**
 * 刪除自己最近重複的帳：在自己最近 20 筆裡，日期、品項、金額都相同的只留第一筆。
 * 找不到完全相同的，再看同一天、同金額的（例如照片辨識出的品項名稱略有不同）。
 */
function deleteDuplicates_(userId) {
  var sheet = getLedgerSheet_();
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  var values = sheet.getRange(2, 1, lastRow - 1, HEADERS.length).getValues();
  var dateOf = function (v) {
    return v instanceof Date ? Utilities.formatDate(v, TIMEZONE, 'yyyy-MM-dd') : String(v);
  };
  var mine = [];
  for (var i = values.length - 1; i >= 0 && mine.length < 20; i--) {
    if (values[i][COL.userId] === userId) mine.unshift({ row: i + 2, values: values[i] });
  }
  var findDups = function (keyOf) {
    var seen = {};
    return mine.filter(function (x) {
      var key = keyOf(x.values);
      if (seen[key]) return true;
      seen[key] = true;
      return false;
    });
  };
  var dups = findDups(function (r) {
    return dateOf(r[COL.date]) + '|' + r[COL.item] + '|' + Number(r[COL.amount]);
  });
  if (!dups.length) {
    dups = findDups(function (r) {
      return dateOf(r[COL.date]) + '|' + Number(r[COL.amount]);
    });
  }
  // 由下往上刪，列號才不會跑掉
  for (var j = dups.length - 1; j >= 0; j--) sheet.deleteRow(dups[j].row);
  return dups;
}

/**
 * 記住上一次的刪除或修改，傳「恢復」可以復原（6 小時內，每人只記最近一次）。
 * 刪除：存整列內容，恢復時加回帳本。修改：存修改前後的內容，該列沒再被改過才還原。
 */
var UNDO_TTL_SECONDS = 6 * 60 * 60;

function rowToText_(values) {
  return values.map(function (v, i) {
    if (v instanceof Date) {
      return Utilities.formatDate(v, TIMEZONE, i === COL.date ? 'yyyy-MM-dd' : 'yyyy-MM-dd HH:mm:ss');
    }
    // 訊息 ID 要維持文字，避免長數字失去精度
    return i === COL.messageId ? "'" + v : v;
  });
}

function saveUndo_(userId, payload) {
  try {
    CacheService.getScriptCache().put('undo:' + userId, JSON.stringify(payload), UNDO_TTL_SECONDS);
  } catch (e) {
    console.warn('無法記住復原資料：' + e);
  }
}

function applyUndo_(userId) {
  var cache = CacheService.getScriptCache();
  var raw = cache.get('undo:' + userId);
  if (!raw) return '沒有可以恢復的動作（只能恢復 6 小時內自己最近一次的刪除或修改）。';
  var undo = JSON.parse(raw);
  var sheet = getLedgerSheet_();
  if (undo.type === 'delete') {
    undo.rows.forEach(function (values) {
      sheet.appendRow(values);
    });
    cache.remove('undo:' + userId);
    return '↩️ 已恢復 ' + undo.rows.length + ' 筆：\n' + undo.rows.map(function (v) {
      return '・' + v[COL.date] + ' ' + v[COL.category] + ' ' + v[COL.item] + ' $' + formatMoney_(v[COL.amount]);
    }).join('\n');
  }
  if (undo.type === 'edit') {
    var lastRow = sheet.getLastRow();
    var row = undo.row;
    var current = row <= lastRow ? sheet.getRange(row, 1, 1, HEADERS.length).getValues()[0] : null;
    var same = current && String(current[COL.item]) === String(undo.after[COL.item]) &&
      Number(current[COL.amount]) === Number(undo.after[COL.amount]) &&
      String(current[COL.category]) === String(undo.after[COL.category]) &&
      current[COL.userId] === userId;
    if (!same) return '那筆帳之後又被改過或刪掉了，無法自動恢復，請直接修改。';
    sheet.getRange(row, COL.category + 1).setValue(undo.before[COL.category]);
    sheet.getRange(row, COL.item + 1).setValue(undo.before[COL.item]);
    sheet.getRange(row, COL.amount + 1).setValue(undo.before[COL.amount]);
    sheet.getRange(row, COL.date + 1).setValue(undo.before[COL.date]);
    cache.remove('undo:' + userId);
    return '↩️ 已恢復修改前的內容：' + undo.before[COL.date] + ' ' + undo.before[COL.category] + ' ' +
      undo.before[COL.item] + ' $' + formatMoney_(undo.before[COL.amount]);
  }
  return '沒有可以恢復的動作。';
}

/** 執行修改或刪除，回傳回覆文字。 */
function applyModifyCommand_(cmd, userId) {
  if (cmd.action === 'invalid') return cmd.usage;
  if (cmd.action === 'undo') return applyUndo_(userId);
  if (cmd.action === 'dedupe') {
    var removed = deleteDuplicates_(userId);
    if (!removed.length) return '你最近記的帳沒有重複的。\n要刪最近一筆請傳「刪除」，指定哪一筆例如「刪除 健身房」。';
    saveUndo_(userId, {
      type: 'delete',
      rows: removed.map(function (x) {
        return rowToText_(x.values);
      })
    });
    return '🗑️ 已刪除重複的 ' + removed.length + ' 筆（保留第一筆）：\n' + removed.map(function (x) {
      return '・' + describeRow_(x.values);
    }).join('\n') + '\n\n刪錯了？傳「恢復」就能復原。';
  }
  var found = findTargetRows_(userId, cmd);
  if (found.rows.length === 0) {
    var isRecurring = cmd.action === 'delete' && cmd.keyword && listRecurringItems_().some(function (item) {
      return item.name.toLowerCase() === cmd.keyword.toLowerCase();
    });
    if (isRecurring) return '「' + cmd.keyword + '」是固定支出，要刪除請傳「固定支出 刪除 ' + cmd.keyword + '」。';
    return notFound_(cmd, userId);
  }
  var sheet = getLedgerSheet_();

  if (cmd.action === 'delete') {
    // 只傳「刪除」卻會刪掉好幾筆時，先列出來請對方確認，避免一次誤刪多筆
    var noCriteria = !cmd.keyword && !cmd.date && !cmd.month && !cmd.amount;
    if (noCriteria && found.rows.length > 1 && !cmd.confirmed) {
      return '你最近一次記了 ' + found.rows.length + ' 筆：\n' + found.rows.map(function (x) {
        return '・' + describeRow_(x.values);
      }).join('\n') + '\n\n全部刪除請傳「確認刪除」；只刪一筆請傳「刪除 ' + found.rows[0].values[COL.item] + '」。';
    }
    saveUndo_(userId, {
      type: 'delete',
      rows: found.rows.map(function (x) {
        return rowToText_(x.values);
      })
    });
    // 由下往上刪，列號才不會跑掉
    for (var i = found.rows.length - 1; i >= 0; i--) {
      sheet.deleteRow(found.rows[i].row);
    }
    return '🗑️ 已刪除：\n' + found.rows.map(function (x) {
      return '・' + describeRow_(x.values);
    }).join('\n') + '\n\n刪錯了？傳「恢復」就能復原。';
  }

  if (found.rows.length > 1) {
    return '你最近一次記了 ' + found.rows.length + ' 筆，請指定要改哪一筆，例如：\n' +
      found.rows.map(function (x) {
        return '・修改 ' + x.values[COL.item] + ' 150';
      }).slice(0, 3).join('\n');
  }

  var target = found.rows[0];
  var before = describeRow_(target.values);
  var beforeValues = rowToText_(target.values);
  var after = target.values.slice();
  if (cmd.newAmount > 0) {
    sheet.getRange(target.row, COL.amount + 1).setValue(cmd.newAmount);
    after[COL.amount] = cmd.newAmount;
  }
  if (cmd.newCategory) {
    sheet.getRange(target.row, COL.category + 1).setValue(cmd.newCategory);
    after[COL.category] = cmd.newCategory;
  }
  if (cmd.newItem) {
    sheet.getRange(target.row, COL.item + 1).setValue(cmd.newItem);
    after[COL.item] = cmd.newItem;
  }
  if (cmd.newDate || cmd.newMonth) {
    var today = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
    var newDate = cmd.newDate || monthDate_(cmd.newMonth, beforeValues[COL.date], today);
    sheet.getRange(target.row, COL.date + 1).setValue(newDate);
    after[COL.date] = newDate;
  }
  saveUndo_(userId, { type: 'edit', row: target.row, before: beforeValues, after: rowToText_(after) });
  return '✏️ 已修改\n・原本：' + before + '\n・改成：' + describeRow_(after) + '\n改錯了？傳「恢復」就能復原。';
}

function modifyUsage_() {
  return [
    '修改的用法（只能改自己記的帳）：',
    '・修改 150 → 最近一筆的金額',
    '・修改 交通 → 最近一筆的分類',
    '・修改 品項 早餐 → 最近一筆的品項',
    '・修改 日期 9/30、修改 薪水 月份 9月 → 改日期',
    '・午餐改成150 → 最近一筆「午餐」',
    '',
    '刪除的用法：',
    '・刪除 → 最近一次記的帳',
    '・刪除 午餐 → 最近一筆「午餐」',
    '・刪除 昨天 停車 60 → 指定日期、品項、金額',
    '・刪除重複 → 重複記到的帳只留一筆',
    '・恢復 → 復原上一次的刪除或修改'
  ].join('\n');
}

// ===== Parser.gs =====

/**
 * 用 AI 把一則訊息（文字或收據照片）解析成結構化資料。
 *
 * 使用哪種解析方式由指令碼屬性決定：
 *   AI_PROVIDER = 'rules'、'gemini' 或 'claude'。
 *   沒設定時：有 GEMINI_API_KEY 用 Gemini，有 ANTHROPIC_API_KEY 用 Claude，都沒有就用免費的規則辨識（Rules.gs）。
 *
 * 回傳格式：
 *   {
 *     intent: 'record' | 'query' | 'analysis' | 'recurring' | 'modify' | 'other',
 *     entries: [{ date, category, item, amount, note }],   // intent = record
 *     query: { start_date, end_date, category, keyword, detail }  // intent = query 或 analysis
 *     recurring: { action, name, amount, amountBlank, day, every, category }  // intent = recurring
 *     modify: { action, keyword, date, amount, newAmount, newCategory, newItem }  // intent = modify
 *   }
 */

/**
 * @param {Object} input  { text: string } 或 { imageBase64: string, mediaType: string }
 * @param {string} today  YYYY-MM-DD
 */
function parseMessage_(input, today) {
  var provider = getProvider_();
  var parsed;
  var aiError = '';
  // 按鈕和固定指令（本月、本週分析、本月 明細…）不需要 AI：省額度，AI 忙線時也照常運作
  if (input.text && isFixedCommand_(input.text)) provider = 'rules';
  // 「晚餐$150晚餐義大利麵$205」：先在每個金額後面補分隔，AI 和規則辨識都比較不會黏成一筆
  if (input.text) input = { text: splitDollarEntries_(input.text) };
  try {
    if (provider === 'gemini') {
      parsed = parseWithGemini_(input, today);
    } else if (provider === 'claude') {
      parsed = parseWithClaude_(input, today);
    } else {
      parsed = parseWithRules_(input.text, today);
    }
  } catch (err) {
    // AI 忙線或出錯時，文字訊息改用免費的規則辨識，「午餐 120」這類格式照樣能記帳
    if (provider === 'rules' || !input.text) throw err;
    console.warn('AI 解析失敗，改用規則辨識：' + (err.message || err));
    aiError = String(err.message || err);
    parsed = parseWithRules_(input.text, today);
  }
  var result = validateParsed_(parsed, today);
  result.aiError = aiError;
  // 「9月薪水 89000」：AI 有時只看到「薪水」而記成今天，開頭有月份就改成那個月
  var month = input.text && result.intent === 'record' ? matchMonthPrefix_(normalizeText_(input.text).trim(), today) : null;
  if (month) {
    result.entries.forEach(function (e) {
      if (e.date === today) e.date = month.date;
      e.item = e.item.replace(/^\d{1,2}月份?\s*/, '') || e.item;
    });
  }
  return result;
}

function isFixedCommand_(text) {
  var t = normalizeText_(text).replace(/\s+/g, ' ');
  var period = '(今天|昨天|本週|這週|上週|本月|這個月|上月|上個月|今年|(\\d{4}年)?\\d{1,2}月份?)';
  return new RegExp('^' + period + '( ?(明細|收入))?( ?明細)?$').test(t) ||
    new RegExp('^' + period + '? ?分析$').test(t);
}

/**
 * AI 回傳的資料寫入試算表前再檢查一次：金額為正數、日期格式正確且不在未來、分類合法。
 * 不合格的記帳筆數直接丟掉，查詢欄位補上預設值。
 */
function validateParsed_(parsed, today) {
  parsed = parsed || {};
  var intent = ['record', 'query', 'analysis', 'recurring', 'modify', 'other'].indexOf(parsed.intent) >= 0 ? parsed.intent : 'other';
  var isDate = function (s) {
    return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + 'T00:00:00Z'));
  };

  var entries = (parsed.entries || []).map(function (e) {
    var amount = Math.round(Number(e && e.amount));
    var item = String((e && e.item) || '').trim();
    if (!(amount > 0) || !isFinite(amount) || !item) return null;
    return {
      date: isDate(e.date) && e.date <= today ? e.date : today,
      category: CATEGORIES.indexOf(e.category) >= 0 || e.category === INCOME_CATEGORY ? e.category : '其他',
      item: item.slice(0, 100),
      amount: amount,
      note: String(e.note || '').trim().slice(0, 200)
    };
  }).filter(function (e) {
    return e;
  });

  var q = parsed.query || {};
  var monthStart = today.slice(0, 8) + '01';
  var start = isDate(q.start_date) ? q.start_date : monthStart;
  var end = isDate(q.end_date) ? q.end_date : today;
  if (start > end) {
    var tmp = start;
    start = end;
    end = tmp;
  }
  var query = {
    start_date: start,
    end_date: end,
    category: CATEGORIES.indexOf(q.category) >= 0 || q.category === INCOME_CATEGORY ? q.category : '全部',
    keyword: String(q.keyword || '').trim().slice(0, 50),
    detail: q.detail === true
  };

  var r = parsed.recurring || {};
  var int = function (v, min, max) {
    var n = Math.round(Number(v));
    return n >= min && n <= max ? n : null;
  };
  var recurring = {
    action: ['upsert', 'delete', 'list'].indexOf(r.action) >= 0 ? r.action : 'list',
    name: String(r.name || '').trim().slice(0, 50),
    amount: int(r.amount, 1, 10000000),
    amountBlank: false,
    day: int(r.day, 1, 31),
    every: int(r.every, 1, 12),
    month: null,
    category: r.kind === '收入' ? INCOME_CATEGORY : null
  };

  var mo = parsed.modify || {};
  var modify = {
    action: mo.action === 'delete' ? 'delete' : 'edit',
    keyword: String(mo.keyword || '').trim().slice(0, 50),
    date: isDate(mo.date) ? mo.date : '',
    amount: int(mo.amount, 1, 10000000),
    newAmount: int(mo.new_amount, 1, 10000000),
    newCategory: CATEGORIES.indexOf(mo.new_category) >= 0 ? mo.new_category : '',
    newItem: String(mo.new_item || '').trim().slice(0, 100)
  };
  if (intent === 'modify' && modify.action === 'edit' && !modify.newAmount && !modify.newCategory && !modify.newItem) {
    intent = 'other';
  }

  if (intent === 'record' && entries.length === 0) intent = 'other';
  if (intent === 'recurring' && recurring.action !== 'list' && !recurring.name) intent = 'other';
  var statedTotal = Math.round(Number(parsed.statedTotal));
  return {
    intent: intent, entries: entries, query: query, recurring: recurring, modify: modify,
    statedTotal: statedTotal > 0 ? statedTotal : null
  };
}

/**
 * 呼叫外部 API，遇到暫時性錯誤（429、5xx、連線失敗）時等一下再試，最多重試兩次。
 * LINE 的回覆權杖有時效，所以總等待時間控制在幾秒內。
 */
function fetchWithRetry_(url, options) {
  var waits = [1000, 3000];
  for (var attempt = 0; ; attempt++) {
    var res = null;
    try {
      res = UrlFetchApp.fetch(url, options);
    } catch (err) {
      if (attempt >= waits.length) throw err;
    }
    if (res) {
      var code = res.getResponseCode();
      if ((code !== 429 && code < 500) || attempt >= waits.length) return res;
    }
    Utilities.sleep(waits[attempt]);
  }
}

/** @return {'rules'|'gemini'|'claude'} */
function getProvider_() {
  var provider = getProp_('AI_PROVIDER', false);
  if (provider) return provider;
  if (getProp_('GEMINI_API_KEY', false)) return 'gemini';
  if (getProp_('ANTHROPIC_API_KEY', false)) return 'claude';
  return 'rules';
}

// 以函式回傳而不是全域變數：Apps Script 依檔案順序載入，避免 CATEGORIES 尚未定義
function getParseSchema_() {
  return {
    type: 'object',
    properties: {
      intent: { type: 'string', enum: ['record', 'query', 'analysis', 'recurring', 'modify', 'other'] },
      entries: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            date: { type: 'string', description: 'YYYY-MM-DD' },
            category: { type: 'string', enum: CATEGORIES.concat([INCOME_CATEGORY]) },
            item: { type: 'string' },
            amount: { type: 'number' },
            note: { type: 'string' }
          },
          required: ['date', 'category', 'item', 'amount', 'note'],
          additionalProperties: false
        }
      },
      recurring: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['upsert', 'delete', 'list'] },
          name: { type: 'string' },
          amount: { type: 'number', description: '每期金額；沒提到或金額不固定填 0' },
          day: { type: 'number', description: '每月幾號扣款；沒提到填 0' },
          every: { type: 'number', description: '每幾個月一期；沒提到填 0' },
          kind: { type: 'string', enum: ['支出', '收入'], description: '固定收入（薪水等）填收入，其他填支出' }
        },
        required: ['action', 'name', 'amount', 'day', 'every', 'kind'],
        additionalProperties: false
      },
      modify: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['edit', 'delete'] },
          keyword: { type: 'string', description: '要找的品項關鍵字；指最近一筆就空字串' },
          date: { type: 'string', description: 'YYYY-MM-DD；沒指定日期就空字串' },
          amount: { type: 'number', description: '原本的金額，用來找出那一筆；沒提到填 0' },
          new_amount: { type: 'number', description: '改成的金額；不改填 0' },
          new_category: { type: 'string', enum: [''].concat(CATEGORIES) },
          new_item: { type: 'string', description: '改成的品項名稱；不改就空字串' }
        },
        required: ['action', 'keyword', 'date', 'amount', 'new_amount', 'new_category', 'new_item'],
        additionalProperties: false
      },
      query: {
        type: 'object',
        properties: {
          start_date: { type: 'string', description: 'YYYY-MM-DD' },
          end_date: { type: 'string', description: 'YYYY-MM-DD' },
          category: { type: 'string', enum: ['全部'].concat(CATEGORIES).concat([INCOME_CATEGORY]) },
          keyword: { type: 'string', description: '品項或店名關鍵字，沒有就空字串' },
          detail: { type: 'boolean', description: '是否要列出每一筆明細' }
        },
        required: ['start_date', 'end_date', 'category', 'keyword', 'detail'],
        additionalProperties: false
      }
    },
    required: ['intent', 'entries', 'query', 'recurring', 'modify'],
    additionalProperties: false
  };
}

function buildSystemPrompt_(today) {
  return [
    '你是家庭記帳助理，負責把家人在 LINE 傳來的訊息轉成記帳資料。',
    '今天是 ' + today + '（台灣時間）。「昨天」「上週五」等相對日期請依此換算成 YYYY-MM-DD。',
    '',
    '分類只能是：' + CATEGORIES.join('、') + '。',
    '- 餐飲：三餐、飲料、零食、外送、買菜',
    '- 交通：油錢、停車、捷運、公車、高鐵、計程車、過路費、車輛保養',
    '- 日用品：清潔用品、衛生紙、盥洗用品、家用小物',
    '- 醫療：看診、掛號、藥品、保健食品、牙醫',
    '- 育兒：尿布、奶粉、副食品、嬰幼兒用品、童裝、玩具、托嬰、幼兒園、安親班、才藝課、補習',
    '- 學費：學費、學分費、學雜費、註冊費（學期才繳一次，不算在每月支出）',
    '- 旅遊：出國或國內旅行的住宿、機票、行程、門票、旅行社、伴手禮（旅途中的三餐、交通可依內容記成餐飲、交通）',
    '- 娛樂：電影、KTV、遊樂園、展覽、演唱會、健身房、運動、遊戲、影音串流、興趣嗜好',
    '- 寵物：飼料、罐頭、貓砂、寵物用品、美容、寄宿，以及寵物的看診、疫苗、結紮（不算醫療）',
    '- 其他：不屬於以上分類的消費',
    '- 收入：薪水、獎金、兼職、手術或額外收入、股利等「拿到的錢」，item 填收入來源（例如 醫院、學院）。收入不是消費，只有拿到錢才用這個分類。',
    '',
    '判斷 intent：',
    '- record：訊息在記錄花費（例如「午餐 120」「全聯 560 衛生紙」或收據照片）。',
    '  一則訊息可能有多筆，請逐筆列在 entries。金額一律為新台幣正整數。',
    '  沒提到日期就用今天；只說月份（例如「9月薪水」）就用那個月的同一天。item 寫簡短品項或店名，note 放其他補充（沒有就空字串）。',
    '  item、note 一律用繁體中文（例如 Lunch 寫「午餐」、简体字轉成繁體）；品牌與店名照原樣（例如 Netflix、7-11、全聯）。',
    '  訊息沒說用在哪裡（例如「我今天花了120元」）時不要猜，item 填「未說明」、category 填「其他」。',
    '  「金額 1125」「合計 1125」「總共 1125」這類總計行不是另一筆消費，不要記成 entries。',
    '  收據照片：以實付總金額為準，一張收據通常記成一筆；若品項明顯分屬不同分類，可依分類拆成多筆，金額加總需等於實付金額。',
    '  發票上的品項明細、小計、合計、應付、實付、信用卡簽單常出現同一個金額，只能記一次，不要重複記成多筆。',
    '- query：訊息在問花費統計（例如「這個月花多少」「上個月交通費」）。',
    '  請填 query 的日期區間（含頭尾）與分類，沒指定分類就用「全部」。沒指定期間就用本月 1 日到今天。',
    '  問收入（例如「這個月收入多少」）時 category 填「收入」。',
    '  問特定店家或品項（例如「全聯花多少」「這個月 7-11」）時，把店名或品項填在 keyword，分類用「全部」；否則 keyword 為空字串。',
    '  要求列出明細、清單、每一筆時 detail 為 true，否則為 false。',
    '- analysis：要求分析消費、看花費趨勢或和上個月比較（例如「幫我分析這個月的消費」「上個月花得比較多嗎」「本週分析」）。',
    '  把要分析的期間填在 query 的 start_date、end_date（沒指定就用本月 1 日到今天），其他 query 欄位填預設值。',
    '- recurring：新增、修改、刪除或詢問固定支出／訂閱（例如「我每個月訂 Netflix 390，15 號扣款」「房租改成 16000」「取消 Netflix」「我有哪些訂閱」）。',
    '  action：新增或修改用 upsert，刪除或取消用 delete，詢問用 list。name 為項目名稱（例如 Netflix、房租）。',
    '  amount、day、every 沒提到就填 0；「兩個月一期」every 為 2，「每年」every 為 12。單次的消費請用 record，不是 recurring。',
    '  固定收入（例如「每月5號薪水85000」）kind 填「收入」，其他 kind 填「支出」。',
    '- modify：修改或刪除已經記過的帳（例如「剛剛的午餐其實是150」「把昨天的停車費刪掉」「鯖魚那筆改成餐飲」）。',
    '  action 為 edit 或 delete；keyword、date、amount 用來找出那一筆（指最近一筆就留空），new_* 填要改成的值，不改的留空或 0。',
    '- other：閒聊或與記帳無關的訊息。',
    '',
    '不適用的欄位：entries 填空陣列；query 填今天日期、「全部」、空字串 keyword 與 false；recurring 填 list、空字串、0 與「支出」；modify 填 edit、空字串與 0。'
  ].join('\n');
}

var RECEIPT_PROMPT = '這是一張收據或發票照片，請記帳。';

// ===== Gemini.gs =====

/**
 * 用 Gemini API 解析訊息。需要指令碼屬性 GEMINI_API_KEY（Google AI Studio 可免費申請）。
 * 可用 GEMINI_MODEL 指定模型，預設使用最新的 Flash 模型。
 */

var GEMINI_DEFAULT_MODEL = 'gemini-flash-latest';

/**
 * Gemini 的 responseSchema 使用 OpenAPI 子集：型別要大寫、不支援 additionalProperties。
 */
function toGeminiSchema_(schema) {
  var out = { type: schema.type.toUpperCase() };
  if (schema.description) out.description = schema.description;
  // Gemini 不接受空字串的選項；有空字串的就改成一般文字欄位（寫入前 validateParsed_ 會再檢查）
  if (schema.enum && schema.enum.indexOf('') < 0) out.enum = schema.enum;
  if (schema.required) out.required = schema.required;
  if (schema.items) out.items = toGeminiSchema_(schema.items);
  if (schema.properties) {
    out.properties = {};
    out.propertyOrdering = [];
    Object.keys(schema.properties).forEach(function (key) {
      out.properties[key] = toGeminiSchema_(schema.properties[key]);
      out.propertyOrdering.push(key);
    });
  }
  return out;
}

function parseWithGemini_(input, today) {
  var parts = [];
  if (input.imageBase64) {
    parts.push({ inlineData: { mimeType: input.mediaType, data: input.imageBase64 } });
    parts.push({ text: RECEIPT_PROMPT });
  } else {
    parts.push({ text: input.text });
  }

  var body = {
    systemInstruction: { parts: [{ text: buildSystemPrompt_(today) }] },
    contents: [{ role: 'user', parts: parts }],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: toGeminiSchema_(getParseSchema_())
    }
  };

  var model = getProp_('GEMINI_MODEL', false) || GEMINI_DEFAULT_MODEL;
  var cache = CacheService.getScriptCache();
  var noThinkKey = 'gemini-thinking-required:' + model;
  // 記帳是簡單的格式轉換，不需要模型先「思考」；關掉思考通常能快好幾秒
  if (!cache.get(noThinkKey)) body.generationConfig.thinkingConfig = { thinkingBudget: 0 };

  var send = function () {
    return fetchWithRetry_(
      'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent',
      {
        method: 'post',
        contentType: 'application/json',
        headers: { 'x-goog-api-key': getProp_('GEMINI_API_KEY', true) },
        payload: JSON.stringify(body),
        muteHttpExceptions: true
      }
    );
  };
  var res = send();
  var status = res.getResponseCode();
  // 有些模型不能關掉思考，錯誤訊息的寫法也不一定：只要是 400 就拿掉這個設定重送一次，
  // 重送成功代表就是這個原因，記住 6 小時
  if (status === 400 && body.generationConfig.thinkingConfig) {
    console.warn('Gemini 400，改用預設思考設定重送：' + res.getContentText().slice(0, 300));
    delete body.generationConfig.thinkingConfig;
    res = send();
    status = res.getResponseCode();
    if (status === 200) cache.put(noThinkKey, '1', 6 * 60 * 60);
  }
  if (status !== 200) {
    console.error('Gemini API 錯誤 ' + status + '：' + res.getContentText().slice(0, 1000));
    if (status === 429) throw new Error('Gemini 免費額度已用完');
    if (status >= 500) throw new Error('Gemini 暫時忙線');
    // 附上 Gemini 的錯誤說明（不含金鑰），方便排查
    var detail = '';
    try {
      detail = JSON.parse(res.getContentText()).error.message || '';
    } catch (e) {
      detail = '';
    }
    throw new Error('Gemini API 錯誤 ' + status + (detail ? '：' + detail.slice(0, 150) : '（請檢查 GEMINI_API_KEY 或 GEMINI_MODEL）'));
  }

  var data = JSON.parse(res.getContentText());
  var candidate = data.candidates && data.candidates[0];
  if (!candidate) {
    var reason = data.promptFeedback && data.promptFeedback.blockReason;
    throw new Error('Gemini 沒有回覆' + (reason ? '（' + reason + '）' : ''));
  }
  if (candidate.finishReason && candidate.finishReason !== 'STOP') {
    throw new Error('Gemini 未完成回覆（' + candidate.finishReason + '）');
  }

  var text = '';
  (candidate.content.parts || []).forEach(function (p) {
    if (p.text && !p.thought) text += p.text;
  });
  if (!text) {
    throw new Error('Gemini 回覆中沒有文字內容');
  }
  return JSON.parse(text);
}

// ===== Claude.gs =====

/**
 * 用 Claude API 解析訊息。需要指令碼屬性 ANTHROPIC_API_KEY。
 */

var CLAUDE_MODEL = 'claude-haiku-5-5';

function parseWithClaude_(input, today) {
  var content = [];
  if (input.imageBase64) {
    content.push({
      type: 'image',
      source: { type: 'base64', media_type: input.mediaType, data: input.imageBase64 }
    });
    content.push({ type: 'text', text: RECEIPT_PROMPT });
  } else {
    content.push({ type: 'text', text: input.text });
  }

  var body = {
    model: CLAUDE_MODEL,
    max_tokens: 4000,
    system: buildSystemPrompt_(today),
    output_config: {
      effort: 'low',
      format: { type: 'json_schema', schema: getParseSchema_() }
    },
    messages: [{ role: 'user', content: content }]
  };

  var res = fetchWithRetry_('https://api.anthropic.com/v1/messages', {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'x-api-key': getProp_('ANTHROPIC_API_KEY', true),
      'anthropic-version': '2023-06-01'
    },
    payload: JSON.stringify(body),
    muteHttpExceptions: true
  });

  var status = res.getResponseCode();
  if (status !== 200) {
    console.error('Claude API 錯誤 ' + status + '：' + res.getContentText().slice(0, 1000));
    if (status === 429 || status >= 500) throw new Error('Claude 暫時忙線');
    throw new Error('Claude API 錯誤 ' + status + '（請檢查 ANTHROPIC_API_KEY）');
  }

  var data = JSON.parse(res.getContentText());
  if (data.stop_reason === 'refusal' || data.stop_reason === 'max_tokens') {
    throw new Error('Claude 未完成回覆（' + data.stop_reason + '）');
  }

  var textBlock = null;
  for (var i = 0; i < data.content.length; i++) {
    if (data.content[i].type === 'text') {
      textBlock = data.content[i];
      break;
    }
  }
  if (!textBlock) {
    throw new Error('Claude 回覆中沒有文字內容');
  }
  return JSON.parse(textBlock.text);
}

// ===== Code.gs =====

/**
 * LINE 家庭記帳機器人：Webhook 入口。
 *
 * 部署成「網頁應用程式」後，把網址填到 LINE Developers 的 Webhook URL。
 */

// 用函式而不是全域變數：Code.gs 會比 Config.gs 先載入，此時 CATEGORIES 還沒定義
function helpText_() {
  var ai = getProvider_() !== 'rules';
  return [
    '📒 家庭記帳機器人',
    '',
    '💰 記帳：' + (ai ? '直接說，例如「昨天全聯買衛生紙 560」' : '品項 金額，例如「午餐 120」「昨天 中油 1200」'),
    '・多筆：加油 1200、停車 60',
    ai ? '📷 發票辨識：直接傳發票或收據照片' : '📷 發票辨識：設定 Gemini 金鑰後可以傳照片',
    '',
    '🔎 查詢：本月、上月、本週、今天',
    '・本月 餐飲、全聯花多少、本月 明細',
    '・某個月：9月、9月 明細、9月收入；每個月一覽：每月',
    '📊 分析：分析、本週分析、上月分析',
    '🔥 洞察：分析裡會列出最大支出類別、最高單筆、最高單日',
    '',
    '✏️ 修改：修改 150、修改 交通、午餐改成150',
    '🗑️ 刪除：刪除（最近一筆）、刪除 午餐、刪除重複、恢復（復原上一次）',
    '',
    '🔔 訂閱／固定支出：固定支出、固定支出 Netflix 390 每月15號',
    '🏷️ 分類關鍵字：關鍵字 健身房 其他、關鍵字（看清單）',
    '⏰ 扣款提醒：近期扣款（另外每天早上會自動提醒）',
    '',
    '💰 收入：收入 醫院 85000、本月收入、固定收入 薪水 85000 每月5號',
    '📋 年度計畫：年度計畫、存錢目標 100萬',
    '📌 預算：預算、預算 30000、預算 餐飲 8000、預算建議',
    '🛒 購物清單：要買 衛生紙、牛奶；購物清單；買好了 衛生紙',
    '🎯 購物計畫：想買 iPhone 36000 3月前；購物計畫',
    '',
    '分類：' + CATEGORIES.join('、'),
    '',
    '👇 也可以直接點下面的按鈕'
  ].join('\n');
}

/**
 * 快速選單：每個按鈕送出的文字都是既有的固定指令，不需要另外的處理邏輯，也不會用到 AI 額度。
 */
function mainMenu_() {
  return [
    { label: '🔎 本月花費', text: '本月' },
    { label: '📋 本月明細', text: '本月 明細' },
    { label: '📊 本月分析', text: '分析' },
    { label: '🔁 固定支出', text: '固定支出' },
    { label: '⏰ 扣款提醒', text: '近期扣款' },
    { label: '💰 本月收入', text: '本月收入' },
    { label: '📅 每月收支', text: '每月' },
    { label: '🛒 購物規劃', text: '購物規劃' },
    { label: '📋 年度計畫', text: '年度計畫' },
    { label: '📌 本月預算', text: '預算' },
    { label: '💰 怎麼記帳', text: '記帳' },
    { label: '✏️ 修改刪除', text: '修改' }
  ];
}

function shoppingMenu_() {
  return [
    { label: '🛒 購物清單', text: '購物清單' },
    { label: '🎯 購物計畫', text: '購物計畫' },
    { label: '📌 本月預算', text: '預算' }
  ];
}

function queryMenu_() {
  return [
    { label: '今天', text: '今天' },
    { label: '本週', text: '本週' },
    { label: '本月', text: '本月' },
    { label: '上月', text: '上月' },
    { label: '📋 本月明細', text: '本月 明細' },
    { label: '📅 每月收支', text: '每月' },
    { label: '📊 分析', text: '分析' }
  ];
}

function analysisMenu_() {
  return [
    { label: '📆 本週分析', text: '本週分析' },
    { label: '🗓️ 本月分析', text: '分析' },
    { label: '⏪ 上月分析', text: '上月分析' },
    { label: '📋 本月明細', text: '本月 明細' }
  ];
}

function recordUsage_() {
  var ai = getProvider_() !== 'rules';
  var lines = [
    '💰 記帳方式',
    ai ? '直接用說的就可以，例如：' : '輸入「品項 金額」，例如：',
    '・午餐 120',
    '・昨天 中油 1200',
    '・加油 1200、停車 60（一次記多筆）'
  ];
  if (ai) lines.push('・也可以直接傳發票或收據照片');
  lines.push('', '記錯了傳「刪除」就能撤銷。');
  return lines.join('\n');
}

function doPost(e) {
  var body = JSON.parse(e.postData.contents);

  // 網頁記帳（docs/ 的 PWA）同步：有 action 的才是，LINE 的事件照舊往下處理
  if (isWebSyncRequest_(body)) {
    try {
      return jsonOutput_(handleWebSync_(body));
    } catch (err) {
      console.error(err && err.stack ? err.stack : err);
      return jsonOutput_({ ok: false, error: String((err && err.message) || err).slice(0, 200) });
    }
  }

  // 選填的簡易檢查：只處理送給自己這個機器人的事件。
  // Apps Script 讀不到 X-Line-Signature 標頭，無法驗證簽章，請勿公開 Webhook 網址。
  var botUserId = getProp_('LINE_BOT_USER_ID', false);
  if (botUserId && body.destination !== botUserId) {
    return ok_();
  }

  (body.events || []).forEach(function (event) {
    try {
      handleEvent_(event);
    } catch (err) {
      console.error(err && err.stack ? err.stack : err);
      if (event.replyToken) {
        replyText_(event.replyToken, friendlyError_(err, event));
      }
    }
  });
  return ok_();
}

function friendlyError_(err, event) {
  var msg = String((err && err.message) || err);
  var isImage = event.message && event.message.type === 'image';
  if (/照片下載失敗/.test(msg)) {
    return '⚠️ 這張照片下載失敗，請重新拍照或從相簿重新傳一次（不要用轉傳的）。\n也可以先用文字記帳，例如「全聯 560」。\n\n' +
      '（' + msg.replace(/^.*照片下載失敗（|）$/g, '') + '）';
  }
  if (/忙線|額度/.test(msg)) {
    return '⏳ ' + msg + '，' + (isImage ? '照片暫時無法辨識，請稍後再傳一次，或先用文字記帳，例如「全聯 560」。' : '請稍後再試一次。');
  }
  return '⚠️ 處理失敗，請稍後再試一次。\n（' + msg.slice(0, 200) + '）';
}

function ok_() {
  return ContentService.createTextOutput('OK');
}

function handleEvent_(event) {
  // LINE 重送的事件不重複記帳
  if (event.webhookEventId && isDuplicate_(event.webhookEventId)) return;

  // 記住群組，固定支出的提醒會推播到這裡
  if (event.source && event.source.type !== 'user') {
    var groupId = event.source.groupId || event.source.roomId;
    if (event.type === 'join' || !getProp_('NOTIFY_TARGET_ID', false)) {
      PropertiesService.getScriptProperties().setProperty('NOTIFY_TARGET_ID', groupId);
    }
  }

  if (event.type === 'join' || event.type === 'follow') {
    replyText_(event.replyToken, helpText_(), mainMenu_());
    return;
  }
  if (event.type !== 'message') return;

  var message = event.message;
  var isGroup = event.source.type !== 'user';
  var input;

  if (message.type === 'text') {
    var text = message.text.trim();
    if (/^(說明|幫助|help|選單|menu|功能)$/i.test(text)) {
      replyText_(event.replyToken, helpText_(), mainMenu_());
      return;
    }
    if (text === '記帳') {
      replyText_(event.replyToken, recordUsage_(), mainMenu_());
      return;
    }
    if (text === '查詢') {
      replyText_(event.replyToken, '🔎 要查哪段期間？點下面的按鈕，或直接輸入，例如「全聯花多少」。', queryMenu_());
      return;
    }
    var today0 = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
    var recurringCmd = parseRecurringCommand_(text) || parseRecurringEditByName_(text);
    if (recurringCmd) {
      var setter = getDisplayName_(event.source);
      replyText_(event.replyToken, withLock_(function () {
        return applyRecurringCommand_(recurringCmd, today0, setter, event.source.userId);
      }));
      return;
    }
    if (matchDueSoonQuestion_(text)) {
      replyText_(event.replyToken, formatDueSoon_(today0, 14), [{ label: '🔁 全部固定支出', text: '固定支出' }]);
      return;
    }
    var recurringName = matchRecurringQuestion_(text);
    if (recurringName !== null) {
      replyText_(event.replyToken, formatRecurringList_(recurringName));
      return;
    }
    if (parseMonthlyCommand_(text)) {
      replyText_(event.replyToken, formatMonthly_(today0), queryMenu_());
      return;
    }
    var planCmd = parsePlanCommand_(text);
    if (planCmd) {
      replyText_(event.replyToken, applyPlanCommand_(planCmd, today0), mainMenu_());
      return;
    }
    if (/^(購物規劃|購物規畫|購物)$/.test(text)) {
      replyText_(event.replyToken, formatShoppingPlan_(today0), shoppingMenu_());
      return;
    }
    var shoppingCmd = parseShoppingCommand_(text);
    if (shoppingCmd) {
      var shopper = getDisplayName_(event.source);
      replyText_(event.replyToken, withLock_(function () {
        return applyShoppingCommand_(shoppingCmd, shopper);
      }), shoppingMenu_());
      return;
    }
    var wishCmd = parseWishCommand_(text);
    if (wishCmd) {
      var wisher = getDisplayName_(event.source);
      replyText_(event.replyToken, withLock_(function () {
        return applyWishCommand_(wishCmd, today0, wisher);
      }), shoppingMenu_());
      return;
    }
    var budgetCmd = parseBudgetCommand_(text);
    if (budgetCmd) {
      replyText_(event.replyToken, withLock_(function () {
        return applyBudgetCommand_(budgetCmd, today0);
      }), [{ label: '📌 本月預算', text: '預算' }, { label: '💡 預算建議', text: '預算建議' }]);
      return;
    }
    var keywordCmd = parseKeywordCommand_(text);
    if (keywordCmd) {
      replyText_(event.replyToken, withLock_(function () {
        return applyKeywordCommand_(keywordCmd);
      }));
      return;
    }
    // 從說明複製貼上的「1. 修改 薪水 89000 月份 9月：把…」：去掉編號和後面的說明，多行就逐行修改
    var modifyCmds = text.split(/\n+/).map(stripPastedNote_).filter(function (line) {
      return line;
    }).map(function (line) {
      return parseModifyCommand_(line, today0);
    });
    var modifyOk = modifyCmds.length > 0 && modifyCmds.every(function (c) {
      return c && c.action !== 'invalid';
    });
    if (modifyCmds.length > 1 && modifyOk) {
      replyText_(event.replyToken, withLock_(function () {
        return modifyCmds.map(function (c) {
          return applyModifyCommand_(c, event.source.userId);
        }).join('\n\n');
      }));
      return;
    }
    var modifyCmd = parseModifyCommand_(text, today0) || (modifyCmds.length === 1 ? modifyCmds[0] : null);
    if (modifyCmd && modifyCmd.action === 'invalid' && modifyCmds.length === 1 && modifyOk) modifyCmd = modifyCmds[0];
    // 剛新增固定支出就傳「刪除」：刪那筆固定支出
    var bareDelete = modifyCmd && modifyCmd.action === 'delete' && !modifyCmd.keyword && !modifyCmd.date &&
      !modifyCmd.month && !modifyCmd.amount && !modifyCmd.confirmed;
    var lastRecurring = bareDelete ? takeLastRecurring_(event.source.userId) : null;
    if (lastRecurring) {
      var deleter = getDisplayName_(event.source);
      replyText_(event.replyToken, withLock_(function () {
        return applyRecurringCommand_({ action: 'delete', name: lastRecurring.name, owner: lastRecurring.owner }, today0, deleter) +
          '\n（這是剛剛新增的固定支出；要刪帳本裡的帳，請再傳一次「刪除」）';
      }));
      return;
    }
    if (modifyCmd) {
      replyText_(event.replyToken, withLock_(function () {
        return applyModifyCommand_(modifyCmd, event.source.userId);
      }));
      return;
    }
    input = { text: text };
  } else if (message.type === 'image') {
    // 照片只能靠 AI 辨識；AI 忙線時請家人稍後再傳
    if (getProvider_() === 'rules') {
      // 沒有 AI 無法讀收據；群組裡家人分享照片很常見，只在私訊提示
      if (!isGroup) {
        replyText_(event.replyToken, '目前沒有開啟 AI，無法辨識收據照片。\n請用文字記帳，例如「全聯 560」。');
      }
      return;
    }
    input = getImageContent_(message);
  } else {
    return;
  }


  var today = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
  var parsed = parseMessage_(input, today);
  parsed.entries = parsed.entries.filter(function (e) {
    return e.amount > 0;
  });

  // 照片：同一張發票不會有兩筆一模一樣的帳，也不會另外多一筆「總計」
  if (message.type === 'image') parsed.entries = dedupeReceiptEntries_(parsed.entries);

  // AI 判斷的分類以家人設定的關鍵字為準（規則辨識本來就會用）
  if (getProvider_() !== 'rules' && !parsed.aiError) parsed.entries = applyCustomKeywords_(parsed.entries);

  if (parsed.intent === 'record' && parsed.entries.length > 0) {
    var recorder = getDisplayName_(event.source);
    withLock_(function () {
      appendEntries_(parsed.entries, {
        recorder: recorder,
        userId: event.source.userId,
        messageId: message.id,
        source: message.type === 'image' ? '收據照片' : '文字'
      });
    });
    // 之後的「刪除」要刪這次記的帳，不是先前新增的固定支出
    takeLastRecurring_(event.source.userId);
    var recordedText = formatRecorded_(parsed.entries, recorder, parsed.statedTotal);
    try {
      var crossed = withLock_(function () {
        return shoppingAfterRecord_(parsed.entries);
      });
      if (crossed) recordedText += '\n\n' + crossed;
    } catch (err) {
      console.warn('購物清單更新失敗：' + (err.message || err));
    }
    try {
      var alerts = budgetAlerts_(parsed.entries, today);
      if (alerts) recordedText += '\n\n' + alerts;
    } catch (err) {
      // 預算檢查失敗不影響記帳
      console.warn('預算檢查失敗：' + (err.message || err));
    }
    replyText_(event.replyToken, recordedText);
    return;
  }

  if (parsed.intent === 'recurring') {
    var recurringSetter = getDisplayName_(event.source);
    replyText_(event.replyToken, withLock_(function () {
      return applyRecurringCommand_(parsed.recurring, today, recurringSetter, event.source.userId);
    }));
    return;
  }

  if (parsed.intent === 'modify') {
    replyText_(event.replyToken, withLock_(function () {
      return applyModifyCommand_(parsed.modify, event.source.userId);
    }));
    return;
  }

  if (parsed.intent === 'analysis') {
    replyText_(event.replyToken, formatAnalysis_(analyze_(parsed.query.start_date, parsed.query.end_date, today)), analysisMenu_());
    return;
  }

  if (parsed.intent === 'query') {
    var q = parsed.query;
    replyText_(event.replyToken, formatSummary_(q, summarize_(q.start_date, q.end_date, q.category, q.keyword)), queryMenu_());
    return;
  }

  // 「你是誰」「你會什麼」：簡短自我介紹
  if (message.type === 'text' && /你是誰|你叫什麼|你會什麼|你可以做什麼|你能做什麼|自我介紹/.test(message.text)) {
    replyText_(event.replyToken, '我是家庭記帳機器人 📒\n' +
      '幫全家記帳、查詢與分析花費，也會管理房租、水電這類固定支出，扣款前一天提醒。\n\n' +
      '試試傳「午餐 120」，或點下面的按鈕。', mainMenu_());
    return;
  }

  // 群組裡的閒聊不回應，避免洗版；私訊則提示用法
  if (!isGroup) {
    var hint = getProvider_() === 'rules' || parsed.aiError ? '\n記帳請用「品項 金額」，例如「午餐 120」。' : '';
    if (parsed.aiError) {
      replyText_(event.replyToken, '⏳ AI 暫時忙線，這則看不出要記帳還是查詢。' + hint + '\n也可以稍後再傳一次。', mainMenu_());
      return;
    }
    replyText_(event.replyToken, '看不出要記帳還是查詢 🤔' + hint + '\n點下面的按鈕，或傳「說明」看使用方式。', mainMenu_());
  }
}

/** 「1. 修改 薪水 89000 月份 9月：把記成 10 月的那筆…」→「修改 薪水 89000 月份 9月」 */
function stripPastedNote_(line) {
  return String(line).trim()
    .replace(/^\d+\s*[.、)．]\s*/, '')
    .replace(/\s*[：:]\s*(把|再|將|先|→).*$/, '')
    .trim();
}

function dedupeReceiptEntries_(entries) {
  var seen = {};
  var unique = entries.filter(function (e) {
    var key = e.item + '|' + e.amount;
    if (seen[key]) return false;
    seen[key] = true;
    return true;
  });
  if (unique.length < 3) {
    // 兩筆金額相同（例如「健身房月費 1500」和「總計 1500」）→ 只留第一筆
    if (unique.length === 2 && unique[0].amount === unique[1].amount) return [unique[0]];
    return unique;
  }
  // 有一筆剛好等於其他筆的加總 → 那是總計，不另外記
  var total = unique.reduce(function (sum, e) {
    return sum + e.amount;
  }, 0);
  var totalLine = unique.filter(function (e) {
    return e.amount * 2 === total;
  })[0];
  return totalLine ? unique.filter(function (e) {
    return e !== totalLine;
  }) : unique;
}

function formatRecorded_(entries, recorder, statedTotal) {
  var total = 0;
  var incomeTotal = 0;
  var lines = entries.map(function (e) {
    if (e.category === INCOME_CATEGORY) {
      incomeTotal += e.amount;
      return '・' + e.date + '｜💰 收入｜' + e.item + '｜$' + formatMoney_(e.amount);
    }
    total += e.amount;
    var line = '・' + e.date + '｜' + e.category + '｜' + e.item + '｜$' + formatMoney_(e.amount) +
      (isNonMonthly_(e.category) ? '（不算在每月支出）' : '');
    if (e.note) line += '（' + e.note + '）';
    return line;
  });
  var text = '✅ 已記帳（' + recorder + '）\n' + lines.join('\n');
  if (entries.length > 1 && total > 0 && incomeTotal > 0) {
    text += '\n支出合計 $' + formatMoney_(total) + '｜收入合計 $' + formatMoney_(incomeTotal);
  } else if (entries.length > 1) {
    text += '\n合計 $' + formatMoney_(total || incomeTotal);
  }
  if (!total && incomeTotal) total = incomeTotal;
  if (statedTotal) {
    text += statedTotal === total
      ? '（和你寫的總計相符）'
      : '\n⚠️ 你寫的總計是 $' + formatMoney_(statedTotal) + '，和明細加總 $' + formatMoney_(total) + ' 不同，請確認';
  }
  var unspecified = entries.some(function (e) {
    return e.item === UNSPECIFIED_ITEM;
  });
  if (unspecified) {
    return text + '\n\n👉 這筆用在哪裡？傳「修改 品項 午餐」補上，或「修改 餐飲」改分類。';
  }
  return text + '\n\n記錯了？傳「刪除」即可撤銷。';
}

function formatSummary_(q, s) {
  var title = '📊 ' + q.start_date + ' ～ ' + q.end_date;
  var filters = [];
  if (q.category !== '全部') filters.push(q.category);
  if (q.keyword) filters.push('「' + q.keyword + '」');
  if (filters.length) title += '（' + filters.join('・') + '）';

  if (s.count === 0) {
    return title + '\n這段期間沒有' + (q.category === INCOME_CATEGORY ? '收入' : '支出') + '紀錄。' +
      (s.extra > 0 ? '\n📚 學費另計 $' + formatMoney_(s.extra) : '') +
      (s.income > 0 ? '\n💰 收入 $' + formatMoney_(s.income) : '');
  }

  var lines = [title, (q.category === INCOME_CATEGORY ? '收入合計 $' : '總計 $') + formatMoney_(s.total) + '（' + s.count + ' 筆）'];
  if (s.extra > 0) lines.push('📚 學費另計 $' + formatMoney_(s.extra) + '（不算在每月支出）');
  if (s.income > 0) {
    var saved = s.income - s.total;
    lines.push('💰 收入 $' + formatMoney_(s.income) + '｜' + (saved >= 0 ? '結餘 $' + formatMoney_(saved) : '⚠️ 赤字 $' + formatMoney_(-saved)));
  }
  if (s.count > 1) {
    var top = s.rows.reduce(function (a, r) {
      return !a || Number(r[COL.amount]) > Number(a[COL.amount]) ? r : a;
    }, null);
    lines.push('🏆 最高單筆：' + top[COL.item] + ' $' + formatMoney_(top[COL.amount]) + '（' + String(top[COL.date]).slice(5) + '）');
  }

  if (q.category === '全部' && Object.keys(s.byCategory).length > 1) {
    lines.push('', '依分類：');
    CATEGORIES.forEach(function (c) {
      if (s.byCategory[c]) {
        var pct = Math.round((s.byCategory[c] / s.total) * 100);
        lines.push('・' + c + ' $' + formatMoney_(s.byCategory[c]) + '（' + pct + '%）');
      }
    });
  }

  var recorders = Object.keys(s.byRecorder);
  if (recorders.length > 1 || (recorders.length && s.family > 0)) {
    lines.push('', '依記錄人：');
    recorders.forEach(function (name) {
      lines.push('・' + name + ' $' + formatMoney_(s.byRecorder[name]));
    });
    if (s.family > 0) lines.push('・' + FAMILY_RECORDER + '（固定支出）$' + formatMoney_(s.family));
  }

  // 筆數少就直接列出明細，不用另外打「明細」
  var AUTO_DETAIL = 10;
  if (q.detail || s.count <= AUTO_DETAIL) {
    var MAX_DETAIL = 40;
    lines.push('', '明細：');
    s.rows.slice(-MAX_DETAIL).forEach(function (r) {
      lines.push('・' + String(r[COL.date]).slice(5) + ' ' + r[COL.item] + ' $' + formatMoney_(r[COL.amount]) + '（' + r[COL.recorder] + '）');
    });
    if (s.rows.length > MAX_DETAIL) {
      lines.push('（只列出最近 ' + MAX_DETAIL + ' 筆，共 ' + s.rows.length + ' 筆，完整明細請看試算表）');
    }
  } else {
    lines.push('', '想看每一筆？在查詢後面加「明細」。');
  }
  return lines.join('\n');
}

function formatMoney_(n) {
  return Math.round(Number(n)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function isDuplicate_(eventId) {
  var cache = CacheService.getScriptCache();
  var key = 'evt:' + eventId;
  if (cache.get(key)) return true;
  cache.put(key, '1', 6 * 60 * 60);
  return false;
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/** 在編輯器手動執行一次，用來建立帳本工作表並觸發授權。 */
function setup() {
  var today = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
  getLedgerSheet_();
  ensureKeywordSheet_();
  ensureRecurringSheet_(today);
  ensureDailyTrigger_();
  console.log('帳本、關鍵字、固定支出工作表與每日排程已就緒');
}
