// ==UserScript==
// @name         100bcards 自动抽卡助手
// @namespace    https://100bcards.com/
// @version      1.0.1
// @description  自动开包、翻卡、领取市场免费包与宝箱，统计 N/R/SR/SSR/UR 出货（1 in 100 Billion / 1000亿分之一）
// @match        https://100bcards.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/*
 * 用法一（推荐 · Tampermonkey）：装脚本管理器 → 新建脚本 → 粘贴本文件 → 保存，打开 https://100bcards.com 即自动运行。
 * 用法二（控制台）：打开 https://100bcards.com → F12 → Console → 粘贴本文件全部内容 → 回车。
 *
 * 控制：
 *   window.__autoDraw.start()   开始 / 继续
 *   window.__autoDraw.stop()    暂停
 *   window.__autoDraw.stats()   查看统计
 *   也可以点右上角 HUD 的按钮。
 *
 * 配置：修改下方 CONFIG，或在运行前设置 window.__AUTODRAW_CONFIG__ = { ... } 覆盖任意字段。
 *
 * 原理：游戏是纯前端单机（全部逻辑在页面内，存档写 localStorage，键 human-archive-pixel-2，
 * 没有任何服务端接口）。本脚本只做"模拟点击"：开包 → 翻卡 → 领市场免费包 → 开宝箱，
 * 不改存档、不碰随机数，等价于一个不知疲倦的玩家。
 */

(() => {
  'use strict';
  if (window.__autoDraw) { console.log('[自动抽卡] 已在运行'); return; }

  /* ---------------- 配置 ---------------- */
  const CONFIG = Object.assign({
    autoStart: true,           // 加载后自动开始
    startDelayMs: 1500,        // 自动启动前等待（让页面初始化完）
    tickMs: 250,               // 主循环间隔
    intervalAfterOpenMs: 1300, // 点开包后多等一会（撕包约 0.8s + 展示约 0.5s）
    intervalAfterCardMs: 250,  // 翻卡后的间隔
    autoMarket: true,          // 自动领取市场：免费 5 基础包（每 5 分钟）、黄金包、货架免费包
    autoChest: true,           // 自动开启等级宝箱（开出随机卡包）
    autoNamePack: true,        // 自动处理「前世回忆包 / 同名之缘包」的名字输入
    nameList: ['旅行者', '无名氏'], // 名字包依次使用的名字（游戏按名字生成你的"前世/同名"之人）
    mute: true,                // 启动时静音
    maxPacks: 0,               // 最多自动开多少包（按游戏真实开包数计），0 = 不限制
    maxErrors: 20,             // 连续出错多少次后自动停机
    saveKey: 'human-archive-pixel-2', // 游戏存档的 localStorage 键
  }, window.__AUTODRAW_CONFIG__ || {});

  /* ---------------- 工具 ---------------- */
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const num = (el) => {
    if (!el) return null;
    const m = String(el.textContent || '').replace(/,/g, '').match(/-?\d+/);
    return m ? parseInt(m[0], 10) : null;
  };

  const el = {
    get homeView() { return document.getElementById('homeView'); },
    get resultView() { return document.getElementById('resultView'); },
    get marketView() { return document.getElementById('marketView'); },
    get pouch() { return document.getElementById('pouch'); },
    get againButton() { return document.getElementById('againButton'); },
    get homeButton() { return document.getElementById('homeButton'); },
    get marketButton() { return document.getElementById('marketButton'); },
    get pileCount() { return document.getElementById('pileCount'); },
    get stage() { return document.getElementById('stage'); },
    get dialog() { return document.getElementById('dialog'); },
    get levelDialog() { return document.getElementById('levelDialog'); },
    get levelDialogOk() { return document.getElementById('levelDialogOk'); },
    get levelChest() { return document.getElementById('levelChest'); },
    get chestBadge() { return document.getElementById('chestBadge'); },
    get ctaRow() { return $('.cta-row'); },
    get cardStage() { return document.getElementById('cardStage'); },
    get soundButton() { return document.getElementById('soundButton'); },
    get personName() { return document.getElementById('personName'); },
  };

  // 页面就绪信号：renderPile() 会把 "#pileCount" 写成 "×N"，此时事件已全部绑好
  function pageReady() {
    return !!(el.pouch && el.againButton && el.pileCount && /×\s*\d+/.test(el.pileCount.textContent || ''));
  }

  function screenName() {
    if (el.resultView && !el.resultView.hidden) return 'result';
    if (el.marketView && !el.marketView.hidden) return 'market';
    if (el.homeView && !el.homeView.hidden) return 'home';
    return document.body.dataset.screen || 'other'; // binder / trophy
  }

  function packsLeft() {
    const stage = el.stage;
    if (stage && stage.classList.contains('no-packs')) return 0;
    const n = num(el.pileCount);
    return n === null ? 0 : Math.max(0, n);
  }

  /* ---------------- 统计 ---------------- */
  const GRADES = ['N', 'R', 'SR', 'SSR', 'UR'];
  const stats = {
    startedAt: Date.now(),
    packs: 0,        // 真实开包数（游戏内"已开启 N 包"计数的增量）
    clicks: 0,       // 点击开包按钮的次数
    cards: 0,
    byGrade: { N: 0, R: 0, SR: 0, SSR: 0, UR: 0 },
    best: [],
    lastError: null,
    lastCard: null,
  };
  let baseDraws = null; // 启动时游戏已开包数

  // 游戏自己的开包计数（"已开启 N 包"），这是唯一可信的开包数
  function gameDraws() {
    const n = num(document.getElementById('homeCount'));
    return n === null ? null : n;
  }

  function record(card) {
    stats.cards += 1;
    if (stats.byGrade[card.grade] !== undefined) stats.byGrade[card.grade] += 1;
    stats.lastCard = card;
    stats.best.push(card);
    stats.best.sort((a, b) => (b.score || 0) - (a.score || 0));
    if (stats.best.length > 12) stats.best.length = 12;
    const g = card.grade;
    const notable = g === 'UR' || g === 'SSR' || g === 'SR';
    console.log(
      `[${g}] ${card.name}  ${card.origin}  评分 ${card.score}` + (notable ? '  ★' : '')
    );
    hudRefresh();
  }

  /* ---------------- 读卡 ---------------- */
  function readCard() {
    const grade = ($('#personCard .name-grade')?.textContent || '?').trim().toUpperCase();
    const name = (el.personName?.textContent || '?').trim();
    const origin = ($('#personCard .origin')?.textContent || '').replace(/\s+/g, ' ').trim();
    const score = num($('#personCard .card-score')) || 0;
    return { name, grade: GRADES.includes(grade) ? grade : '?', origin, score };
  }

  // 结果页要等揭卡动画（REVEAL_DONE 按稀有度 0.65~7s）结束才能翻页
  function canAdvance() {
    if (screenName() !== 'result') return false;
    const waiting = el.ctaRow && el.ctaRow.classList.contains('waiting');
    const advancing = el.cardStage && el.cardStage.classList.contains('advancing');
    return !waiting && !advancing;
  }

  /* ---------------- 弹窗处理 ---------------- */
  function handleDialogs() {
    const lv = el.levelDialog;
    if (lv && !lv.hidden) {
      const ok = el.levelDialogOk;
      if (ok) { ok.click(); return 'level-up'; }
      return 'level-up-no-btn';
    }
    const dlg = el.dialog;
    if (dlg && dlg.open) {
      const input = document.getElementById('pastInput');
      if (input && CONFIG.autoNamePack) {
        const ok = dlg.querySelector('[data-past]');
        if (ok) {
          const list = CONFIG.nameList && CONFIG.nameList.length ? CONFIG.nameList : ['旅行者'];
          input.value = list[stats.packs % list.length];
          ok.click();
          return 'name-pack';
        }
      }
      try { dlg.close(); } catch { /* ignore */ }
      return 'dialog-closed';
    }
    return null;
  }

  /* ---------------- 市场 ---------------- */
  function claimOneMarketReward() {
    const candidates = $$('#marketView [data-base], #marketView [data-free], #marketView [data-claim]');
    for (const b of candidates) {
      const offer = b.closest('.offer');
      if (b.disabled) continue;
      if (b.classList.contains('taken') || b.classList.contains('locked') || b.classList.contains('claiming')) continue;
      if (offer && (offer.classList.contains('taken') || offer.classList.contains('locked') || offer.classList.contains('claiming'))) continue;
      b.click();
      return true;
    }
    return false;
  }

  /* ---------------- 主循环 ---------------- */
  let running = false;
  let busy = false;
  let errors = 0;
  let lastCardKey = '';
  let marketIdleUntil = 0; // 市场空了之后的冷静期，避免来回弹跳
  let lastAction = 'boot';

  async function step() {
    if (!pageReady()) return;

    if (handleDialogs()) {
      lastAction = 'dialog';
      await sleep(CONFIG.intervalAfterCardMs);
      return;
    }

    const scr = screenName();

    /* --- 结果页：读卡 → 翻下一张 / 下一包 --- */
    if (scr === 'result') {
      if (!canAdvance()) return;
      const card = readCard();
      const key = card.grade + '|' + card.name + '|' + card.score;
      if (card.name !== '?' && key !== lastCardKey) {
        lastCardKey = key;
        record(card);
      }
      const btn = el.againButton;
      if (btn) btn.click();
      lastAction = 'advance';
      await sleep(CONFIG.intervalAfterCardMs);
      return;
    }

    /* --- 市场：领免费包 --- */
    if (scr === 'market') {
      if (claimOneMarketReward()) {
        lastAction = 'claim';
        await sleep(650); // 领取动画
      } else {
        marketIdleUntil = Date.now() + 30000; // 30s 内不再来市场
        el.homeButton && el.homeButton.click();
        lastAction = 'market-empty';
        await sleep(300);
      }
      return;
    }

    /* --- 其他页面（图鉴/奖杯）：回主页 --- */
    if (scr !== 'home') {
      el.homeButton && el.homeButton.click();
      await sleep(300);
      return;
    }

    /* --- 主页 --- */
    // 1) 有宝箱先开宝箱（开出随机卡包）
    const badge = el.chestBadge;
    const chestBusy = el.levelChest && el.levelChest.getAttribute('aria-busy') === 'true';
    if (CONFIG.autoChest && badge && !badge.hidden && !chestBusy) {
      el.levelChest.click();
      lastAction = 'chest';
      await sleep(1300);
      return;
    }

    // 2) 有包 → 开包
    if (packsLeft() > 0) {
      const opened = gameDraws();
      if (opened !== null) {
        if (baseDraws === null) baseDraws = opened;
        stats.packs = opened - baseDraws;
      }
      if (CONFIG.maxPacks > 0 && stats.packs >= CONFIG.maxPacks) {
        stop();
        console.log(`[自动抽卡] 已达到设定上限 ${CONFIG.maxPacks} 包，自动停止`);
        return;
      }
      el.pouch.click();
      stats.clicks += 1;
      lastAction = 'open';
      hudRefresh();
      await sleep(CONFIG.intervalAfterOpenMs);
      return;
    }

    // 3) 没包了 → 去市场领免费包（冷却期内歇着）
    if (CONFIG.autoMarket) {
      if (Date.now() < marketIdleUntil) {
        await sleep(2000);
        return;
      }
      el.marketButton && el.marketButton.click();
      lastAction = 'market';
      await sleep(500);
      return;
    }

    await sleep(5000);
  }

  async function tick() {
    if (!running || busy) return;
    busy = true;
    try {
      await step();
      errors = 0;
    } catch (e) {
      stats.lastError = String((e && e.message) || e);
      errors += 1;
      console.warn('[自动抽卡] 出错：', e);
      if (errors >= CONFIG.maxErrors) {
        stop();
        console.warn(`[自动抽卡] 连续出错 ${errors} 次，已停机`);
      }
      await sleep(1000);
    }
    busy = false;
  }

  /* ---------------- HUD ---------------- */
  let hud = null;
  function hudBuild() {
    if (hud || !document.body) return;
    hud = document.createElement('div');
    hud.id = 'autodraw-hud';
    hud.style.cssText = [
      'position:fixed', 'top:10px', 'right:10px', 'z-index:2147483647',
      'background:rgba(12,12,22,.82)', 'color:#e8ecff', 'font:12px/1.6 system-ui,sans-serif',
      'padding:10px 12px', 'border-radius:10px', 'border:1px solid rgba(140,150,255,.35)',
      'backdrop-filter:blur(6px)', 'min-width:172px', 'user-select:none',
    ].join(';');
    hud.innerHTML = `
      <div style="font-weight:700;letter-spacing:.05em;margin-bottom:6px">自动抽卡 <span data-state style="color:#8f9">运行中</span></div>
      <div data-stats>已开 <b>0</b> 包 · <b>0</b> 张</div>
      <div data-grade style="margin:4px 0 8px;letter-spacing:.04em"></div>
      <div style="display:flex;gap:6px">
        <button data-toggle style="flex:1;cursor:pointer;border:0;border-radius:6px;padding:5px 0;background:#3a2f66;color:#fff">暂停</button>
        <button data-hide style="cursor:pointer;border:0;border-radius:6px;padding:5px 8px;background:#22243a;color:#cfd4ff">隐藏</button>
      </div>`;
    document.body.appendChild(hud);
    hud.querySelector('[data-toggle]').addEventListener('click', () => {
      running ? stop() : start();
    });
    hud.querySelector('[data-hide]').addEventListener('click', () => {
      hud.style.display = 'none';
    });
  }

  function hudRefresh() {
    if (!hud) return;
    const q = (s) => hud.querySelector(s);
    q('[data-stats]').innerHTML = `已开 <b>${stats.packs}</b> 包 · <b>${stats.cards}</b> 张`;
    q('[data-grade]').innerHTML = GRADES.map((g) =>
      `<span style="color:${g === 'UR' ? '#ff6fa5' : g === 'SSR' ? '#f0c95c' : g === 'SR' ? '#b79aff' : g === 'R' ? '#7db1ff' : '#9aa'}">${g} ${stats.byGrade[g]}</span>`
    ).join(' · ');
    const st = q('[data-state]');
    st.textContent = running ? '运行中' : '已暂停';
    st.style.color = running ? '#8f9' : '#f96';
    const btn = q('[data-toggle]');
    if (btn) btn.textContent = running ? '暂停' : '继续';
  }
  /* ---------------- 控制 ---------------- */
  let timer = 0;

  function start() {
    if (running) return;
    if (!pageReady()) { console.warn('[自动抽卡] 页面尚未就绪'); return; }
    running = true;
    errors = 0;
    if (CONFIG.mute && el.soundButton && (el.soundButton.getAttribute('aria-label') || '').includes('关闭')) {
      el.soundButton.click(); // 仅当前有声时点一下静音
    }
    hudBuild();
    hudRefresh();
    console.log('[自动抽卡] 启动', CONFIG);
    timer = setInterval(tick, CONFIG.tickMs);
    tick(); // 立刻跑一轮
  }

  function stop() {
    running = false;
    if (timer) { clearInterval(timer); timer = 0; }
    hudRefresh();
    console.log('[自动抽卡] 已暂停', summary());
  }

  function summary() {
    return {
      packs: stats.packs,
      clicks: stats.clicks,
      cards: stats.cards,
      byGrade: { ...stats.byGrade },
      top: stats.best.slice(0, 5),
      lastCard: stats.lastCard,
    };
  }

  window.__autoDraw = {
    start,
    stop,
    stats: summary,
    config: CONFIG,
    get running() { return running; },
    SAVE_KEY: 'human-archive-pixel-2', // 游戏存档的 localStorage 键（备份存档时用）
  };

  if (CONFIG.autoStart) {
    let tries = 0;
    const boot = setInterval(() => {
      tries += 1;
      if (pageReady() || tries > 60) {
        clearInterval(boot);
        if (pageReady()) setTimeout(start, CONFIG.startDelayMs);
        else console.warn('[自动抽卡] 页面元素未找到，请在 https://100bcards.com 使用');
      }
    }, 500);
  }
})();
