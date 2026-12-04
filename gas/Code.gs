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
