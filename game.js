// game.js —— 《城角夜市苑》微信小游戏入口（IAA 广告变现版，无虚拟支付）
// 架构：config.js 配置 + core.js 数据层 + ui.js 渲染层 + openDataContext 好友榜
// 合规：纯模拟经营，无真实货币、无充值、无概率付费

var core = require('./js/core.js');
var UI = require('./js/ui.js');
var CONFIG = core.CONFIG;

// ---------- 画布初始化 ----------
var canvas = (typeof wx !== 'undefined' && wx.createCanvas) ? wx.createCanvas() : null;
var ctx, W, H, dpr;
if (canvas) {
  ctx = canvas.getContext('2d');
  var info = wx.getSystemInfoSync();
  W = info.windowWidth; H = info.windowHeight; dpr = info.pixelRatio || 1;
  canvas.width = W * dpr; canvas.height = H * dpr;
  ctx.scale(dpr, dpr);
} else {
  // 浏览器预览兜底
  canvas = document.createElement('canvas');
  W = 390; H = 844; dpr = 1; canvas.width = W; canvas.height = H;
  document.body.appendChild(canvas); ctx = canvas.getContext('2d');
}
var ui = new UI(ctx, W, H, dpr);

// ---------- 广告接入（在 js/config.js 中配置，开通流量主后只需填 rewardAdUnitId） ----------
var AD_CONFIG = CONFIG.AD;
// 填入合法的 adunit-xxx 即自动启用 IAA；enabled=true 也可显式开启（二者其一即可）
var AD = {
  enabled: AD_CONFIG.enabled === true || (AD_CONFIG.rewardAdUnitId && /^adunit-[a-zA-Z0-9]+$/.test(AD_CONFIG.rewardAdUnitId)),
  adUnitId: AD_CONFIG.rewardAdUnitId,
  rewardedVideoAd: null,
  ready: false,
  init: function () {
    if (!core.Store.isWx || !wx.createRewardedVideoAd) return;
    if (!this.enabled || !/^adunit-[a-zA-Z0-9]+$/.test(this.adUnitId)) return;
    try {
      var self = this;
      this.rewardedVideoAd = wx.createRewardedVideoAd({ adUnitId: this.adUnitId });
      this.rewardedVideoAd.onLoad(function () { self.ready = true; });
      this.rewardedVideoAd.onError(function () { self.ready = false; });
      this.rewardedVideoAd.onClose(function (res) {
        if (!self._pending) return;
        var fn = self._pending; self._pending = null;
        fn(!!(res && res.isEnded));
      });
      this.rewardedVideoAd.load().catch(function () { self.ready = false; });
    } catch (e) { this.rewardedVideoAd = null; this.ready = false; }
  },
  // 未开通广告时免费给奖励；开通后必须看完激励视频才给奖励
  reward: function (reason, onDone) {
    if (!this.enabled || !core.Store.isWx || !this.rewardedVideoAd) { onDone(true); return; }
    var self = this;
    this._pending = onDone;
    var show = function () { return self.rewardedVideoAd.show(); };
    show().catch(function () {
      return self.rewardedVideoAd.load().then(function () { return show(); });
    }).catch(function () {
      if (self._pending) { var fn = self._pending; self._pending = null; fn(false); }
    });
  }
};
AD.init();

// ---------- BLAST 自愿激励视频桥：广告位全部空 ID / 默认关闭，只放大不解锁 ----------
var BLAST_AD = core.BLAST_AD_SLOTS;
var _blastRewardAds = {};
function requestBlastRewardAd(slot, reason, onDone) {
  var finish = function (res) { if (onDone) onDone(res || { ok: true, skipped: true, slot: slot, reason: reason }); };
  var cfg = BLAST_AD.placements[slot], unitId = cfg && cfg.unitId;
  if (!BLAST_AD.enabled || !unitId || !/^adunit-[a-zA-Z0-9]+$/.test(unitId) || !core.Store.isWx || !wx.createRewardedVideoAd) {
    note('演示版未开启广告，直接发放（不解锁内容）', 1900);
    finish({ ok: true, skipped: true, slot: slot, reason: reason });
    return;
  }
  try {
    var ad = _blastRewardAds[slot];
    if (!ad) {
      ad = wx.createRewardedVideoAd({ adUnitId: unitId });
      _blastRewardAds[slot] = ad;
      ad.onClose(function (res) {
        ad._blastPending = null;
        finish({ ok: !!(res && res.isEnded), slot: slot, reason: reason });
      });
      ad.onError(function () {
        ad._blastPending = null;
        finish({ ok: false, slot: slot, reason: reason });
      });
    }
    ad._blastPending = onDone;
    ad.show().catch(function () { return ad.load().then(function () { return ad.show(); }); })
      .catch(function () {
        ad._blastPending = null;
        finish({ ok: false, slot: slot, reason: reason });
      });
  } catch (e) { finish({ ok: false, slot: slot, reason: reason }); }
}

// ---------- 游戏状态 ----------
var save = core.loadSave();
try { core.reportRankScore(save, false); } catch (e) {}
// P1 首屏极简：新用户不再三选一，静默授予"烟火守摊人"直接进首页；身份三选一后置到第 3 晚转职
if (!save.shared.openingDone) {
  save.shared.identity = save.shared.identity || 'smoke';
  save.shared.openingDone = true;
  core.addClue(save, 1);
  core.saveSave(save);
}
var scene = 'home'; // 首屏直达经营，不再被四屏文字拦住（opening 场景保留为第 3 晚转职入口）
var homeMore = false;
var nearMiss = null;
var prevScene = 'home';       // 子页面返回目标
var customers = [];
var stats = null;
var cook = null;
var lastTs = Date.now();
var toast = { text: '', until: 0 };
var streetTimer = 0;
var errandTimer = 0;
var cloudCode = '';           // 云存档码输入框缓存（浏览器 prompt 兜底）
var openDataContext = null;   // 微信开放数据域
var sharedCanvas = null;
var rankPostedAt = 0;
var rewardModal = null;       // 奖励弹层（层级突破/惊喜/徽章/战绩卡）
var blastModal = null;        // BLAST 轻决策/余温/券用完弹层（独立于奖励弹层）
var blastPausedAt = 0;        // 微决策暂停时钟起点
var nextHookText = '';        // ③ 次日悬念钩：按日期渲染的老巷后续短句（纯展示）
var wokFxUntil = 0;           // P1：锅气冲天全屏火焰演出截止时间戳
var firstPerfectFx = 0;       // P1：首单完美"摊灯全亮"演出截止时间戳
var wokPeakUntil = 0;         // P3：锅气峰值晒锅按钮保留时间
var wokPeakSnapshot = null;   // P3：峰值瞬间的可晒快照
var posterCard = null;        // P2：9:16 战绩海报快照（截图即可分享，无分享奖励）
var recRef = { matched: false, inviter: false };
// 好友推荐来源：微信启动 query 或浏览器 ?inviter=，只做回流记录，不强制分享
try {
  var launchQ = {};
  if (core.Store.isWx && wx.getLaunchOptionsSync) launchQ = (wx.getLaunchOptionsSync().query || {});
  else if (typeof location !== 'undefined' && location.search) {
    location.search.replace(/^\?/, '').split('&').forEach(function (kv) {
      var p = kv.split('='); if (p[0]) launchQ[decodeURIComponent(p[0])] = decodeURIComponent(p[1] || '');
    });
  }
  recRef = core.recordReferral(save, launchQ);
} catch (e) {}
try {
  if (core.Store.isWx && wx.getOpenDataContext) {
    openDataContext = wx.getOpenDataContext();
    sharedCanvas = openDataContext && openDataContext.canvas;
  }
} catch (e) { openDataContext = null; sharedCanvas = null; }

function note(t, ms) { toast.text = t; toast.until = Date.now() + (ms || 1800); }

// ---------- v9 开场身份选择：不注册、不授权，三种活法立刻开摊 ----------
var OPENING_ROLES = [
  { id: 'smoke', em: '🍢', name: '烟火守摊人', sub: '客流起手更旺', coin: 0, rep: 0, clues: 1,
    desc: '你把摊位擦得发亮。今夜客流 +1，开局线索 +1。' },
  { id: 'clue', em: '🔮', name: '秘闻探路人', sub: '线索起手更多', coin: 0, rep: 0, clues: 2,
    desc: '你把关着的旧木匣撬开了一条缝。开局线索 +2，第一页秘闻立刻可解。' },
  { id: 'craft', em: '🔥', name: '火候掌勺人', sub: '本钱更宽裕', coin: 40, rep: 0, clues: 1,
    desc: '你带了自己攒下的本钱。启动金 +40，开局线索 +1。' }
];
function chooseIdentity(id) {
  var d = null;
  for (var i = 0; i < OPENING_ROLES.length; i++) if (OPENING_ROLES[i].id === id) d = OPENING_ROLES[i];
  if (!d) d = OPENING_ROLES[0];
  save.shared.identity = d.id;
  save.shared.openingDone = true;
  if (d.coin) save.shared.coins += d.coin;
  if (d.rep) save.shared.rep = Math.min(5, save.shared.rep + d.rep);
  core.addClue(save, d.clues || 1);
  core.saveSave(save);
  scene = 'home'; homeMore = false;
  setTimeout(function () { note('身份已定：' + d.name + ' · 开局线索 +' + (d.clues || 1) + '，老巷三扇门已开启', 2800); }, 260);
}

// ---------- 分享复访：只给小额补给，不强制分享，不影响主流程 ----------
function todayKey() { return core.todayKey(); }
function shareGame() {
  var title = CONFIG.GAME_NAME + '：我的夜市开到第' + save.scene.day + '天，来搭个伙？';
  var refCode = core.myRefCode(save);
  try {
    if (core.Store.isWx && wx.shareAppMessage) {
      wx.shareAppMessage({ title: title, query: 'inviter=' + refCode,
        success: function () { core.blastTrack(save, 'share'); }, fail: function () {} });
      note('好友点进来会记上你的推荐码，双方回访都有结伴补给');
    } else if (typeof navigator !== 'undefined' && navigator.share) {
      navigator.share({ title: title, text: '手机浏览器就能玩的摆摊模拟小游戏' })
        .then(function () { core.blastTrack(save, 'share'); }).catch(function () {});
      note('预览模式：分享入口已触发');
    } else {
      note('预览模式：请在微信中打开分享');
    }
  } catch (e) { note('分享入口暂不可用'); }
}
function claimReturnBonus() {
  var key = todayKey();
  if (save.shared.lastVisitDay === key) return;
  core.blastTrack(save, 'return');
  var yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
  var yKey = yesterday.getFullYear() + '-' + (yesterday.getMonth() + 1) + '-' + yesterday.getDate();
  save.shared.streak = save.shared.lastVisitDay === yKey ? (save.shared.streak || 1) + 1 : 1;
  // v10 补漏：回访奖励按缺席天数缩放（封顶5天），离开越久补给越厚
  var gapDays = 1;
  if (save.shared.lastVisitDay) {
    var prev = new Date(save.shared.lastVisitDay.replace(/-/g, '/'));
    if (!isNaN(prev.getTime())) gapDays = Math.max(1, Math.min(5, Math.floor((Date.now() - prev.getTime()) / 86400000)));
  }
  var bonus = (save.shared.streak >= 3 ? 20 : 10) + gapDays * 12;
  save.shared.coins += bonus;
  // 好友推荐回流补给：被推荐人回访达标后可领，与是否分享无关（合规）
  var refCoin = 0;
  try { var rr = core.claimRefReward(save); if (rr.ok) refCoin = rr.coin; } catch (e) {}
  // 老存档进来先把已达层级称号一次性补齐
  try { core.checkTiers(save); } catch (e) {}
  save.shared.lastVisitDay = key;
  core.saveSave(save);
  setTimeout(function () {
    if (save.shared.openingDone) note('✅ 已恢复本机进度 · 离线也能继续摆摊', 2000);
    note('回访第 ' + save.shared.streak + ' 天 · 补给 +' + bonus + (refCoin ? ' + 结伴' + refCoin : '') + ' 元', 2600);
    if (gapDays >= 2) {
      rewardModal = {
        em: '🏮', title: '街坊都念叨你', reveal: Date.now(),
        lines: [
          '你离开了 ' + gapDays + ' 天，摊子一直给你留着。',
          '老街坊攒了一段新故事，等你今晚来听。',
          '回访补给 +' + bonus + ' 元' + (refCoin ? ' · 结伴 +' + refCoin + ' 元' : ''),
          '连续回访第 ' + save.shared.streak + ' 天 · ' + (save.shared.streak >= 7 ? '已是城角老主顾 ✦' : '明晚还有新商机')
        ],
        actions: [{ t: '收下补给，开摊', f: function () { rewardModal = null; } }]
      };
    }
  }, 500);
}
claimReturnBonus();
blastBoot();

// ---------- 音效：v10 补漏，Web Audio 程序化合成 + 震动兜底（零外部资源） ----------
var sfxOn = true;
var _ac = null;
function audioCtx() {
  if (_ac) return _ac;
  try {
    if (typeof wx !== 'undefined' && wx.createWebAudioContext) _ac = wx.createWebAudioContext();
    else if (typeof AudioContext !== 'undefined') _ac = new AudioContext();
    else if (typeof webkitAudioContext !== 'undefined') _ac = new webkitAudioContext();
  } catch (e) {}
  return _ac;
}
function tone(freq, dur, type, vol, delay) {
  if (!sfxOn) return;
  var c = audioCtx(); if (!c) return;
  try {
    var t = c.currentTime + (delay || 0), o = c.createOscillator(), g = c.createGain();
    o.type = type || 'sine'; o.frequency.setValueAtTime(freq, t);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol || 0.06, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(c.destination); o.start(t); o.stop(t + dur + 0.02);
  } catch (e) {}
}
function beep(key) {
  if (!sfxOn) return;
  try {
    if (typeof wx !== 'undefined' && wx.vibrateShort) wx.vibrateShort({ type: 'light' });
  } catch (e) {}
  if (key === 'coin') { tone(880, .09, 'square', .05); tone(1320, .12, 'sine', .045, .07); }
  else if (key === 'perfect') { [523, 659, 784, 1047].forEach(function (f, i) { tone(f, .18, 'sine', .06, i * .07); }); }
  else if (key === 'levelup') { [523, 659, 784, 1047, 1319].forEach(function (f, i) { tone(f, .16, 'triangle', .055, i * .08); }); }
  else if (key === 'fail') { tone(180, .25, 'sawtooth', .045); }
  else if (typeof key === 'number') { tone(key, .05, 'sine', .05); }
  else { tone(620, .06, 'sine', .045); }
}

// ---------- 人间纪实版 v7：四模式 ----------
var GAME_MODES = [
  { id: 'novice',  em: '🌱', name: '初入市井', sub: '启摊试炼', sec: 75, note: '时间更宽裕，先学会摆摊' },
  { id: 'formal',  em: '🔥', name: '正经营生', sub: '深耕实干', sec: 60, note: '标准节奏，拼复盘与品质' },
  { id: 'extreme', em: '⚡', name: '破局争锋', sub: '逆风拓局', sec: 45, note: '时间更紧，波动更真实' },
  { id: 'archive', em: '📖', name: '行商年鉴', sub: '创业图鉴', sec: 0,  note: '查看隐性成长、经营格局与熟客故事' }
];
function currentMode() {
  var m = save.shared.mode || 'formal';
  return GAME_MODES.filter(function (x) { return x.id === m; })[0] || GAME_MODES[1];
}
function modeSeconds() { return currentMode().sec || 60; }
function chooseMode(m) {
  if (m === 'archive') { openSub('archive'); return; }
  save.shared.mode = m; core.saveSave(save);
  note('已切换：' + currentMode().name + '·' + currentMode().sub);
}

// ---------- 场景切换 ----------
function goPrep() { core.blastTrack(save, 'home_start'); scene = 'prep'; }
function goHome() { scene = 'home'; }
function startBusiness() {
  var stall = core.STALLS[save.scene.stall];
  var have = core.stockQty(save, save.scene.shelf);
  if (have <= 0) { note('库存空了，先备货'); return; }
  if (save.shared.coins < stall.rent) { note('钱不够付租金'); return; }
  var bs = core.ensureBlast(save);
  if (!core.blastConsumeTicket(save)) {
    core.blastTrack(save, 'ticket_blocked');
    blastNoTicketModal();
    return;
  }
  customers = [];
  stats = {
    gross: 0, foodCost: 0, sold: 0, perfect: 0, lost: 0, tips: 0, errand: 0,
    paidOut: 0, timeLeft: modeSeconds(), good: 0, bad: 0, combo: 0, comboMax: 0,
    feverUntil: 0, micro: false, blastEventAt: {},
    trafficBonus: 0, errandRep: 0, streetText: '街况平稳 · 客流正常', errandTask: null
  };
  if (!bs.tutorialDone && bs.tutorialArmed) {
    stats.micro = true;
    stats.timeLeft = Math.min(stats.timeLeft, 30);
    bs.tutorialArmed = 0;
    core.saveSave(save);
    note('🎓 新手试摊：约 ' + stats.timeLeft + ' 秒 · 每位顾客一次小选择', 2600);
  }
  core.blastTrack(save, 'round_start');
  streetTimer = 0; errandTimer = 0;
  scene = 'play';
  spawnCustomer();
}
function spawnCustomer() {
  if (customers.length >= 4) return;
  // 第二批：首日给足观察时间，后续也略放宽，避免三段操作被耐心条压垮
  var patienceMs = (save.scene.day || 1) <= 1 ? 24000 : 18000;
  customers.push(core.makeCustomer(patienceMs, Date.now(), save));
}
var COOK_STAGES = ['起锅', '翻锅', '出锅'];
function isFirstShift() { return (save.scene.day || 1) <= 1; }
function cookTolerancePts() { return Math.min(10, core.cookTolerance(save) * 100 + (isFirstShift() ? 8 : 2)); }
function resumeCustomerPatience() {
  if (!cook || !cook.pauseStart) return;
  var paused = Date.now() - cook.pauseStart;
  if (paused > 0) (customers || []).forEach(function (x) { if (x !== cook.customer) x.deadline += paused; });
  cook.pauseStart = 0;
}
function openCook(c) {
  if (c.served) return;
  c.served = true;
  // 第二批：三段炒锅期间顾客耐心暂停，返回营业页后继续计时
  var firstShift = isFirstShift();
  cook = { pos: 0, dir: 1, customer: c, speed: firstShift ? 1.8 : 2.1, stage: 0, hits: [], firstShift: firstShift, pauseStart: Date.now() };
  scene = 'cook';
}
function doCook() {
  if (!cook) return;
  var c = cook.customer;
  var stageBefore = core.stallStage(save, stats && stats.gross || 0).level;
  var protectedFirst = save.scene.day === 1 && stats.sold === 0 && !(save.shared.bestCombo || 0);
  // 第二批：首日宽金区，后续也略放宽；首单保护仍必吃一次"锅气冲天"
  var r = protectedFirst ? core.judgeCook(50, 5, 10) : core.judgeCook(cook.pos, save.shared.rep, cookTolerancePts());
  cook.hits.push(r);
  cook.stage++;
  // 前两段只给反馈、重置指针，不结算不扣库存——操作即时可解，短视频看得到"三次点击"
  if (cook.stage < 3) {
    cook.pos = 0; cook.dir = 1;
    beep(r.perfect ? 'perfect' : 'coin');
    note('第' + cook.stage + '/3段 ' + COOK_STAGES[cook.stage - 1] + ' · ' + (r.perfect ? '金区！' : (r.quality === 'fail' ? '偏了，下段找回来' : '稳住')), 1000);
    return;
  }
  // 第 3 段：综合三段结果
  var golds = cook.hits.filter(function (h) { return h.perfect; }).length;
  var fails = cook.hits.filter(function (h) { return h.quality === 'fail'; }).length;
  var wokQi = golds >= 3;                       // 锅气冲天：三连金 ×3
  var finalPerfect = wokQi || (golds >= 2 && fails === 0);
  var mult = wokQi ? 3 : (finalPerfect ? 1.35 : (fails >= 2 ? 0.7 : 1));
  var g = core.GOODS[save.scene.shelf];
  var batch = core.consumeStock(save, save.scene.shelf);
  if (!batch) { note('没货了'); resumeCustomerPatience(); scene = 'play'; cook = null; return; }
  var income = 0, qualityText = '', upgradeText = '';
  if (fails >= 2) {
    stats.bad++; stats.combo = 0;
    qualityText = '三段砸了两段：火候没跟住，这份砸了';
  } else {
    var r = { quality: 'good', perfect: finalPerfect, mult: mult };
    stats.good++; stats.combo++; stats.comboMax = Math.max(stats.comboMax, stats.combo);
    var fever = Date.now() < (stats.feverUntil || 0);
    // P1 烟火时刻下放：连击 2 即触发、10 秒，第一晚必体验一次 ×2（锅气冲天已 ×3 时不再叠加）
    if (!wokQi && r.perfect && stats.combo >= 2 && !fever) { stats.feverUntil = Date.now() + 10000; fever = true; note('🔥 烟火时刻：10 秒收益 ×2', 1600); }
    income = Math.round(g.price * r.mult * (fever ? 2 : 1));
    if (c.want === save.scene.shelf) income += 2;
    if (stats.combo >= 3) income += 5;
    stats.gross += income; stats.foodCost += batch.cost; stats.sold++;
    var stageNow = core.stallStage(save, stats.gross);
    if (stageNow.level > stageBefore) {
      var bsStage = core.ensureBlast(save);
      if (!bsStage.firstUpgrade) {
        bsStage.firstUpgrade = 1;
        core.saveSave(save);
        core.blastTrack(save, 'first_upgrade');
        beep('levelup');
        upgradeText = ' · 🔨 首摊升级：' + stageNow.name + ' ' + stageNow.level + '/10';
      }
    }
    if (r.perfect) stats.perfect++;
    save.shared.coins += income; stats.paidOut = (stats.paidOut || 0) + income;
    if (wokQi) {
      wokFxUntil = Date.now() + 1800;
      wokPeakUntil = Date.now() + 4200;
      wokPeakSnapshot = { day: save.scene.day, profit: stats.gross, perfect: stats.perfect, peak: true };
      core.blastTrack(save, 'wok_qi');
      qualityText = '🔥 锅气冲天！三连金 ×3 +' + income + ' —— 这家伙是练过的';
    } else {
      qualityText = (protectedFirst ? '开张大吉·完美出锅 +' : (r.perfect ? '完美出锅 +' : '出锅 +')) + income;
      if (protectedFirst) firstPerfectFx = Date.now() + 1000; // 首单完美：摊灯全亮演出
    }
    if (upgradeText) qualityText += upgradeText;
    if (c.want === save.scene.shelf) qualityText += ' · 正合口味';
    if (stats.combo >= 3) qualityText += ' · 连击×' + stats.combo;
    if (c.rare && c.bonus > 0) {
      stats.tips += c.bonus; save.shared.coins += c.bonus; stats.paidOut = (stats.paidOut || 0) + c.bonus;
      qualityText += ' · 稀有客人 +' + c.bonus; c.bonus = 0;
    }
    if (c.regular) {
      var bond = core.addBond(save, c.regular.id);
      if (bond) qualityText += ' · ' + bond.name + '成为朋友';
      else qualityText += ' · ' + c.regular.name + '常来了';
    }
    beep(r.perfect ? 'perfect' : 'coin');
  }
  resumeCustomerPatience();
  customers = customers.filter(function (x) { return x !== c; });
  note(qualityText, 2200);
  cook = null; scene = 'play';
  blastMicroEvent();
  spawnCustomer();
}
function endBusiness() {
  var stall = core.STALLS[save.scene.stall];
  var completedDay = save.scene.day;
  var lost = core.expireStock(save);
  var goal = 60 + Math.max(0, save.scene.day - 1) * 15;
  var res = core.settleDay(save, stall, stats);
  res.expired = lost;
  // P1 失败归因：把亏损具体化到"火候"，给玩家可执行的补回建议，而非只报数字
  if ((stats.bad || 0) > 0) {
    res.chefVerdict = '今晚砸在火候上 ' + stats.bad + ' 份，不是运气——明晚三段稳住绿区就能补回约 ' + (stats.bad * 14) + ' 元';
  } else if ((stats.lost || 0) >= 2) {
    res.chefVerdict = '今晚走人 ' + stats.lost + ' 位，备货别贪多：少进一份、快出一份，客流就跟上了';
  } else if (res.profit >= 0) {
    res.chefVerdict = '火候稳、客没走，这套节奏明晚继续就行';
  }
  core.blastTrack(save, 'night_done');
  // v9 差一点：目标没达成时给出明确缺口，制造“再来一晚”的未完成感
  nearMiss = res.profit < goal ? { gap: goal - res.profit, goal: goal } : null;
  res.nearMiss = nearMiss;
  // v10.5 新手正向体验：首局补足到至少 +5（必盈），第2局兜底到 -5，第3局起不再补
  var reliefFloor = save.scene.day === 1 ? 5 : (save.scene.day === 2 ? -5 : null);
  if (reliefFloor !== null && res.profit < reliefFloor) {
    var relief = Math.min(60, reliefFloor - res.profit + 8);
    res.firstNightRelief = relief;
    res.reliefDay = save.scene.day;
    save.shared.coins += relief;
    core.saveSave(save);
  }
  var bs = core.ensureBlast(save);
  var isMicro = !!(stats && stats.micro);
  if (isMicro && !bs.tutorialDone) {
    bs.tutorialDone = 1;
    save.shared.coins += 50;
    res.blastBonus = 50;
  }
  core.blastPushRank(save, completedDay, res.profit);
  core.blastOfflineTouch(save);
  core.blastTrack(save, isMicro ? 'tutorial_end' : 'round_end');
  resultData = res;
  try { core.reportRankScore(save, true); } catch (e) {}
  scene = 'result';
  // 高光时刻：层级突破/破纪录/新徽章聚合弹层，不打断结算页阅读
  setTimeout(function () { showResultRewards(res); }, 350);
}
function nextDay() { scene = 'prep'; }
function doOddJob() {
  var key = todayKey();
  if (save.shared.oddJobDay === key) { note('今天打过零工了'); return; }
  save.shared.oddJobDay = key;
  save.shared.coins += 25; core.saveSave(save); note('打零工 +25 元');
}
function doJunk() {
  var key = todayKey();
  if (save.shared.junkDay === key) { note('今天已经翻过回收站了'); return; }
  save.shared.junkDay = key;
  var base = 8 + Math.floor(Math.random() * 15);
  if (Math.random() > 0.93) base += 25;
  save.shared.coins += base;
  if (Math.random() < 0.18) core.addClue(save, 1);
  else if (Math.random() < 0.40) {
    var g = core.GOODS[save.scene.shelf];
    save.scene.stock.push({ key: save.scene.shelf, qty: 1, buyDay: save.scene.day, expireDay: save.scene.day + g.keep });
  }
  core.saveSave(save); note('回收站翻出 ' + base + ' 元' + (core.mysteryStage(save) > 0 ? ' · 匣子有动静' : ''));
}
function doRelief() {
  var key = todayKey();
  // P1 兜底降速：从"随时可领"改为每 3 晚一次，让"钱不够"重新是需要动脑的局面
  var last = Number(save.shared.reliefDay) || 0;
  if (save.scene.day > 3 || save.shared.coins >= 60 || (save.scene.day - last) < 3) {
    note(last ? ('街坊说：过几晚再来（每 3 晚一次）') : '救济只给开头最难的前几天'); return;
  }
  save.shared.reliefDay = save.scene.day; save.shared.coins += 80;
  core.saveSave(save); note('街坊凑了救急钱 +80 元（每 3 晚一次）');
}
function doLoan() {
  var key = todayKey();
  if ((save.scene.debt || 0) > 0) { note('先把上一笔借款还清'); return; }
  if (save.shared.loanDay === key) { note('借款每天只能办一次'); return; }
  // CY3：借款统一写入 scene.debt，与 settleDay 的自动扣还字段一致（原误写 shared.debt 导致永远不还且锁死后续借款）
  save.shared.loanDay = key; save.scene.debt = 75; save.shared.coins += 60;
  core.saveSave(save); note('借本钱 +60，收摊自动还 75');
}
function doDeposit() {
  var key = todayKey();
  var bonds = save.shared.bonds || {};
  var hot = Object.keys(bonds).filter(function (k) { return bonds[k] >= 2; }).length;
  if (save.shared.rep < 3.5 && hot < 1) { note('口碑 3.5 或有熟客后才能接预售'); return; }
  if (save.shared.depositDay === key) { note('今天的预售额度用掉了'); return; }
  save.shared.depositDay = key; save.shared.coins += 40;
  core.saveSave(save); note('预售订金 +40 元');
}
function doSkipDay() {
  var key = todayKey();
  if (save.shared.lastDay === key) { note('今天已经歇业过了，明天再来'); return; }
  save.shared.lastDay = key;
  save.scene.day += 1;
  // 歇业也进入完整结算：刷新任务/清单日锚点，避免跨天后任务状态错位
  try { core.ensureDayState(save); core.refreshBadges(save); } catch (e) {}
  core.saveSave(save);
  note('今天歇业，明天再来');
}
function claimLifeNow() {
  var r = core.claimLife(save);
  core.saveSave(save);
  note(r.gained > 0 ? '清单奖励 +' + r.gained + ' 元' : '还没有新的清单奖励');
}
function doPartner(id) {
  id = id || 'street';
  var def = core.takePartner(save, id);
  if (!def) {
    var t = null;
    for (var i = 0; i < core.PARTNER_TIERS.length; i++) if (core.PARTNER_TIERS[i].id === id) t = core.PARTNER_TIERS[i];
    note(t ? (t.name + '未开放：' + t.needText) : '当前不能新增搭伙');
    return;
  }
  core.saveSave(save);
  note(def.name + '带来 +' + def.invest + ' 本钱 · 分净利' + Math.round(def.share * 100) + '%，封顶' + def.cap + '退出', 2200);
}
function watchAdBoost() {
  AD.reward('extra_traffic', function (ok) {
    if (!ok) { note('广告未看完，暂无奖励'); return; }
    if (AD.enabled && core.Store.isWx) {
      var tip = 10 + core.skinTipBonus(save);
      if (stats) { stats.tips += tip; note('广告已看完，收到 ' + tip + ' 元打赏'); beep(); }
      return;
    }
    var key = 'adFree_' + todayKey();
    if (save.shared[key]) { note('今天的试玩补给已领过'); return; }
    save.shared[key] = true;
    if (stats) { var t = 10 + core.skinTipBonus(save); stats.tips += t; note('试玩补给 +' + t + '（广告位开通后改为看广告领取）'); beep(); }
  });
}

// ---------- 子场景导航 ----------
function openSub(s) {
  prevScene = (scene === 'home' || scene === 'prep') ? scene : prevScene;
  scene = s;
  if (s === 'rank') {
    rankPostedAt = 0;
    try { core.reportRankScore(save, false); } catch (e) {}
  }
}
function backSub() { scene = prevScene || 'home'; }

// ---------- v9 探秘老巷：开局即可推开，每扇门即时奖励且永久加成客流 ----------
function openProbe() { scene = 'probe'; }
function doProbe(id) {
  var r = core.openProbeDoor(save, id);
  if (!r.ok) { note(r.msg); return; }
  var opened = (save.shared.probeDone || []).length;
  var lines = [
    r.def.story,
    '🔮 线索 +' + r.clues + ' · 秘闻匣 ' + (save.shared.clues || 0) + '/6',
    '💰 启动金 +' + (r.coin || 0) + ' 元',
    '👥 永久客流 +2% · 每晚多一拨人',
    '🎯 已探 ' + opened + '/3 扇 · ' + (opened < 3 ? ('还差 ' + (3 - opened) + ' 扇解锁老巷终章') : '三扇全开 · 老巷终章已解锁'),
    '永久效果：每探过一扇门，全城客流 +2%'
  ];
  if (r.echo) lines.push('🔊 ' + r.echo);
  if (r.mysteryAdvanced && core.MYSTERY_STORY[r.mysteryStage]) lines.push('📖 匣中往事翻到第 ' + r.mysteryStage + ' 页：' + core.MYSTERY_STORY[r.mysteryStage].title);
  rewardModal = {
    em: r.def.em, title: '推开「' + r.def.name + '」', lines: lines, reveal: Date.now(),
    actions: [
      { t: '再探一扇', f: function () { rewardModal = null; scene = 'probe'; } },
      { t: '回到夜市', f: function () { rewardModal = null; scene = 'home'; } }
    ]
  };
  beep('levelup');
}

// ---------- 小城创业 ----------
function doUnlockCity() {
  var r = core.unlockCity(save);
  note(r.ok ? '小城创业开张！每天可来收租' : (r.msg || '暂不能开张'));
}
function doCollectCity() {
  var r = core.collectCity(save);
  note(r.ok ? (r.name + ' 租金 +' + r.coin + ' 元') : (r.msg || '暂无可收租金'));
}

// ---------- 成就 / 皮肤 ----------
function doClaimAch() {
  var r = core.claimAch(save);
  note(r.gained > 0 ? ('成就奖励 +' + r.gained + ' 元 · ' + r.got.join('、')) : '还没有新的成就可以领');
}
function doSetSkin(id) {
  var r = core.skinUnlocked(save, id) ? core.setSkin(save, id) : core.unlockSkin(save, id);
  if (r === true || (r && r.ok)) note('已换上「' + core.skinById(id).name + '」');
  else note(r && r.msg ? r.msg : '暂不能使用');
}

// ---------- 云存档 ----------
function doCloudBackup() {
  core.ensureSlot(save);
  core.cloudBackupAsync(save, function (r) {
    if (r.ok) {
      cloudCode = r.code;
      note((r.mode === 'wxcloud' ? '已备份到微信云开发' : '已备份到本机云端槽位') + '（码长 ' + r.code.length + '）', 2200);
    } else note(r.msg || '备份失败');
  });
}
function doCloudRestore() {
  core.cloudRestoreAsync(save, function (r) {
    note(r.ok ? ((r.mode === 'wxcloud' ? '微信云开发已恢复' : '本机云端槽位已恢复') + ' · 已刷新') : (r.msg || '恢复失败'));
    if (r.ok) save = core.loadSave();
  });
}
function doCloudCopy() {
  if (!cloudCode) cloudCode = core.exportCloud(save);
  try {
    if (typeof wx !== 'undefined' && wx.setClipboardData) wx.setClipboardData({ data: cloudCode });
    else if (typeof navigator !== 'undefined' && navigator.clipboard) { try { navigator.clipboard.writeText(cloudCode).catch(function () {}); } catch (e) {} }
    note('存档码已复制，可粘贴到另一台设备');
  } catch (e) { note('复制失败，请在操作卡中查看存档码说明'); }
}
function doCloudImport() {
  var code = cloudCode;
  if (!code) {
    try { if (typeof prompt === 'function') code = prompt('粘贴云存档码：', ''); } catch (e) {}
  }
  if (!code) { note('未输入存档码'); return; }
  var r = core.cloudCodeApply(save, code);
  note(r.ok ? (r.msg + ' · 已刷新') : (r.msg || '导入失败'));
  if (r.ok) save = core.loadSave();
}

// ---------- 奖励弹层：层级 / 惊喜 / 称号 / 战绩卡 ----------
function openSurprise() {
  var r = core.claimSurprise(save);
  if (!r.ok) { note(r.msg); return; }
  var lines = [r.text, '惊喜补给 +' + r.coin + ' 元' + (r.clue ? ' · 木匣线索 +' + r.clue : '')];
  lines.push('连续惊喜第 ' + r.streak + ' 天，明天的惊喜会不一样');
  rewardModal = { em: r.em, title: r.name, lines: lines, actions: [{ t: '收下这份惊喜', f: function () { rewardModal = null; } }] };
  beep('levelup');
}
function openTitles() {
  var pr = core.tierProgress(save);
  var badgeList = core.refreshBadges(save).list;
  var lines = [pr.cur.em + ' 当前：' + pr.cur.name + ' · ' + pr.cur.sub];
  if (pr.next) lines.push('下一级：' + pr.next.em + ' ' + pr.next.name + '（' + pr.text + ' ' + pr.pct + '%）');
  else lines.push('已登顶：城角传说');
  lines.push('点亮徽章：' + badgeList.map(function (b) { return b.em; }).join(' ') + '（' + badgeList.length + ' 枚）');
  lines.push('最高纪录：连击 ×' + (save.shared.bestCombo || 0) + ' · 单晚净利 ' + Math.round(save.shared.bestProfit || 0));
  rewardModal = {
    em: '👑', title: '我的称号与徽章', lines: lines,
    actions: [{ t: '复制战绩卡炫耀', f: doBattleCard }, { t: '关闭', f: function () { rewardModal = null; } }]
  };
}
function doBattleCard(fromResult) {
  var card = core.battleCard(save);
  // ① 传播钩子：把"今夜最佳时刻"叙事拼进可晒战绩卡（纯展示，无奖励、分享不奖励）
  try {
    var hi = core.blastHighlight(resultData);
    card = '【城角夜市苑 · 今夜最佳时刻】\n' + hi + '\n\n' + card;
    core.blastTrack(save, 'poster_make');
  } catch (e) {}
  try {
    if (typeof wx !== 'undefined' && wx.setClipboardData) wx.setClipboardData({ data: card });
    else if (typeof navigator !== 'undefined' && navigator.clipboard) { try { navigator.clipboard.writeText(card).catch(function () {}); } catch (e) {} }
    note('战绩海报已复制 · 含今夜最佳时刻，可自愿发朋友圈', 2600);
  } catch (e) { note('复制失败，可在操作卡中查看'); }
  beep('coin');
  rewardModal = null;
  if (fromResult) scene = 'result';
}
function openPosterCard(peak) {
  var r = peak || resultData || {};
  var isPeak = !!(peak && peak.peak);
  var hi = isPeak ? '三连金！这一锅把整条巷子都点着了。' : '今夜的老巷，灯一直亮到最后一桌散去。';
  try { if (!isPeak) hi = core.blastHighlight(r) || hi; } catch (e) {}
  var wk = core.wokKing(save);
  var cr = core.craftRank(save);
  var tier = core.rewardTier(save);
  posterCard = {
    hi: hi,
    lines: [
      '第 ' + (r.day || ((save.scene && save.scene.day) || 1)) + ' 夜 · ' + tier.em + tier.name,
      '净利 ' + (((r.profit) || 0) >= 0 ? '+' : '') + Math.round(r.profit || 0) + ' 元 · 完美 ' + (r.perfect || 0) + ' 次',
      '手艺 ' + cr.name + ' · ' + wk.em + wk.name,
      '推荐码 ' + core.myRefCode(save)
    ]
  };
  core.blastTrack(save, 'poster_make');
  beep('coin');
}
function renderPosterCard() {
  if (!posterCard) return;
  ui.rect(0, 0, W, H, 0, '#05050be8');
  var pw = Math.min(W - 28, Math.round((H - 46) * 9 / 16));
  var ph = Math.round(pw * 16 / 9);
  if (ph > H - 46) { ph = H - 46; pw = Math.round(ph * 9 / 16); }
  var px = Math.round((W - pw) / 2), py = Math.round((H - ph) / 2);
  var titleY = py + Math.round(ph * 0.10), subY = py + Math.round(ph * 0.17);
  var boxY = py + Math.round(ph * 0.23), boxH = Math.round(ph * 0.32);
  var hiY = py + Math.round(ph * 0.60), footY = py + ph - 58;
  ui.rect(px, py, pw, ph, 16, '#1b1534');
  ui.rect(px + 8, py + 8, pw - 16, ph - 16, 12, '#2a2148');
  ui.text('城角夜市苑', W / 2, titleY, 20, ui.colors.gold, 'center', true);
  ui.text('9:16 今夜战绩海报 · 截图可发', W / 2, subY, 10, ui.colors.sub, 'center');
  ui.rect(px + 18, boxY, pw - 36, boxH, 10, '#12142a');
  var y = boxY + 18, stepY = Math.max(18, Math.round((boxH - 24) / posterCard.lines.length));
  for (var i = 0; i < posterCard.lines.length; i++) {
    ui.text(posterCard.lines[i], px + 28, y, 11, i === 1 ? ui.colors.gold : ui.colors.text, 'left', i === 1);
    y += stepY;
  }
  ui.wrap('“' + posterCard.hi + '”', px + 20, hiY, pw - 40, 18, 12, '#fff3c4');
  ui.text('无分享奖励 · 自愿展示', W / 2, footY, 10, ui.colors.sub, 'center');
  ui.button('关闭海报', px + pw - 92, py + ph - 40, 74, 30, function () { posterCard = null; }, { size: 11, fill: ui.colors.panel2 });
}
function openShareCard() {
  var refCode = core.myRefCode(save);
  var lines = [
    '把夜市开给朋友看：你的推荐码 ' + refCode,
    '朋友进游戏带上这个码，双方回访都能领结伴补给',
    '不需要分享才能玩，也不分享立即到账——纯粹多一份回访惊喜'
  ];
  rewardModal = {
    em: '🤝', title: '喊朋友来搭伙', lines: lines,
    actions: [
      { t: '复制战绩卡+推荐码', f: doBattleCard },
      { t: '只复制邀请口令', f: function () { rewardModal = null; blastCopyInvite(); } },
      { t: '直接分享给好友', f: function () { rewardModal = null; shareGame(); } },
      { t: '关闭', f: function () { rewardModal = null; } }
    ]
  };
}
function showResultRewards(r) {
  var lines = [];
  // v10 补漏：第 7 天里程碑纪念卡，一次性展示（用 shared 字段去重，跨存档持久）
  if ((save.shared.streak || 0) >= 7 && save.shared.weekCardShown !== 7) {
    save.shared.weekCardShown = 7;
    try { core.saveSave(save); } catch (e) {}
    rewardModal = {
      em: '🏮', title: '七日纪念 · 城角老主顾', reveal: Date.now(),
      lines: [
        '你连续来了 ' + save.shared.streak + ' 天，这条街已经认得你。',
        '累计营收 ' + Math.round(save.shared.totalRevenue || 0) + ' 元 · 秘闻匣 ' + (save.shared.clues || 0) + '/6',
        '第 7 天不是终点：老巷终章与更多熟客故事还在等你。',
        '收好这张纪念，明晚的城角夜市照常开张 ✦'
      ],
      actions: [{ t: '收下纪念，继续经营', f: function () { rewardModal = null; } }]
    };
    return;
  }
  if (r.tierGain && r.tierGain.got.length) lines.push('🎊 层级突破：' + r.tierGain.got.join('、'));
  if (r.record && r.record.combo) lines.push('⚡ 打破连击纪录：×' + save.shared.bestCombo);
  if (r.record && r.record.profit) lines.push('💰 打破单晚净利纪录：' + Math.round(save.shared.bestProfit));
  if (r.newBadges && r.newBadges.length) lines.push('🏅 新徽章：' + r.newBadges.map(function (b) { return b.em + b.name; }).join('、'));
  if (!lines.length) return;
  rewardModal = { em: '🎉', title: '今晚的高光时刻', lines: lines, actions: [{ t: '继续', f: function () { rewardModal = null; } }] };
}

function drawRewardModal() {
  if (!rewardModal) return;
  ui.rect(0, 0, W, H, 0, '#000000b0');
  var pad = 24, boxY = H / 2 - 205, boxH = 410;
  ui.card3d(pad, boxY, W - 2 * pad, boxH, 16, ui.colors.panel, true);
  ui.text(rewardModal.em, W / 2, boxY + 40, 30, ui.colors.gold, 'center');
  ui.text(rewardModal.title, W / 2, boxY + 78, 20, ui.colors.text, 'center', true);
  var y = boxY + 116;
  // v10 一炮六红：带 reveal 的弹层按 220ms 阶梯逐条揭示，每条配一声轻音
  var lines = rewardModal.lines || [];
  var shown = lines.length;
  if (rewardModal.reveal) {
    shown = Math.min(lines.length, Math.floor((Date.now() - rewardModal.reveal) / 220) + 1);
    if (shown < 1) shown = 1;
    if (shown !== rewardModal._shown) {
      rewardModal._shown = shown;
      try { tone(shown >= lines.length ? 1047 : 660 + shown * 60, .09, 'sine', .05); } catch (e) {}
    }
  }
  for (var i = 0; i < shown; i++) {
    y = ui.wrap(lines[i], pad + 18, y, W - 2 * pad - 36, 24, 14, ui.colors.sub) + 6;
  }
  var acts = rewardModal.actions || [];
  var bw = (W - 2 * pad - 36 - (acts.length - 1) * 10) / acts.length;
  for (var j = 0; j < acts.length; j++) {
    (function (a, x) {
      ui.button(a.t, x, boxY + boxH - 62, bw, 44, a.f, { size: 13, fill: ui.colors.gold, color: '#1a1200' });
    })(acts[j], pad + 18 + j * (bw + 10));
  }
}

// ---------- BLAST v1：轻决策 / 出摊券 / 余温 / 邀请码 ----------
function blastBoot() {
  var b = core.ensureBlast(save);
  core.blastDailyReset(save);
  core.blastTrack(save, 'open');
  var sign = core.blastSignIn(save);
  var off = core.blastOfflineSettle(save);
  if (sign.bonus > 0) {
    note('🔥 第 ' + sign.step + ' 天灯火 +' + sign.bonus + ' 元' + (sign.skin ? ' · 解锁霓虹夜肆' : ''), 2800);
  }
  // ③ 次日悬念钩：第二天起在首页给一条老巷后续，追剧情而非只领钱
  if (save.scene.day >= 2) {
    nextHookText = core.blastNextHook(save);
    core.blastTrack(save, 'hook_next');
  }
  if (off.warm > 0 && core.blastOfflineClaimed(save)) {
    var warm = off.warm;
    blastModal = {
      em: '🌙', title: '余温收益到账',
      lines: [
        '你不在的时候，摊子余温还在：攒下 ' + warm + ' 元，最多囤 8 小时。',
        '没有倒计时，慢慢来就好；广告只放大收益，不解锁内容。'
      ],
      actions: [
        { t: '直接收下', f: function () { blastModal = null; } },
        { t: '看广告翻倍（自愿）', f: function () {
          blastModal = null;
          blastAd('offline_double', '离线余温翻倍', function () {
            var got = core.blastOfflineDouble(save);
            note('🔥 余温翻倍 +' + got + ' 元');
          });
        } }
      ]
    };
  }
  return b;
}
function blastQuickStart() {
  if (!save.shared.openingDone) {
    try { chooseIdentity('smoke'); } catch (e) { save.shared.openingDone = true; }
  }
  var b = core.ensureBlast(save);
  b.tutorialArmed = b.tutorialDone ? 0 : 1;
  if (!core.stockQty(save, 'jianbing')) {
    save.scene.stock.push({ key: 'jianbing', qty: 5, buyDay: save.scene.day, expireDay: save.scene.day + 1 });
  }
  core.blastTrack(save, 'quick');
  core.blastTrack(save, 'tutorial_arm');
  core.saveSave(save);
  goPrep();
  note('⚡ 30秒微缩试摊已备好：5 份煎饼，直接开门', 2600);
}
// 第二批审计：主 CTA 必须一步进入营业，不再停在备货页
function blastDirectStart() {
  if (!save.shared.openingDone) {
    try { chooseIdentity('smoke'); } catch (e) { save.shared.openingDone = true; }
  }
  var b = core.ensureBlast(save);
  b.tutorialArmed = b.tutorialDone ? 0 : 1;
  if (!core.stockQty(save, 'jianbing')) {
    save.scene.stock.push({ key: 'jianbing', qty: 5, buyDay: save.scene.day, expireDay: save.scene.day + 1 });
  }
  core.blastTrack(save, 'home_start');
  core.blastTrack(save, 'direct');
  core.blastTrack(save, 'tutorial_arm');
  core.saveSave(save);
  startBusiness();
  note('⚡ 已直接开摊：身份与转职可稍后再选，无需登录', 2200);
}
function blastNoTicketModal() {
  var b = core.ensureBlast(save);
  blastModal = {
    em: '🎟️', title: '今晚出摊券用完了',
    lines: [
      '每天 0 点恢复 3 张。今晚还可以自愿看一段激励视频补 1 张。',
      '广告只补体力，不解锁内容；今日已用 ' + b.ad.count + '/8 次。'
    ],
    actions: [
      { t: '看广告补 1 张（自愿）', f: function () {
        blastModal = null;
        blastAd('traffic_boost', '补一张出摊券', function () {
          core.blastGrantTicket(save);
          note('🎟️ 出摊券 +1');
        });
      } },
      { t: '明早再来', f: function () { blastModal = null; } }
    ]
  };
}
function blastAd(slot, reason, grant) {
  var allowed = core.blastAdAllowed(save, slot);
  if (!allowed.ok) { note(allowed.msg); return; }
  core.blastTrack(save, 'ad_request');
  core.blastTrack(save, 'ad_show');
  requestBlastRewardAd(slot, reason, function (res) {
    if (!res || res.ok === false) {
      core.blastTrack(save, 'ad_fail');
      note('没看完也没关系，奖励不发放', 2200);
      return;
    }
    var claimed = core.blastAdClaim(save, slot, grant);
    if (!claimed.ok) note(claimed.msg);
  });
}
function blastPauseClock() { if (!blastPausedAt) blastPausedAt = Date.now(); }
function blastResumeClock() {
  if (!blastPausedAt) return;
  var d = Date.now() - blastPausedAt;
  blastPausedAt = 0;
  (customers || []).forEach(function (c) {
    if (c.born) c.born += d;
    if (c.deadline) c.deadline += d;
  });
}
function blastMicroEvent() {
  if (scene !== 'play' || !stats || blastModal || rewardModal) return;
  var need = stats.micro ? 1 : 3, k = stats.sold || 0;
  if (k < need || k % need !== 0) return;
  if (!stats.blastEventAt) stats.blastEventAt = {};
  if (stats.blastEventAt[k]) return;
  stats.blastEventAt[k] = 1;
  core.blastTrack(save, 'micro_event');
  var pool = [
    { em: '📸', t: '网红路过', x: '镜头对准你的摊子，今晚可能被更多人看见。', a: [
      { label: '笑着比个手势', sub: '本晚流水+50%', run: function () {
        var bonus = Math.min(30, Math.max(6, Math.round((stats.gross || 0) * 0.5)));
        stats.gross += bonus; stats.paidOut = (stats.paidOut || 0) + bonus; save.shared.coins += bonus;
        note('📸 被拍到了！流水 +' + bonus);
      } },
      { label: '低头专心出餐', sub: '心境+1', run: function () { core.applyEmotion(save, 1); note('🔥 不追镜头，追火候'); } }
    ] },
    { em: '🧺', t: '邻摊借伞', x: '隔壁摊主递来一把伞，说今晚风大。', a: [
      { label: '接过来，请他一杯茶', sub: '心境+2', run: function () { core.applyEmotion(save, 2); note('☔ 人情味也是本钱'); } },
      { label: '婉拒，专心出摊', sub: '收入+2', run: function () { save.shared.coins += 2; note('🪙 稳住节奏也是本事'); } }
    ] },
    { em: '🎒', t: '学生多买一份', x: '放学路过的学生说要带一份给同桌。', a: [
      { label: '按原价出', sub: '收入+6', run: function () { save.shared.coins += 6; note('🎒 多卖一份，多一份底气'); } },
      { label: '送一句加油', sub: '口碑+0.03', run: function () { save.shared.rep = Math.min(5, save.shared.rep + 0.03); note('🌱 好话不花钱，却值钱'); } }
    ] },
    { em: '🌧', t: '一阵急雨', x: '雨点砸在棚上，客人开始往里挤。', a: [
      { label: '把座位让出来', sub: '客流+1，心境+1', run: function () { stats.trafficBonus = (stats.trafficBonus || 0) + 1; core.applyEmotion(save, 1); note('🌧 棚下多了一桌人'); } },
      { label: '先护住食材', sub: '食材损耗-2', run: function () { save.shared.coins += 2; note('🧺 保住食材，也保住明晚'); } }
    ] }
  ];
  var ev = pool[Math.floor(Math.random() * pool.length)];
  function choose(i, timedOut) {
    blastResumeClock();
    blastModal = null;
    try { ev.a[i].run(); } catch (e) {}
    // ② 限时钩：超时自动走稳妥项，不扣钱不惩罚，只影响叙事与埋点
    if (timedOut) { core.blastTrack(save, 'micro_timeout'); note('⏱ 你犹豫了一下，按最稳妥的方式做了'); }
    core.saveSave(save);
  }
  blastPauseClock();
  blastModal = {
    em: ev.em, title: ev.t,
    lines: [ev.x, '每 ' + need + ' 位顾客一次微决策 · 3 秒内选，超时按稳妥项走（不扣钱）'],
    deadline: Date.now() + 3000,
    duration: 3000,
    actions: [
      { t: ev.a[0].label + ' · ' + ev.a[0].sub, f: function () { choose(0, false); } },
      { t: ev.a[1].label + ' · ' + ev.a[1].sub, f: function () { choose(1, false); } }
    ],
    onTimeout: function () { choose(0, true); }
  };
}
function blastCopyInvite() {
  var b = core.ensureBlast(save);
  var text = '我在《城角夜市苑》摆摊，邀请口令 ' + b.invite + '（分享不奖励）';
  try {
    if (core.Store.isWx && wx.setClipboardData) wx.setClipboardData({ data: text });
    else if (typeof navigator !== 'undefined' && navigator.clipboard) { try { navigator.clipboard.writeText(text).catch(function () {}); } catch (e) {} }
  } catch (e) {}
  core.blastTrack(save, 'invite_copy');
  note('📋 邀请口令已复制，分享不奖励', 2600);
}
function blastSkinTrial() {
  var locked = Object.keys(core.GOODS).filter(function (k) { return !core.isGoodUnlocked(save, k); })[0];
  if (!locked) { note('所有小吃都学会了，去看看别的摊吧'); return; }
  var gd = core.GOODS[locked];
  blastAd('skin_trial', '看一段激励视频，试吃一道未学会的小吃', function () {
    save.scene.stock.push({ key: locked, qty: 2, buyDay: save.scene.day, expireDay: save.scene.day + (gd.keep || 1) });
    core.saveSave(save);
    note('🍡 试吃装到账：「' + gd.name + '」×2，仍不永久解锁');
  });
}
function drawBlastModal() {
  if (!blastModal) return;
  ui.rect(0, 0, W, H, 0, '#000000a8');
  var pad = 24, boxY = H / 2 - 150, boxH = 300;
  ui.card3d(pad, boxY, W - 2 * pad, boxH, 16, ui.colors.panel, true);
  ui.text(blastModal.em || '✨', W / 2, boxY + 36, 28, ui.colors.gold, 'center');
  ui.text(blastModal.title || '', W / 2, boxY + 72, 18, ui.colors.text, 'center', true);
  // ② 限时微决策：3 秒倒计时条，视觉有紧迫感但不逼氪、不惩罚
  if (blastModal.deadline && blastModal.duration) {
    var left = Math.max(0, Math.min(1, (blastModal.deadline - Date.now()) / blastModal.duration));
    ui.bar(pad + 18, boxY + 92, W - 2 * pad - 36, 6, left * 100, left < 0.34 ? ui.colors.red : ui.colors.gold);
  }
  var y = boxY + 108;
  (blastModal.lines || []).forEach(function (line) {
    y = ui.wrap(line, pad + 18, y, W - 2 * pad - 36, 24, 13, ui.colors.sub) + 10;
  });
  var acts = blastModal.actions || [];
  var bw = (W - 2 * pad - 36 - (acts.length - 1) * 8) / Math.max(1, acts.length);
  for (var i = 0; i < acts.length; i++) {
    (function (a, x) {
      ui.button(a.t, x, boxY + boxH - 58, bw, 42, a.f, { size: 12, fill: ui.colors.gold, color: '#1a1200' });
    })(acts[i], pad + 18 + i * (bw + 8));
  }
}

// ---------- 渲染 ----------
function render() {
  var skin = core.activeSkin(save);
  ctx.fillStyle = skin.bg || ui.colors.bg; ctx.fillRect(0, 0, W, H);
  ui.colors.gold = skin.accent || '#ffc94d';
  ui.reset();
  var pad = 18, top = 40;

  // 顶部状态栏
  ui.text(skin.em + ' ' + CONFIG.GAME_NAME, pad, 28, 20, ui.colors.gold, 'left', true);
  // v10.4 元宝符号：程序化元宝 + 金额（金额口径仍为「元」）
  ui.text('🪙' + save.shared.coins + '  ⭐' + save.shared.rep.toFixed(1) + '  📅第' + save.scene.day + '天', W - pad, 28, 14, ui.colors.text, 'right', true);

  if (scene === 'opening') renderOpening(pad, top);
  else if (scene === 'probe') renderProbe(pad, top);
  else if (scene === 'home') renderHome(pad, top);
  else if (scene === 'prep') renderPrep(pad, top);
  else if (scene === 'play') renderPlay(pad, top);
  else if (scene === 'cook') renderPlay(pad, top), renderCook(pad);
  else if (scene === 'result') renderResult(pad, top);
  else if (scene === 'review') renderReview(pad, top);
  else if (scene === 'review2') renderReview2(pad, top);
  else if (scene === 'archive') renderArchive(pad, top);
  else if (scene === 'neighbors') renderNeighbors(pad, top);
  else if (scene === 'city') renderCity(pad, top);
  else if (scene === 'codex') renderCodex(pad, top);
  else if (scene === 'album') renderAlbum(pad, top);
  else if (scene === 'daily') renderDaily(pad, top);
  else if (scene === 'cloud') renderCloud(pad, top);
  else if (scene === 'rank') renderRank(pad, top);
  else if (scene === 'skin') renderSkin(pad, top);

  // toast（放在最底部，避免遮挡备货/营业按钮）
  if (toast.until > Date.now()) {
    ui.rect(W / 2 - 150, H - 52, 300, 40, 12, '#000000dd');
    ui.text(toast.text, W / 2, H - 32, 13, ui.colors.text, 'center', true);
  }
  // P1 爽点演出：锅气冲天全屏火焰 / 首单完美摊灯全亮（只绘制不注册命中，不挡操作）
  if (wokFxUntil > Date.now()) {
    var k = (wokFxUntil - Date.now()) / 1800;
    ctx.fillStyle = 'rgba(255,120,20,' + (0.12 + 0.22 * k).toFixed(3) + ')';
    ctx.fillRect(0, 0, W, H);
    ui.text('🔥 锅 气 冲 天 🔥', W / 2, H / 2 - 230, 26, '#fff3c4', 'center', true);
  }
  if (wokPeakUntil > Date.now() && !posterCard) {
    ui.button('⚡ 晒这一锅', W / 2 - 72, H / 2 + 36, 144, 34, function () {
      core.blastTrack(save, 'wok_share_intent');
      openPosterCard(wokPeakSnapshot);
      wokPeakUntil = 0;
    }, { size: 13, fill: ui.colors.gold, color: '#1a1200' });
  }
  if (firstPerfectFx > Date.now()) {
    var k2 = (firstPerfectFx - Date.now()) / 1000;
    ctx.fillStyle = 'rgba(255,220,120,' + (0.06 + 0.14 * k2).toFixed(3) + ')';
    ctx.fillRect(0, 0, W, H);
    ui.text('开张大吉 · 满巷灯火', W / 2, 120, 18, '#fff3c4', 'center', true);
  }
  // 奖励弹层与 BLAST 轻弹层最后绘制：命中区最后注册，保证弹层按钮优先响应
  drawRewardModal();
  drawBlastModal();
  renderPosterCard();
}

function renderHome(pad, top) {
  var tier = core.rewardTier(save);
  ui.text('城角夜市苑', W / 2, top + 16, 24, ui.colors.text, 'center', true);
  ui.text('经营一夜，揭开一页城角秘闻', W / 2, top + 40, 12, ui.colors.gold, 'center');
  ui.rect(W / 2 - 124, top + 56, 248, 26, 15, ui.colors.panel2);
  ui.text(tier.em + ' ' + tier.name + ' · ' + tier.sub, W / 2, top + 69, 12, ui.colors.gold, 'center', true);
  var stallStageNow = core.stallStage(save, stats && stats.gross || 0);
  ui.text(stallStageNow.em + ' 首摊 ' + stallStageNow.level + '/10 ' + stallStageNow.name + ' · 下一阶 ' + stallStageNow.nextName, W / 2, top + 86, 10, ui.colors.gold, 'center', true);
  var blastState = core.ensureBlast(save);
  ui.text('🎟️' + blastState.tickets + ' · 🔥' + blastState.sign.step + '/7', W - pad, top + 69, 11, ui.colors.gold, 'right', true);

  // v9 钩子常驻：秘闻进度 + 连续盈利，进首页三秒就知道今晚要做什么
  var clues = save.shared.clues || 0, stage = core.mysteryStage(save);
  var nextStory = core.MYSTERY_STORY[Math.min(core.MYSTERY_STORY.length - 1, stage + 1)];
  var needGap = nextStory ? Math.max(0, nextStory.need - clues) : 0;
  // v10.2：夜市智囊·小满（本地规则，零云端/零审核风险）
  var rs = save.shared.runStreak || 0;
  var advice = rs === 2 ? '🔥 连续盈利 2/3 晚，今晚稳住就能解锁永久客流 +2'
    : (needGap > 0 && needGap <= 3 ? '🔮 秘闻匣只差 ' + needGap + ' 片，今晚留意稀有客人'
    : (save.scene.day <= 1 ? '🌙 第一晚先熟悉摊位，收摊后老巷会给你第一次探秘'
    : '🤖 小满：看天气再进货，稳住火候，熟客会记住你的味道'));
  ui.xiaomanAvatar(pad + 16, top + 96, 11);
  // ③ 次日悬念钩并入建议行：Day≥2 显示一条老巷后续，追剧情而非只领钱（纯展示不奖励）
  var hookLine = nextHookText ? ('📜 ' + nextHookText + '\n') : '';
  ui.wrap(hookLine + '小满建议：' + advice, pad + 32, top + 86, W - 2 * pad - 38, 15, 10, '#5ec8e8');
  var hy = top + 108;
  var tp = core.tierProgress(save);
  ui.card3d(pad, hy, W - 2 * pad, 108, 12, '#2b2340', true);
  ui.text('🔮 秘闻匣 ' + clues + '/6 · 老巷三扇门已开' + (stage > 0 ? ' · 已解第' + stage + '页' : ''), pad + 12, hy + 14, 12, ui.colors.gold, 'left', true);
  ui.wrap(needGap > 0 ? ('匣底有什么在动……再凑 ' + needGap + ' 片线索，下一段往事就会开口 ✦') : '匣子的故事已全部拼齐 ✦', pad + 12, hy + 30, W - 2 * pad - 24, 16, 10);
  ui.bar(pad + 12, hy + 48, W - 2 * pad - 24, 5, Math.min(100, clues / 6 * 100), ui.colors.gold);
  ui.text('连续盈利 ' + (save.shared.runStreak || 0) + '/3 · 满3晚解锁黄金夜客流', pad + 12, hy + 62, 9, ui.colors.sub);
  if (tp.next) {
    ui.text('下一级 ' + tp.next.em + tp.next.name + ' · ' + tp.text, pad + 12, hy + 80, 9, ui.colors.gold, 'left', true);
    ui.bar(pad + 12, hy + 94, W - 2 * pad - 24, 5, tp.pct, ui.colors.gold);
  } else {
    ui.text('已登顶 · 城角传说 ✦', pad + 12, hy + 86, 10, ui.colors.gold, 'left', true);
  }

  var y = hy + 118;
  ui.button('⚡ 直接开摊 · 无需登录', W / 2 - 150, y, 300, 48, blastDirectStart, { fill: ui.colors.gold, color: '#1a1200', size: 17 });
  ui.button('🔮 进老巷探秘', W / 2 - 150, y + 56, 145, 42, openProbe, { size: 13, fill: ui.colors.panel2 });
  ui.button('📤 喊朋友搭伙', W / 2 + 5, y + 56, 145, 42, openShareCard, { size: 12, fill: ui.colors.panel2 });

  var mw = (W - 2 * pad - 18) / 4, my = y + 108;
  for (var m = 0; m < GAME_MODES.length; m++) {
    (function (def, idx) {
      var sel = (save.shared.mode || 'formal') === def.id;
      ui.button(def.em + def.name, pad + idx * (mw + 6), my, mw, 36,
        function () { chooseMode(def.id); },
        { size: 10, fill: sel ? ui.colors.gold : ui.colors.panel2, color: sel ? '#1a1200' : ui.colors.text });
    })(GAME_MODES[m], m);
  }
  var cur = currentMode();
  ui.text('当前：' + cur.name + '·' + cur.sub + ' · ' + cur.note, W / 2, my + 46, 10, ui.colors.sub, 'center');

  // 首屏只放四个高频入口，其余收进“更多功能”，避免 11 个按钮把新用户淹没
  var gw = (W - 2 * pad - 12) / 2, gh = 36, gy0 = my + 58;
  var ready = core.surpriseReady(save);
  var quick = [
    { em: ready ? '🎁' : '📦', t: ready ? '每日惊喜·可领' : '惊喜明日再来', f: openSurprise, hot: ready },
    { em: '👑', t: '我的称号', f: openTitles },
    { em: '🏅', t: '好友榜', f: function () { openSub('rank'); } },
    { em: '📊', t: '经营日报', f: function () { openSub('daily'); } }
  ];
  for (var i = 0; i < quick.length; i++) {
    (function (it, col, row) {
      ui.button(it.em + ' ' + it.t, pad + col * (gw + 12), gy0 + row * (gh + 6), gw, gh, it.f,
        { size: 11, fill: it.hot ? ui.colors.gold : ui.colors.panel2, color: it.hot ? '#1a1200' : ui.colors.text });
    })(quick[i], i % 2, Math.floor(i / 2));
  }
  ui.button(homeMore ? '收起更多功能' : '更多功能：图鉴 / 小城 / 存档 / 皮肤', pad, gy0 + 84, W - 2 * pad, 34,
    function () { homeMore = !homeMore; }, { size: 11, fill: ui.colors.panel2 });
  if (homeMore) {
    var more = [
      { em: '📖', t: '行商年鉴', f: function () { openSub('archive'); } },
      { em: '🏙️', t: '小城创业', f: function () { openSub('city'); } },
      { em: '🍢', t: '小吃图鉴', f: function () { openSub('codex'); } },
      { em: '🏆', t: '成就图鉴', f: function () { openSub('album'); } },
      { em: '💌', t: '街坊图鉴', f: function () { openSub('neighbors'); } },
      { em: '🎨', t: '夜市皮肤', f: function () { openSub('skin'); } },
      { em: '☁️', t: '云存档', f: function () { openSub('cloud'); } },
      { em: '📤', t: '喊朋友来', f: openShareCard }
    ];
    // P1 身份后置：第 3 晚起作为"转职奖励"解锁，首屏不再三选一
    if (save.scene.day >= 3) more.push({ em: '🎖', t: '转职（3选1）', f: function () { scene = 'opening'; } });
    for (var j = 0; j < more.length; j++) {
      (function (it, col, row) {
        ui.button(it.em + ' ' + it.t, pad + col * (gw + 12), gy0 + 126 + row * (gh + 6), gw, gh, it.f,
          { size: 11, fill: ui.colors.panel2 });
      })(more[j], j % 2, Math.floor(j / 2));
    }
  } else {
    ui.wrap(save.scene.day >= 3 ? '第 3 晚：更多功能里可转职（3 选 1），换了活法就换起手。' : '首单必完美 · 三段连打，金区越多赚得越多。', pad + 8, gy0 + 132, W - 2 * pad - 16, 20, 11);
    var by = gy0 + 160;
    ui.card3d(pad, by, W - 2 * pad, 112, 11, '#2b2340', true);
    ui.text('🎟️ 出摊券 · 七日灯火', pad + 12, by + 16, 13, ui.colors.gold, 'left', true);
    var dots = '';
    for (var di = 1; di <= 7; di++) dots += (di <= blastState.sign.step ? '●' : '○');
    ui.text(dots + ' 连续 ' + blastState.sign.step + '/7 天', pad + 12, by + 36, 11, ui.colors.sub);
    ui.button('⚡30秒微缩试摊', pad + 10, by + 52, 140, 32, blastQuickStart, { size: 11, fill: ui.colors.gold, color: '#1a1200' });
    ui.button('📦补货救援', pad + 158, by + 52, 90, 32, function () {
      if (core.stockQty(save, save.scene.shelf) >= 2) { note('库存还够，先留着这次机会'); return; }
      blastAd('restock_rescue', '看一段激励视频，立刻补货', function () {
        var gd = core.GOODS[save.scene.shelf];
        save.scene.stock.push({ key: save.scene.shelf, qty: 3, buyDay: save.scene.day, expireDay: save.scene.day + (gd.keep || 1) });
        core.saveSave(save);
        note('📦 已补 3 份「' + gd.name + '」');
      });
    }, { size: 11 });
    ui.button('🎀装扮试穿一次', pad + 256, by + 52, 88, 32, function () {
      var pool = core.SKINS.slice();
      if (!pool.length) { note('暂无可试穿装扮'); return; }
      var pick = pool[Math.floor(Math.random() * pool.length)];
      blastAd('decor_trial', '看一段激励视频，试穿一次装扮（不解锁）', function () {
        save.shared.activeSkin = pick.id;
        core.saveSave(save);
        note('🎀 试穿「' + pick.name + '」· 仅本次体验，不永久解锁');
      });
    }, { size: 11 });
    ui.text('广告只放大不解锁 · 分享只带码不奖励', W / 2, by + 96, 10, ui.colors.sub, 'center');
  }

  var g = core.growthSnapshot(save), emo = core.emotionState(save);
  var sy = H - 116;
  ui.rect(pad, sy, W - 2 * pad, 46, 10, ui.colors.panel2);
  ui.text('📈 隐性成长 ' + g.total + '（经验' + g.experience + '·手艺' + g.craft + '·共情' + g.empathy + '·抗压' + g.resilience + '）', pad + 10, sy + 16, 10, ui.colors.gold, 'left', true);
  ui.text(emo.em + ' 心境：' + emo.name + ' · 坚持复盘，慢慢变强', pad + 10, sy + 34, 10, ui.colors.sub);
  ui.text('进度自动存在本机 · 免费试玩 · 无内购无充值', W / 2, H - 44, 10, ui.colors.sub, 'center');
  ui.text('演示版不含真实付费与数据采集；未成年人请在监护人指导下适度游戏。', W / 2, H - 30, 9, ui.colors.sub, 'center');
  ui.text('无版号限量测试，不开内购。', W / 2, H - 14, 9, ui.colors.sub, 'center');
}

function renderOpening(pad, top) {
  ui.text('城角夜市苑', W / 2, top + 34, 30, ui.colors.gold, 'center', true);
  ui.text('开摊之前，先选一种活法', W / 2, top + 72, 14, ui.colors.text, 'center', true);
  ui.wrap('不用注册，不用授权。选完立刻开摊，开局必得秘闻线索，老巷三扇门同时打开。', pad + 12, top + 98, W - 2 * pad - 24, 20, 11);
  ui.wrap('🔮 今夜老巷传来三声轻响：铁门后有旧报纸味，布帘后有人说「还是老味道」，木门缝里漏出一盏暖灯。收摊后，你先推开哪一扇？', pad + 12, top + 122, W - 2 * pad - 24, 20, 10);
  for (var i = 0; i < OPENING_ROLES.length; i++) {
    (function (d, idx) {
      var y = top + 142 + idx * 122;
      ui.card3d(pad, y, W - 2 * pad, 108, 14, ui.colors.panel2, true);
      ui.text(d.em + ' ' + d.name, pad + 16, y + 24, 17, ui.colors.gold, 'left', true);
      ui.text(d.sub, W - pad - 16, y + 24, 12, ui.colors.sub, 'right');
      ui.wrap(d.desc, pad + 16, y + 44, W - 2 * pad - 120, 18, 11);
      ui.button('就选这个', W - pad - 104, y + 64, 88, 32, function () { chooseIdentity(d.id); },
        { size: 12, fill: ui.colors.gold, color: '#1a1200' });
    })(OPENING_ROLES[i], i);
  }
  ui.text('免费试玩 · 无内购 · 无版号限量测试；未成年人请在监护人指导下适度游戏。', W / 2, H - 24, 9, ui.colors.sub, 'center');
}

function renderProbe(pad, top) {
  subHead('🔮 探秘 · 老巷三扇门', pad, top);
  var done = save.shared.probeDone || [];
  ui.wrap('收摊拾来的线索指向这条老巷。推开一扇门，就多读懂城角夜市一点；每扇门都会永久增加客流。', pad + 8, top + 52, W - 2 * pad - 16, 20, 12);
  ui.text('已探 ' + done.length + '/3 扇 · 秘闻匣 ' + (save.shared.clues || 0) + '/6' + (done.length < 3 ? ' · 还差 ' + (3 - done.length) + ' 扇' : ' · 已全开 ✦'), pad + 8, top + 118, 13, ui.colors.gold, 'left', true);
  ui.wrap(done.length < 3 ? ['铁门后那张1998年的排班表，还缺一个名字。', '布帘后的老人说「你终于来了」——他等的是谁？', '木门里的旧照片，背面写着一句话。'][done.length] : '三扇门都开了，老巷把最后一句话留给了你。', pad + 8, top + 136, W - 2 * pad - 16, 18, 10);
  var y = top + 160;
  for (var i = 0; i < core.PROBE_DOORS.length; i++) {
    (function (d, idx) {
      var opened = done.indexOf(d.id) >= 0;
      var yy = y + idx * 112;
      ui.rect(pad, yy, W - 2 * pad, 100, 12, opened ? ui.colors.panel2 : '#2b2340');
      ui.text(d.em + ' ' + d.name + (opened ? ' · 已探过' : ''), pad + 14, yy + 22, 16, opened ? ui.colors.sub : ui.colors.gold, 'left', true);
      ui.wrap(d.hint, pad + 14, yy + 42, W - 2 * pad - 28, 18, 11);
      ui.text('推开可得：' + d.reward, pad + 14, yy + 82, 10, ui.colors.gold);
      ui.button(opened ? '再看一眼' : '推开这扇门', W - pad - 104, yy + 62, 88, 30,
        opened ? function () { note(d.story, 3200); } : function () { doProbe(d.id); },
        { size: 11, fill: opened ? ui.colors.panel2 : ui.colors.gold, color: opened ? ui.colors.text : '#1a1200' });
    })(core.PROBE_DOORS[i], i);
  }
  ui.button('返回夜市', W / 2 - 90, H - 70, 180, 44, goHome, { fill: ui.colors.panel2 });
}

function renderPrep(pad, top) {
  var stall = core.STALLS[save.scene.stall];
  var g = core.GOODS[save.scene.shelf];
  ui.text('今晚，去哪儿摆？', pad, top + 8, 19, ui.colors.text, 'left', true);
  var _emo = core.emotionState(save);
  ui.text(_emo.em + ' ' + _emo.name, W - pad, top + 10, 11, ui.colors.sub, 'right');
  ui.text('租金 ' + stall.rent + ' · 客流 ' + stall.flow + ' · 口碑 ' + save.shared.rep.toFixed(1) + ' · 第' + save.scene.day + '天', pad, top + 34, 12, ui.colors.sub);

  ui.text('① 选摊位', pad, top + 58, 14, ui.colors.gold, 'left', true);
  for (var i = 0; i < core.STALLS.length; i++) {
    var s = core.STALLS[i], sel = i === save.scene.stall;
    var locked = save.shared.totalRevenue < s.unlock;
    (function (idx, st, lk) {
      ui.button(st.name + '  租' + st.rent + (lk ? '  🔒营收' + st.unlock : ''),
        pad, top + 78 + idx * 36, W - 2 * pad, 32,
        lk ? null : function () { save.scene.stall = idx; core.saveSave(save); },
        { fill: sel ? ui.colors.gold : ui.colors.panel2, color: sel ? '#1a1200' : ui.colors.text, disabled: lk, size: 12 });
    })(i, s, locked);
  }

  var gy = top + 78 + core.STALLS.length * 36 + 10;
  ui.text('② 卖什么（口碑越高火候越稳）', pad, gy, 13, ui.colors.gold, 'left', true);
  var keys = Object.keys(core.GOODS);
  var cw = (W - 2 * pad - 8) / 2;
  for (var j = 0; j < keys.length; j++) {
    var k = keys[j], good = core.GOODS[k], gsel = k === save.scene.shelf;
    var glock = !core.isGoodUnlocked(save, k);
    (function (key, gd, isSel, lock, col, row) {
      ui.button(gd.name + ' ' + gd.cost + '→' + gd.price + (lock ? ' 🔒' + gd.unlock : ''),
        pad + col * (cw + 8), gy + 20 + row * 34, cw, 30,
        lock ? null : function () { save.scene.shelf = key; core.saveSave(save); },
        { fill: isSel ? ui.colors.gold : ui.colors.panel2, color: isSel ? '#1a1200' : ui.colors.text, disabled: lock, size: 11 });
    })(k, good, gsel, glock, j % 2, Math.floor(j / 2));
  }

  var sy = gy + 20 + 6 * 34 + 8;
  var have = core.stockQty(save, save.scene.shelf);
  ui.text('③ 备货（当前 ' + have + ' 份）', pad, sy, 14, ui.colors.gold, 'left', true);
  ui.button('进货3份 -' + (g.cost * 3), pad, sy + 20, (W - 2 * pad - 12) / 2, 42,
    function () { if (core.addStock(save, save.scene.shelf, 3)) { core.saveSave(save); note('进货 3 份'); } else note('钱不够或商品未解锁'); },
    { size: 14, fill: ui.colors.panel2 });
  ui.button('开门营业 · 租' + stall.rent, pad + (W - 2 * pad - 12) / 2 + 12, sy + 20, (W - 2 * pad - 12) / 2, 42,
    startBusiness, { size: 14, fill: ui.colors.green, color: '#08210f' });

  core.ensureDayState(save);
  var taskText = core.TASKS.map(function (t) {
    return t.em + Math.min(core.taskProgress(save, t.id), t.goal) + '/' + t.goal;
  }).join(' ');
  ui.text('今日任务 ' + taskText + (save.shared.taskClaimed ? ' ✓已领' : ''), pad + 2, sy + 70, 10, save.shared.taskClaimed ? ui.colors.green : ui.colors.sub);

  var bw = (W - 2 * pad - 24) / 3, step = 36, oy = sy + 86;
  ui.button('💼 零工+25', pad, oy, bw, 32, doOddJob, { size: 10 });
  ui.button('🗑️ 回收站', pad + bw + 12, oy, bw, 32, doJunk, { size: 10 });
  ui.button('🎁 救急+80', pad + (bw + 12) * 2, oy, bw, 32, doRelief, { size: 10 });

  ui.button('🤝 借本+60', pad, oy + step, bw, 32, doLoan, { size: 10 });
  ui.button('📦 预售+40', pad + bw + 12, oy + step, bw, 32, doDeposit, { size: 10 });
  ui.button('🎯 清单奖励', pad + (bw + 12) * 2, oy + step, bw, 32, claimLifeNow, { size: 10 });

  var active = core.activePartners(save);
  for (var p = 0; p < core.PARTNER_TIERS.length; p++) {
    var def = core.PARTNER_TIERS[p];
    var has = active.some(function (x) { return x.type === def.id; });
    var unlocked = core.partnerUnlocked(save, def.id);
    var label = has ? (def.em + def.name + ' 已搭伙') : (unlocked ? (def.em + def.name + ' +' + def.invest) : (def.em + def.name + ' 未开'));
    ui.button(label, pad + p * (bw + 12), oy + step * 2, bw, 32,
      unlocked ? function (id) { return function () { doPartner(id); }; }(def.id) : null,
      { size: 9, disabled: !unlocked, fill: unlocked ? ui.colors.panel2 : '#2a2c3a' });
  }

  ui.button('😴 歇业', pad, oy + step * 3, bw, 32, doSkipDay, { size: 10 });
  ui.button('🏠 首页', pad + bw + 12, oy + step * 3, bw, 32, goHome, { size: 10 });
  ui.button('🏙️ 小城', pad + (bw + 12) * 2, oy + step * 3, bw, 32, function () { openSub('city'); }, { size: 10 });
}

function renderPlay(pad, top) {
  var g = core.GOODS[save.scene.shelf];
  ui.text('营业中 · 剩余 ' + Math.ceil(stats.timeLeft) + 's', pad, top + 10, 18, ui.colors.gold, 'left', true);
  ui.text('流水 +' + stats.gross + ' · 卖出 ' + stats.sold + ' · 连击×' + stats.combo, W - pad, top + 10, 13, ui.colors.text, 'right');
  ui.text(stats.streetText, pad, top + 34, 12, stats.trafficBonus >= 0 ? ui.colors.green : ui.colors.red);
  var playStage = core.stallStage(save, stats && stats.gross || 0);
  ui.text(playStage.em + ' 首摊 ' + playStage.level + '/10 ' + playStage.name + ' · ' + playStage.tip, pad, top + 54, 11, ui.colors.gold);
  var guideTutorial = !!(stats.micro && !core.ensureBlast(save).tutorialDone);
  if (guideTutorial) ui.text('新手三步：①点发光顾客 ②火候点3次 ③收钱看升级', W / 2, top + 70, 11, ui.colors.text, 'center', true);

  var stallY = H - 220;
  ui.rect(W / 2 - 90, stallY, 180, 70, 14, ui.colors.panel2);
  ui.text('🍳 我的摊位', W / 2, stallY + 24, 15, ui.colors.gold, 'center', true);
  ui.text(g.name + ' · 剩 ' + core.stockQty(save, save.scene.shelf) + ' 份', W / 2, stallY + 50, 13, ui.colors.text, 'center');

  ui.text('排队 ' + customers.length + ' 人 · 点顾客 · 金币开摊 / 成长不清零', pad, stallY - 30, 12, ui.colors.sub);
  for (var i = 0; i < customers.length; i++) {
    var c = customers[i];
    var cx = pad + 12 + i * ((W - 2 * pad - 24) / 4);
    var cy = stallY - 110;
    var pct = core.customerPatiencePct(c, Date.now());
    var face = c.rare ? c.rare.em : (c.regular ? c.regular.em : '🧍');
    var want = c.want && core.GOODS[c.want] ? core.GOODS[c.want].emoji : '想买';
    if (guideTutorial && i === 0) {
      var halo = (0.28 + 0.22 * (0.5 + 0.5 * Math.sin(Date.now() / 220))).toFixed(2);
      ui.rect(cx - 5, cy - 5, 70, 86, 13, 'rgba(255,207,92,' + halo + ')');
    }
    ui.rect(cx, cy, 60, 76, 10, c.rare ? '#5a4524' : ui.colors.panel);
    ui.text(face, cx + 30, cy + 24, 25, ui.colors.text, 'center');
    ui.text(want, cx + 30, cy + 48, 11, c.rare ? ui.colors.gold : ui.colors.sub, 'center');
    ui.bar(cx + 6, cy + 62, 48, 6, pct, pct < 30 ? ui.colors.red : ui.colors.green);
    (function (cc) { ui.button('', cx, cy, 60, 76, function () { openCook(cc); }, { fill: '#ffffff01' }); })(c);
  }

  var e = stats.errandTask;
  var elabel = e ? ('🤝 ' + e.def.from + ' ' + e.progress + '/' + e.def.need) : '🤝 邻摊委托等待中';
  ui.button(elabel, pad, H - 142, W - 2 * pad, 40,
    e ? function () { var r = core.doErrand(save, e); if (r.done) { stats.errand += r.coin; stats.trafficBonus += r.traffic; stats.errandRep += r.rep; stats.errandTask = null; note(r.from + '：谢啦！+' + r.coin + ' 元'); } } : null,
    { size: 13, disabled: !e, fill: e ? ui.colors.panel2 : '#2a2c3a' });

  var bw3 = (W - 2 * pad - 16) / 3;
  ui.button('📺 打赏+10', pad, H - 90, bw3, 46, watchAdBoost, { size: 11 });
  ui.button('⏱ 续摊30秒', pad + bw3 + 8, H - 90, bw3, 46, function () {
    blastAd('revive_extend', '看一段激励视频，续摊30秒', function () {
      stats.timeLeft += 30;
      note('⏱ 烟火未散，再卖 30 秒');
    });
  }, { size: 11 });
  ui.button('🌙 收摊结算', pad + (bw3 + 8) * 2, H - 90, bw3, 46, endBusiness, { size: 13, fill: ui.colors.gold, color: '#1a1200' });
}

function renderCook(pad) {
  ui.rect(0, 0, W, H, 0, '#000000aa');
  ui.rect(pad, H / 2 - 150, W - 2 * pad, 300, 16, ui.colors.panel);
  // P1 三段连打：标题随段变化 + 三段判定点
  var stageName = COOK_STAGES[Math.min(2, cook.stage || 0)];
  ui.text('🔥 ' + stageName + '！连打三段定火候', W / 2, H / 2 - 118, 19, ui.colors.gold, 'center', true);
  var step = Math.min(3, (cook.stage || 0) + 1);
  var dots = '';
  for (var s = 0; s < 3; s++) {
    var h = cook.hits[s];
    dots += (h ? (h.perfect ? '🟡' : (h.quality === 'fail' ? '🔴' : '🟢')) : (s === cook.stage ? '⭕' : '⚪')) + ' ';
  }
  ui.text('第' + step + '/3段  ' + dots + (cook.firstShift ? ' · 首日宽金区' : ''), W / 2, H / 2 - 88, 14, ui.colors.text, 'center');
  // 第二批：火候条按 judgeCook 同一容差绘制，宽窄一眼看懂
  var bx = pad + 20, bw = W - 2 * pad - 40, by = H / 2 - 46;
  var rep = Number(save.shared.rep) || 3;
  var tol = cookTolerancePts();
  var gLo = Math.max(0, (rep >= 4 ? 35 : (rep < 2.5 ? 41 : 38)) - tol);
  var gHi = Math.min(100, (rep >= 4 ? 65 : (rep < 2.5 ? 59 : 62)) + tol);
  var pLo = Math.max(0, (rep >= 4 ? 46 : 47) - tol);
  var pHi = Math.min(100, (rep >= 4 ? 54 : 53) + tol);
  ui.rect(bx, by, bw, 30, 8, '#00000066');
  ui.rect(bx + bw * gLo / 100, by, bw * (gHi - gLo) / 100, 30, 4, '#3a8f5f');
  ui.rect(bx + bw * pLo / 100, by, bw * (pHi - pLo) / 100, 30, 4, ui.colors.gold);
  var px = bx + bw * cook.pos / 100;
  ui.rect(px - 2, by - 8, 4, 46, 2, '#ffffff');
  ui.text('绿区成功 · 金区完美 · 三连金=锅气冲天×3', W / 2, by + 58, 13, ui.colors.sub, 'center');
  var cr = core.craftRank(save);
  ui.text('🧑‍🍳 ' + cr.name + ' · ' + cr.sub, W / 2, by + 80, 12, ui.colors.gold, 'center');
  if (stats.micro && !core.ensureBlast(save).tutorialDone) {
    var cookHalo = (0.26 + 0.24 * (0.5 + 0.5 * Math.sin(Date.now() / 200))).toFixed(2);
    ui.rect(W / 2 - 108, H / 2 + 78, 216, 68, 18, 'rgba(255,207,92,' + cookHalo + ')');
  }
  ui.button(stageName + '！(' + Math.min(3, (cook.stage || 0) + 1) + '/3)', W / 2 - 100, H / 2 + 86, 200, 52, doCook, { fill: ui.colors.gold, color: '#1a1200', size: 20 });
}

function renderResult(pad, top) {
  var r = resultData;
  ui.text(r.profit >= 0 ? '🌙 今晚赚回来了！' : '😢 今晚没赚回来，明天再战', W / 2, top + 30, 20, r.profit >= 0 ? ui.colors.gold : ui.colors.red, 'center', true);
  ui.text('🪙 本晚净利 ' + (r.profit >= 0 ? '+' : '') + r.profit + ' 元', W / 2, top + 64, 26, ui.colors.text, 'center', true);
  var y = top + 110;
  var lines = [
    '营业收入 +' + r.gross, '摊位租金 -' + r.rent, '食材核销 -' + r.foodCost,
    '生存恒成本 -' + (r.fixedCost || 6),
    '环境波动 ' + (r.environment >= 0 ? '+' : '') + Math.round((r.environment || 0) * 100) + '%（努力可控，环境不可控）',
    '打赏 +' + r.tips, '卖出 ' + r.sold + ' 份 · 完美 ' + r.perfect + ' 次 · 走人 ' + r.lost + ' 位',
    '过期清仓 ' + r.expired + ' 份 · 今夜真实案例 ' + (r.humanEvents || []).length + ' 件'
  ];
  lines.forEach(function (t) { ui.text(t, pad + 10, y, 15, ui.colors.sub); y += 28; });
  if (r.chefVerdict) { ui.wrap('👨‍🍳 ' + r.chefVerdict, pad + 10, y, W - 2 * pad - 20, 16, 12, '#5ec8e8'); y += 34; }
  var wk = core.wokKing(save);
  if (wk.unlocked) { ui.wrap('🏆 ' + wk.name + ' · ' + wk.sub, pad + 10, y, W - 2 * pad - 20, 16, 12, ui.colors.gold); y += 34; }
  ui.text('口碑 ' + r.repBefore.toFixed(1) + ' → ' + save.shared.rep.toFixed(1) + '（' + (r.repDelta >= 0 ? '+' : '') + r.repDelta + '）',
    pad + 10, y, 14, r.repDelta >= 0 ? ui.colors.green : ui.colors.red); y += 28;
  if (r.partnerNotes.length) { ui.text('搭伙分成：' + r.partnerNotes.join('、'), pad + 10, y, 12, ui.colors.gold); y += 26; }
  if (r.life.gained > 0) { ui.text('人生清单奖励 +' + r.life.gained + ' 元', pad + 10, y, 13, ui.colors.green); y += 26; }
  if (r.taskReward > 0) { ui.text('每日任务全完成 +' + r.taskReward + ' 元', pad + 10, y, 13, ui.colors.green); y += 26; }
  if (r.debtPaid > 0) { ui.text('自动还借款 ' + r.debtPaid + ' 元', pad + 10, y, 13, ui.colors.sub); y += 26; }
  if (r.mysteryUnlocked) { ui.text('🔮 匣中往事：' + core.MYSTERY_STORY[r.mysteryStage].title, pad + 10, y, 13, ui.colors.gold); y += 26; }
  if (r.runStreak != null) { ui.text('🔥 连续盈利 ' + r.runStreak + '/3 · 满3晚黄金夜客流 +5%', pad + 10, y, 12, r.runStreak >= 3 ? ui.colors.gold : ui.colors.sub); y += 24; }
  if (r.nearMiss) { ui.text('差一点：只差 ' + r.nearMiss.gap + ' 元就够今晚目标 ' + r.nearMiss.goal + ' · 老巷三扇门正等你推开', pad + 10, y, 13, ui.colors.red, 'left', true); y += 26; }
  if (r.firstNightRelief) { ui.text((r.reliefDay === 1 ? '🎁 开张红包：街坊补 +' : '🌱 新手保底：街坊补 +') + r.firstNightRelief + ' 元 · 稳住，明晚更好', pad + 10, y, 13, ui.colors.green, 'left', true); y += 26; }
  if (r.tierGain && r.tierGain.gained > 0) { ui.text('🎊 层级突破奖励 +' + r.tierGain.gained + ' 元 · ' + r.tier.em + r.tier.name, pad + 10, y, 13, ui.colors.gold); y += 26; }
  if (r.record && (r.record.combo || r.record.profit)) { ui.text('⚡ 打破了自己的纪录！', pad + 10, y, 13, ui.colors.gold); y += 26; }
  // v10 补漏：失败反转故事标题内联到结算页，不用三级跳转就能读到
  if (r.review && r.review.title) {
    ui.text('📖 ' + r.review.title, pad + 10, y, 12, ui.colors.gold, 'left', true); y += 22;
    if (r.review.verdict) { ui.text(r.review.verdict, pad + 10, y, 12, '#5ec8e8', 'left', true); y += 22; }
  }
  var bs = core.ensureBlast(save);
  if (y < H - 250) {
    ui.text('🔊 ' + core.laneEcho(save), pad + 10, y, 11, ui.colors.gold); y += 20;
    ui.text('📊 本机夜市榜：' + core.blastRankText(bs), pad + 10, y, 11, ui.colors.gold); y += 22;
    ui.text('邀请口令 ' + bs.invite + ' · 分享不奖励', pad + 10, y, 11, ui.colors.sub); y += 22;
    if (r.blastBonus) { ui.text('🎖 入行纪念勋章 +' + r.blastBonus + ' 金币', pad + 10, y, 11, ui.colors.green); y += 22; }
  }
  ui.button('🎬 收益翻倍（自愿）', W / 2 - 150, H - 224, 146, 34, function () {
    blastAd('double_settle', '看一段激励视频，本晚净利翻倍', function () {
      var p = Math.max(0, r.profit);
      save.shared.coins += p;
      core.saveSave(save);
      note('🔥 净利翻倍 +' + p + ' 元');
    });
  }, { size: 11, disabled: r.profit <= 0 });
  ui.button('🍡 小吃试看（自愿）', W / 2 + 4, H - 224, 146, 34, blastSkinTrial, { size: 11 });
  ui.button('🔮 今夜线索到手，去老巷看看', W / 2 - 130, H - 168, 260, 44, openProbe, { fill: ui.colors.panel2, size: 14 });
  ui.button('🖼 生成9:16战绩海报', W / 2 - 130, H - 116, 260, 44, openPosterCard, { fill: ui.colors.panel2, size: 14 });
  ui.button('📖 查看收摊复盘 →', W / 2 - 110, H - 62, 220, 48, function () { scene = 'review'; }, { fill: ui.colors.gold, color: '#1a1200', size: 18 });
}
var resultData = null;

// ---------- 人间纪实版：收摊复盘（两屏） ----------
function openReview() { if (resultData) scene = 'review'; }
function reviewNext() { scene = 'review2'; }
function renderReview(pad, top) {
  subHead('📖 收摊复盘 · 人间纪实', pad, top);
  var v = resultData && resultData.review;
  if (!v) { ui.wrap('还没有复盘。先做完今晚的生意吧。', pad, top + 70, W - 2 * pad, 24, 14); return; }
  var y = top + 50;
  ui.text(v.title, W / 2, y, 17, ui.colors.gold, 'center', true); y += 28;
  ui.wrap(v.summary, pad + 4, y, W - 2 * pad - 8, 18, 11); y += 76;
  ui.text('经营账本', pad + 4, y, 13, ui.colors.gold, 'left', true); y += 20;
  v.rows.forEach(function (row) {
    ui.text(row.k, pad + 6, y, 11, ui.colors.sub);
    ui.text(row.v, W - pad - 6, y, 11, ui.colors.text, 'right'); y += 20;
  });
  y += 6;
  ui.text('今日短板', pad + 4, y, 13, ui.colors.gold, 'left', true); y += 18;
  v.short.forEach(function (s) { ui.wrap('· ' + s, pad + 6, y, W - 2 * pad - 12, 17, 10); y += 17; });
  ui.button('继续：成长与人间篇章 →', W / 2 - 116, H - 92, 232, 48, reviewNext, { fill: ui.colors.gold, color: '#1a1200', size: 16 });
}
function renderReview2(pad, top) {
  subHead('📖 复盘 · 成长与人间', pad, top);
  var v = resultData && resultData.review;
  if (!v) { backSub(); return; }
  var y = top + 50;
  var g = v.growth || core.growthSnapshot(save), emo = core.emotionState(save);
  ui.text('🌱 隐性成长（永不清零）', pad + 4, y, 14, ui.colors.gold, 'left', true); y += 22;
  ui.text('经验 ' + g.experience + '   手艺 ' + g.craft + '   共情 ' + g.empathy + '   抗压 ' + g.resilience + '   格局 ' + g.perspective + '   合计 ' + g.total, pad + 6, y, 12, ui.colors.text); y += 26;
  ui.text(emo.em + ' 当前心境：' + emo.name + ' · 复盘让坚持沉淀为能力', pad + 6, y, 11, ui.colors.sub); y += 24;
  var lv = v.lifeView || {}, kb = v.kindBalance || {};
  ui.text('🧭 人间阅历：' + (lv.days || 0) + ' 天 · ' + (lv.events || 0) + ' 件 · 熟客 ' + (lv.stories || 0) + ' 段', pad + 6, y, 11, ui.colors.sub); y += 20;
  ui.text('⚖️ 善恶平衡：善意 ' + (kb.good || 0) + ' · 现实 ' + (kb.bad || 0) + ' · 环境 ' + (kb.gov || 0), pad + 6, y, 11, ui.colors.sub); y += 26;
  var buffs = resultData.buffs || [];
  if (buffs.length) {
    ui.text('🎗️ 状态', pad + 4, y, 13, ui.colors.gold, 'left', true); y += 18;
    buffs.forEach(function (b) { ui.text(b.em + ' ' + b.name + '：' + b.effect, pad + 6, y, 11, ui.colors.sub); y += 18; });
  }
  y += 4;
  ui.text('🌙 今夜人间（真实冷暖）', pad + 4, y, 13, ui.colors.gold, 'left', true); y += 18;
  (v.events || []).forEach(function (e) {
    ui.wrap(e.em + ' ' + e.title + ' · ' + e.review, pad + 6, y, W - 2 * pad - 12, 16, 10); y += 34;
  });
  ui.button('😴 迎接明天 →', W / 2 - 110, H - 92, 220, 48, function () { scene = 'prep'; }, { fill: ui.colors.gold, color: '#1a1200', size: 17 });
}

// ---------- 人间纪实版：成长档案 · 创业图鉴 ----------
function renderArchive(pad, top) {
  subHead('📖 行商年鉴 · 创业图鉴', pad, top);
  var g = core.growthSnapshot(save), emo = core.emotionState(save);
  var y = top + 50;
  var lv = save.shared.lifeView || {}, kb = save.shared.kindBalance || {};
  ui.rect(pad, y, W - 2 * pad, 104, 12, ui.colors.panel2);
  ui.text('经验 ' + g.experience + ' · 手艺 ' + g.craft + ' · 共情 ' + g.empathy + ' · 抗压 ' + g.resilience + ' · 格局 ' + g.perspective, W / 2, y + 20, 12, ui.colors.gold, 'center', true);
  ui.text('隐性成长合计 ' + g.total + ' · ' + emo.em + ' ' + emo.name, W / 2, y + 44, 12, ui.colors.text, 'center');
  ui.text('人间阅历 ' + (lv.days || 0) + ' 天 · ' + (lv.events || 0) + ' 件 · 熟客 ' + (lv.stories || 0) + ' 段', W / 2, y + 66, 11, ui.colors.sub, 'center');
  ui.text('善恶平衡 善意' + (kb.good || 0) + ' / 现实' + (kb.bad || 0) + ' / 环境' + (kb.gov || 0), W / 2, y + 86, 11, ui.colors.sub, 'center');
  y += 116;
  ui.text('熟客故事 · 创业图鉴', pad + 4, y, 13, ui.colors.gold, 'left', true); y += 18;
  var met = save.shared.totalCustomers || 0;
  (core.REGULAR_STORIES || []).forEach(function (s, i) {
    var unlocked = met >= i * 12;
    ui.rect(pad, y, W - 2 * pad, 40, 8, unlocked ? ui.colors.panel2 : '#242636');
    ui.text((unlocked ? s.em : '🔒') + ' ' + s.name + ' · ' + s.buff, pad + 8, y + 12, 11, unlocked ? ui.colors.text : '#6a6c80', 'left', true);
    if (unlocked) ui.text(s.story, pad + 8, y + 28, 9, ui.colors.sub);
    y += 44;
  });
  ui.button('返回首页', W / 2 - 90, H - 70, 180, 44, goHome, { fill: ui.colors.panel2 });
}

// ---------- P2：街坊图鉴（人物/偏好/故事/轻度拜访，纯本地只读不奖励） ----------
function renderNeighbors(pad, top) {
  subHead('💌 街坊图鉴 · 城角的人', pad, top);
  var y = top + 54, met = save.shared.totalCustomers || 0;
  ui.text('见过 ' + met + ' 位客人 · 熟客好感留在羁绊里，故事随经营解锁', pad, y, 12, ui.colors.sub);
  y += 24;
  (core.REGULARS || []).forEach(function (r, i) {
    var trust = (save.shared.bonds && save.shared.bonds[r.id]) || 0;
    var yy = y + i * 54;
    ui.rect(pad, yy, W - 2 * pad, 48, 10, trust > 0 ? ui.colors.panel2 : '#242636');
    ui.text(r.em + ' ' + r.name + (trust > 0 ? ' · 好感 ' + trust : ' · 未熟识'), pad + 10, yy + 9, 12, trust > 0 ? ui.colors.gold : '#6a6c80', 'left', true);
    var fav = r.fav && core.GOODS[r.fav] ? core.GOODS[r.fav].name : '家常口味';
    ui.text('偏爱 ' + fav + ' · ' + (r.lines && r.lines[0] ? r.lines[0] : '来摊上聊聊'), pad + 10, yy + 27, 10, ui.colors.sub);
  });
  y += (core.REGULARS || []).length * 54 + 8;
  ui.text('街坊小传（随经营逐页解锁）', pad, y, 12, ui.colors.gold, 'left', true); y += 20;
  (core.REGULAR_STORIES || []).forEach(function (s, i) {
    var unlocked = met >= i * 12;
    var yy = y + i * 40;
    ui.rect(pad, yy, W - 2 * pad, 34, 8, unlocked ? ui.colors.panel2 : '#242636');
    ui.text((unlocked ? s.em : '🔒') + ' ' + s.name + ' · ' + s.buff, pad + 8, yy + 8, 11, unlocked ? ui.colors.text : '#6a6c80', 'left', true);
  });
  var by = H - 70;
  ui.button('📤 串个门 · 复制邀请口令', pad, by, (W - 2 * pad - 12) / 2, 44, blastCopyInvite, { size: 12 });
  ui.button('‹ 返回', pad + (W - 2 * pad - 12) / 2 + 12, by, (W - 2 * pad - 12) / 2, 44, backSub, { size: 12, fill: ui.colors.panel2 });
}

// ---------- 通用：子页标题 + 返回 ----------
function subHead(title, pad, top) {
  ui.button('‹ 返回', pad, top - 2, 90, 34, backSub, { size: 13, fill: ui.colors.panel2 });
  ui.text(title, W / 2, top + 14, 19, ui.colors.gold, 'center', true);
}

function renderCity(pad, top) {
  subHead('🏙️ 小城创业', pad, top);
  var y = top + 54;
  if (!core.cityUnlocked(save)) {
    ui.wrap('把夜市挣下的钱，慢慢盘成一间小店。开张后每天都能收到租金，是长线的被动收入。', pad, y, W - 2 * pad, 22, 13);
    ui.button('🏪 开张小城创业（累计营收≥300）', pad, y + 70, W - 2 * pad, 50,
      function () { doUnlockCity(); }, { size: 15, fill: ui.colors.gold, color: '#1a1200' });
    ui.text('当前累计营收 ' + Math.round(save.shared.totalRevenue) + ' / 300', W / 2, y + 140, 13, ui.colors.sub, 'center');
    return;
  }
  var lv = core.cityLevel(save);
  ui.text('你的产业：' + lv.em + ' ' + lv.name, pad, y, 17, ui.colors.text, 'left', true);
  ui.text('每日租金 +' + lv.income + ' 元 · 累计收租 ' + Math.round(save.shared.cityIncome) + ' 元', pad, y + 30, 13, ui.colors.gold);
  ui.wrap('随着累计营收增长，产业会自动升级：街边小肆(300) → 小城连锁铺(900)。每天来收一次租即可。', pad, y + 60, W - 2 * pad, 22, 12);
  var got = save.shared.cityDay === todayKey();
  ui.button(got ? '✅ 今天已收租，明天再来' : '💰 收取今日租金 +' + lv.income, pad, y + 130, W - 2 * pad, 52,
    got ? null : doCollectCity, { size: 17, fill: got ? '#2a2c3a' : ui.colors.green, color: got ? '#6a6c80' : '#08210f', disabled: got });
}

function renderCodex(pad, top) {
  subHead('🍢 小吃图鉴', pad, top);
  var list = core.codexGoods(save);
  ui.text('已解锁 ' + list.filter(function (g) { return g.unlocked; }).length + ' / ' + list.length + ' 种', pad, top + 48, 13, ui.colors.sub);
  var y = top + 74;
  for (var i = 0; i < list.length; i++) {
    var g = list[i], col = i % 2, row = Math.floor(i / 2);
    var x = pad + col * ((W - 2 * pad - 10) / 2 + 10);
    var yy = y + row * 46;
    ui.rect(x, yy, (W - 2 * pad - 10) / 2, 40, 10, g.unlocked ? ui.colors.panel2 : '#242636');
    ui.text(g.em + ' ' + g.name, x + 10, yy + 14, 12, g.unlocked ? ui.colors.text : '#6a6c80', 'left', true);
    ui.text(g.unlocked ? ('售 ' + g.price) : ('🔒营收' + g.unlock), x + 10, yy + 30, 10, g.unlocked ? ui.colors.gold : ui.colors.sub);
  }
}

function renderAlbum(pad, top) {
  subHead('🏆 成就图鉴', pad, top);
  var st = core.achStats(save);
  ui.text('已完成 ' + st.done + ' / ' + st.total, pad, top + 48, 13, ui.colors.sub);
  var y = top + 72;
  core.ACHIEVEMENTS.forEach(function (a, i) {
    var done = core.achDone(save, a.id);
    var claimed = save.shared.achClaimed.indexOf(a.id) >= 0;
    var yy = y + i * 48;
    ui.rect(pad, yy, W - 2 * pad, 42, 10, done ? ui.colors.panel2 : '#242636');
    ui.text(a.em + ' ' + a.name + (claimed ? ' ✓' : ''), pad + 10, yy + 14, 13, done ? ui.colors.gold : '#6a6c80', 'left', true);
    ui.text(a.desc + ' · 奖励' + a.rw, pad + 10, yy + 31, 10, ui.colors.sub);
  });
  var by = H - 70;
  ui.button('领取已完成成就', pad, by, (W - 2 * pad - 12) / 2, 46, doClaimAch, { size: 14, fill: ui.colors.gold, color: '#1a1200' });
  ui.button('返回首页', pad + (W - 2 * pad - 12) / 2 + 12, by, (W - 2 * pad - 12) / 2, 46, goHome, { size: 14 });
}

function renderDaily(pad, top) {
  subHead('📊 经营日报', pad, top);
  var h = save.shared.history || [];
  if (!h.length) { ui.wrap('还没有日报。收摊结算后，每晚的经营记录会出现在这里。', pad, top + 70, W - 2 * pad, 24, 14); return; }
  ui.text('最近 ' + h.length + ' 晚 · 每晚净利', pad, top + 50, 13, ui.colors.sub);
  var maxAbs = 1;
  h.forEach(function (r) { maxAbs = Math.max(maxAbs, Math.abs(r.profit)); });
  var y = top + 76, rowH = 34;
  var shown = h.slice(-12);
  shown.forEach(function (r, i) {
    var yy = y + i * rowH;
    ui.text('第' + r.day + '天', pad, yy + 8, 11, ui.colors.sub);
    var barX = pad + 46, barW = W - 2 * pad - 46 - 52;
    ui.rect(barX, yy, barW, 16, 8, '#00000044');
    var w = Math.max(3, barW * Math.abs(r.profit) / maxAbs);
    ui.rect(barX, yy, w, 16, 8, r.profit >= 0 ? ui.colors.green : ui.colors.red);
    ui.text((r.profit >= 0 ? '+' : '') + r.profit, W - pad, yy + 8, 12, r.profit >= 0 ? ui.colors.green : ui.colors.red, 'right');
  });
  var last = h[h.length - 1];
  ui.text('最近一晚：卖出' + last.sold + ' 份 · 完美' + last.perfect + ' 次 · 口碑' + last.rep.toFixed(1), pad, H - 54, 12, ui.colors.gold);
}

function renderSkin(pad, top) {
  subHead('🎨 夜市皮肤', pad, top);
  ui.text('换装只改外观，并带来少量客流/小费加成 · 无任何付费', pad, top + 48, 12, ui.colors.sub);
  core.SKINS.forEach(function (s, i) {
    var active = save.shared.activeSkin === s.id;
    var owned = core.skinUnlocked(save, s.id);
    var yy = top + 74 + i * 76;
    ui.rect(pad, yy, W - 2 * pad, 66, 12, active ? ui.colors.panel2 : '#202238');
    ui.rect(pad + 8, yy + 10, 44, 44, 8, s.bg);
    ui.text(s.em, pad + 30, yy + 32, 22, s.accent, 'center');
    ui.text(s.name + (active ? ' · 使用中' : ''), pad + 62, yy + 22, 14, active ? ui.colors.gold : ui.colors.text, 'left', true);
    ui.text(owned ? ('客流+' + (s.flow || 0) + ' 小费+' + (s.tip || 0)) : ('解锁：' + s.need), pad + 62, yy + 44, 11, ui.colors.sub);
    ui.button(active ? '已启用' : (owned ? '启用' : '解锁'), W - pad - 86, yy + 18, 74, 30,
      function () { doSetSkin(s.id); }, { size: 12, fill: active ? '#3a3f6b' : ui.colors.gold, color: active ? ui.colors.text : '#1a1200', disabled: active });
  });
}

function renderCloud(pad, top) {
  subHead('☁️ 云存档', pad, top);
  ui.wrap('把进度备份到云端槽位，换设备也能接着玩。当前为本地可跑通版本；上线后在操作卡按步骤接入微信云开发即可切换为真正的云端同步。', pad, top + 48, W - 2 * pad, 22, 12);
  var y = top + 128;
  ui.button('⬆️ 备份当前进度', pad, y, W - 2 * pad, 48, doCloudBackup, { size: 16, fill: ui.colors.green, color: '#08210f' });
  ui.button('⬇️ 从云端恢复', pad, y + 60, (W - 2 * pad - 12) / 2, 46, doCloudRestore, { size: 14, fill: ui.colors.panel2 });
  ui.button('📋 复制存档码', pad + (W - 2 * pad - 12) / 2 + 12, y + 60, (W - 2 * pad - 12) / 2, 46, doCloudCopy, { size: 14, fill: ui.colors.panel2 });
  ui.button('📥 粘贴存档码导入', pad, y + 118, W - 2 * pad, 46, doCloudImport, { size: 14 });
  ui.text(cloudCode ? ('存档码已生成（' + cloudCode.length + ' 字符）') : '尚未生成存档码', W / 2, H - 54, 11, ui.colors.sub, 'center');
}

function renderRank(pad, top) {
  subHead('🏅 好友榜', pad, top);
  var boxY = top + 58;
  var boxH = H - boxY - 72;
  var useWxRank = !!(openDataContext && sharedCanvas && openDataContext.postMessage);

  if (useWxRank) {
    var now = Date.now();
    if (!rankPostedAt || now - rankPostedAt > 1200) {
      rankPostedAt = now;
      try {
        openDataContext.postMessage({
          type: 'renderRank',
          width: W - 2 * pad,
          height: boxH,
          dpr: dpr,
          selfScore: save.shared.totalRevenue || 0,
          selfDay: save.scene.day || 1,
          selfRep: save.shared.rep || 3,
          selfTitle: core.rewardTier(save).name
        });
      } catch (e) { useWxRank = false; }
    }
    if (useWxRank) {
      ui.rect(pad, boxY, W - 2 * pad, boxH, 12, '#12142a');
      try {
        ctx.drawImage(sharedCanvas, pad, boxY, W - 2 * pad, boxH);
        ui.text('微信同玩好友实时榜 · 主游戏不读取好友昵称', W / 2, H - 54, 11, ui.colors.sub, 'center');
        return;
      } catch (e) { useWxRank = false; }
    }
  }

  var lb = core.leaderboard(save);
  ui.text('浏览器预览榜 · 含虚拟对手；微信内自动切换同玩好友榜', pad, top + 48, 11, ui.colors.sub);
  var y = top + 74;
  lb.list.forEach(function (r, i) {
    var yy = y + i * 56;
    ui.rect(pad, yy, W - 2 * pad, 48, 10, r.me ? '#3a3f6b' : ui.colors.panel2);
    ui.text('第' + r.rank + '名', pad + 12, yy + 24, 14, r.rank <= 3 ? ui.colors.gold : ui.colors.sub, 'left', true);
    ui.text(r.em + ' ' + r.name + (r.me ? '（我）' : ''), pad + 78, yy + 24, 14, r.me ? ui.colors.gold : ui.colors.text, 'left', true);
    ui.text('营收 ' + r.revenue + ' · 第' + r.day + '天', W - pad - 12, yy + 24, 11, ui.colors.sub, 'right');
  });
  ui.text('我的排名：第 ' + lb.myRank + ' 名', W / 2, H - 54, 14, ui.colors.gold, 'center', true);
}

// ---------- 主循环 ----------
function loop(ts) {
  var dt = Math.min(100, ts - lastTs); lastTs = ts;
  // ② 限时微决策：3 秒未选自动走稳妥项（纯叙事，不惩罚）
  if (blastModal && blastModal.deadline && Date.now() >= blastModal.deadline && blastModal.onTimeout) {
    var to = blastModal.onTimeout;
    try { to(); } catch (e) { blastModal = null; }
  }
  if (blastModal) dt = 0; // 轻决策时冻结营业时钟，给新用户安心选择
  if (scene === 'play' && stats) {
    stats.timeLeft -= dt / 1000;
    var before = customers.length;
    customers = customers.filter(function (c) { return c.deadline > Date.now(); });
    if (customers.length < before) {
      stats.lost += (before - customers.length);
      stats.combo = 0;
    }

    streetTimer += dt;
    if (streetTimer >= 12000) {
      streetTimer = 0;
      var sh = core.rollStreetShift();
      stats.trafficBonus += sh.delta;
      stats.streetText = sh.em + ' ' + sh.text + ' · 客流' + (sh.delta >= 0 ? '+' : '') + sh.delta;
      note(stats.streetText, 1600);
    }

    errandTimer += dt;
    if (stats.errandTask && Date.now() > stats.errandTask.deadline) {
      stats.errandTask = null; errandTimer = 6000; note('邻摊委托超时了，下次再帮');
    } else if (!stats.errandTask && errandTimer >= 9000) {
      errandTimer = 0;
      stats.errandTask = core.startErrand();
      note('邻摊委托：' + stats.errandTask.def.from + ' · ' + stats.errandTask.def.title, 1600);
    }

    // CY3：心境/隐性成长/善恶平衡真实修正客流，与 H5 口径一致
    var flow = Math.max(2, (core.STALLS[save.scene.stall].flow + (stats.trafficBonus || 0) + core.skinFlowBonus(save)) * core.flowModifier(save));
    if (Math.random() < flow / 100000 * dt && customers.length < 4) spawnCustomer();
    if (stats.timeLeft <= 0) endBusiness();
  } else if (scene === 'cook' && cook) {
    cook.pos += cook.dir * cook.speed * dt / 16;
    if (cook.pos >= 100) { cook.pos = 100; cook.dir = -1; }
    if (cook.pos <= 0) { cook.pos = 0; cook.dir = 1; }
  }
  render();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(loop);
}

// ---------- 输入 ----------
function onTouch(x, y) {
  if (posterCard) {
    var posterFn = ui.hitTest(x, y);
    if (posterFn) { posterFn(); beep(600, 0.03); }
    return;
  }
  var fn = ui.hitTest(x, y);
  if (fn) { fn(); beep(600, 0.03); }
}
if (typeof wx !== 'undefined' && wx.onTouchStart) {
  wx.onTouchStart(function (e) {
    var t = e.touches[0]; if (t) onTouch(t.clientX, t.clientY);
  });
} else if (typeof document !== 'undefined') {
  document.addEventListener('pointerdown', function (e) {
    var r = canvas.getBoundingClientRect();
    onTouch((e.clientX - r.left) * (W / r.width), (e.clientY - r.top) * (H / r.height));
  });
}

// 自测/运维只读钩子：不参与业务逻辑，便于静态验收 BLAST 是否已加载
var YESHI_BLAST = {
  version: core.BLAST_VERSION,
  state: function () { return core.ensureBlast(save); },
  track: function (step) { return core.blastTrack(save, step); },
  five: function () { return core.blastFive(save); },
  wokKing: function () { return core.wokKing(save); },
  adClaim: function (slot, reason, grant) { blastAd(slot, reason, grant); }
};
try { if (typeof globalThis !== 'undefined') globalThis.YESHI_BLAST = YESHI_BLAST; } catch (e) {}

requestAnimationFrame(loop);
