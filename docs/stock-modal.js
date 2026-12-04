/**
 * stock-modal.js — 個股歷史資訊彈窗（Modal）
 *
 * 依賴（CDN，在 index.html 中引入）：
 *   - TradingView Lightweight Charts
 *   - Chart.js
 *
 * 資料來源：api/stock/{stock_id}.json（on-demand fetch）
 * 資料順序：時間正序（最舊在前、最新在後）
 *
 * 支援 Dark/Light theme 切換：
 *   - 監聽 window 'themechange' event → applyOptions / update('none')
 *   - inline style 顏色已改用 Tailwind utility class，由 Tailwind dark: 機制自動處理
 *
 * 自選功能依賴：window.WatchlistStore（由 watchlist-store.js 注入）
 */
window.StockModal = (() => {
  'use strict';

  let currentStockId = null;
  let currentStockData = null;
  let lwcChart = null;
  let lwcCandleSeries = null;
  let lwcVolumeSeries = null;
  let lwcMASeries = {};
  let lwcBBUpper = null;
  let lwcBBLower = null;
  let chartJsInstance = null;
  let chartJsType = null; // 'institutional' | 'margin' | null — 用於 theme toggle 時 rebuild 配色
  let resizeObserver = null;
  let els = {};
  let currentMode = 'ma';
  let lastPriceBar = null;
  let outsideClickHandler = null;
  let watchlistChangeHandler = null;
  let _dropdownOpen = false;

  const MA_WINDOWS = [5, 10, 20, 60, 120, 240];
  const MA_COLORS = { ma5: '#06b0df', ma10: '#fa8beb', ma20: '#8b5cf6', ma60: '#10b981', ma120: '#ff6a07', ma240: '#f42929' };
  const MA_COLORS_LIGHT = { ma5: '#00acfc', ma10: '#de62ce', ma20: '#6d28d9', ma60: '#059669', ma120: '#d95c08', ma240: '#de1d1d' };
  const BB_COLOR = '#a78bfa';
  const BB_COLOR_LIGHT = '#7c3aed';
  const C = { up: 'rgba(239,68,68,0.5)', upBorder: '#ef4444', down: 'rgba(16,185,129,0.5)', downBorder: '#10b981', foreign: '#3b82f6', trust: '#10b981', prop: '#f59e0b' };

  // ── Theme color configs for Lightweight Charts & Chart.js ──
  const LWC_THEME = {
    dark: {
      bg: '#020617', text: '#94a3b8', grid: '#1e293b',
      crosshairLine: '#334155', crosshairLabelBg: '#1e293b',
      border: '#334155',
    },
    light: {
      bg: '#f8fafc', text: '#475569', grid: '#e2e8f0',
      crosshairLine: '#94a3b8', crosshairLabelBg: '#cbd5e1',
      border: '#cbd5e1',
    },
  };

  const CHARTJS_THEME = {
    dark: {
      legendColor: '#94a3b8', tooltipBg: '#1e293b', tooltipTitle: '#f1f5f9', tooltipBody: '#cbd5e1', tooltipBorder: '#334155',
      gridColor: '#1e293b', tickColor: '#64748b',
      yGridColor: '#1e293b', yTickColor: '#64748b',
    },
    light: {
      legendColor: '#475569', tooltipBg: '#f1f5f9', tooltipTitle: '#1e293b', tooltipBody: '#475569', tooltipBorder: '#cbd5e1',
      gridColor: '#e2e8f0', tickColor: '#64748b',
      yGridColor: '#e2e8f0', yTickColor: '#64748b',
    },
  };

  function esc(str) {
    if (typeof window.escapeHtml === 'function') return window.escapeHtml(str);
    if (str == null) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function isDarkMode() {
    return document.documentElement.classList.contains('dark');
  }

  function init() {
    buildModalDOM();
    cacheElements();
    bindEvents();
    bindTableRowClicks();
  }

  function buildModalDOM() {
    // MA capsule buttons (using data-active for state management)
    const maCapsules = MA_WINDOWS.map(w => {
      const key = 'ma' + w;
      const color = MA_COLORS[key]; // e.g. '#f59e0b'
      const active = w <= 20 ? 'true' : 'false';
      // active: colored bg; inactive: transparent tailwind classes (dark-aware)
      const activeBg = `background:${color};color:${isDarkMode()?'#000':'#fff'};border-color:${color}`;
      const inactiveClass = 'bg-transparent text-slate-500 border-slate-700 dark:text-slate-400 dark:border-slate-300';
      const baseStyle = 'padding:2px 7px;font-size:10px;border-radius:9999px;border-width:1px;border-style:solid;cursor:pointer;transition:all 150ms ease;font-family:monospace;line-height:1.4;user-select:none;';
      return `<button class="ma-capsule ${active === 'false' ? inactiveClass : ''}" data-ma="${key}" data-active="${active}" style="${baseStyle}${active === 'true' ? activeBg : ''}">MA${w}</button>`;
    }).join('');
    const html = `<div id="stock-modal-overlay" class="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 dark:bg-black/70 hidden" style="backdrop-filter:blur(2px);">
      <div id="stock-modal" class="relative w-[90vw] max-w-5xl h-[90vh] max-h-[900px] bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 flex flex-col overflow-hidden shadow-2xl">
        <div class="shrink-0 flex items-center justify-between px-4 py-2 border-b border-slate-200 dark:border-slate-700 bg-slate-50/95 dark:bg-slate-900/95">
          <div id="modal-header-info" class="flex items-center gap-3 min-w-0"><span class="text-lg font-bold text-gray-900 dark:text-slate-100">載入中...</span></div>
          <div class="flex items-center gap-2 shrink-0">
            <div id="modal-btn-watchlist-wrapper" class="relative hidden">
              <button id="modal-btn-watchlist" title="加入自選" class="watchlist-btn text-xs px-2 py-1 rounded bg-slate-200 dark:bg-slate-700 flex items-center gap-1"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-3.5 h-3.5"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>自選</button>
              <div id="watchlist-dropdown" class="absolute hidden right-0 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 shadow-lg rounded py-1 z-[150] w-[220px]" style="top:100%;margin-top:2px;"></div>
            </div>
             <button id="modal-btn-cmoney" title="股市同學會" class="hidden text-xs px-2 py-1 rounded bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 text-gray-600 dark:text-slate-400 hover:text-gray-700 dark:hover:text-slate-200 flex items-center gap-1"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-3.5 h-3.5"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>同學會</button>
             <button id="modal-btn-google" title="Google 搜尋" class="hidden text-xs px-2 py-1 rounded bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 text-gray-600 dark:text-slate-400 hover:text-gray-700 dark:hover:text-slate-200 flex items-center gap-1"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="w-3.5 h-3.5"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>做什麼</button>
            <button id="modal-close-btn" class="ml-2 text-gray-600 dark:text-slate-400 hover:text-gray-700 dark:hover:text-slate-200 text-xl leading-none">&times;</button>
          </div>
        </div>
        <div class="shrink-0 px-3 pt-2 pb-0" style="height:45%;min-height:280px;">
          <div id="kline-container" class="w-full h-full"></div>
        </div>
          <div id="chart-controls" class="shrink-0 flex items-center px-3 py-1 gap-2 border-b border-slate-200 dark:border-slate-700" style="min-height:38px;">
          <div id="hover-legend" class="flex-1 min-w-0 overflow-hidden flex flex-col justify-center text-gray-600 dark:text-slate-300" style="font-size:11px;font-family:monospace;line-height:1.25;">
            <div id="hover-legend-line1" style="white-space:nowrap;"></div>
            <div id="hover-legend-line2" style="white-space:nowrap;"></div>
          </div>
          <span id="ma-checkboxes" class="inline-flex flex-wrap items-center gap-1.5 shrink-0">${maCapsules}</span>
          <div class="flex rounded bg-slate-200 dark:bg-slate-700 p-0.5 shrink-0">
            <button id="mode-btn-ma" class="px-2 py-0.5 rounded bg-slate-300 dark:bg-slate-600 text-gray-800 dark:text-slate-200" style="font-size:11px;">MA</button>
            <button id="mode-btn-bb" class="px-2 py-0.5 rounded text-gray-600 dark:text-slate-400" style="font-size:11px;">BB</button>
          </div>
        </div>
        <div class="shrink-0 flex border-b border-slate-200 dark:border-slate-700">
          <button class="sub-tab-btn px-3 py-1.5 text-xs font-medium border-b-2 border-emerald-500 text-emerald-600 dark:text-emerald-500" data-subtab="institutional">法人買賣超</button>
          <button class="sub-tab-btn px-3 py-1.5 text-xs font-medium border-b-2 border-transparent text-gray-600 dark:text-slate-400 hover:text-gray-700 dark:hover:text-slate-300" data-subtab="margin">融資融券餘額</button>
          <button class="sub-tab-btn px-3 py-1.5 text-xs font-medium border-b-2 border-transparent text-gray-600 dark:text-slate-400 hover:text-gray-700 dark:hover:text-slate-300" data-subtab="tdcc">集保股權分布</button>
        </div>
        <div class="flex-1 min-h-0 px-3 py-2"><div id="subchart-container" class="w-full h-full relative"><div class="absolute inset-0 flex items-center justify-center text-gray-600 dark:text-slate-600 text-xs">選取頁籤以檢視圖表</div></div></div>
      </div>
    </div>`;
    const wrapper = document.createElement('div');
    wrapper.innerHTML = html;
    document.body.appendChild(wrapper.firstElementChild);
  }

  function cacheElements() {
    els.overlay = document.getElementById('stock-modal-overlay');
    els.headerInfo = document.getElementById('modal-header-info');
    els.closeBtn = document.getElementById('modal-close-btn');
    els.klineContainer = document.getElementById('kline-container');
    els.subchartContainer = document.getElementById('subchart-container');
    els.maToggles = document.querySelectorAll('.ma-capsule');
    els.subTabBtns = document.querySelectorAll('.sub-tab-btn');
    els.btnCmoney = document.getElementById('modal-btn-cmoney');
    els.btnGoogle = document.getElementById('modal-btn-google');
    els.btnModeMa = document.getElementById('mode-btn-ma');
    els.btnModeBb = document.getElementById('mode-btn-bb');
    els.maCheckboxes = document.getElementById('ma-checkboxes');
    els.hoverLegend = document.getElementById('hover-legend');
    els.hoverLegendLine1 = document.getElementById('hover-legend-line1');
    els.hoverLegendLine2 = document.getElementById('hover-legend-line2');
    els.chartControls = document.getElementById('chart-controls');
    els.btnWatchlist = document.getElementById('modal-btn-watchlist');
    els.watchlistDropdown = document.getElementById('watchlist-dropdown');
  }

  /** Format a number for hover legend display */
  function fmtNum(v) {
    if (v == null || isNaN(v)) return '—';
    if (Math.abs(v) >= 1000 || Math.abs(v) < 1) return v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const dec = Math.abs(v) >= 10 ? 0 : 2;
    return v.toLocaleString(undefined, { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }

  /** Render hover legend panel with given price bar and mode */
  function updateHoverLegend(bar, mode) {
    const el1 = els.hoverLegendLine1;
    const el2 = els.hoverLegendLine2;
    if (!el1 || !el2) return;
    if (!bar) bar = lastPriceBar;
    if (!bar) return;
    const dateStr = bar.date || '';
    const fmtDate = dateStr.length === 8 ? dateStr.slice(0, 4) + '-' + dateStr.slice(4, 6) + '-' + dateStr.slice(6, 8) : dateStr;
    // 使用 Tailwind class 取代 inline style color
    let line1 = `<span class="text-slate-500 dark:text-slate-400">${fmtDate}</span> `;
    line1 += `<span class="text-slate-500 dark:text-slate-400">開: </span><span class="text-gray-800 dark:text-slate-200">${fmtNum(bar.open)}</span> `;
    line1 += `<span class="text-slate-500 dark:text-slate-400">高: </span><span class="text-gray-800 dark:text-slate-200">${fmtNum(bar.high)}</span> `;
    line1 += `<span class="text-slate-500 dark:text-slate-400">低: </span><span class="text-gray-800 dark:text-slate-200">${fmtNum(bar.low)}</span> `;
    line1 += `<span class="text-slate-500 dark:text-slate-400">收: </span><span class="text-gray-800 dark:text-slate-200">${fmtNum(bar.close)}</span> `;
    line1 += `<span class="text-slate-500 dark:text-slate-400">量: </span><span class="text-gray-800 dark:text-slate-200">${bar.volume != null ? Math.round(bar.volume / 1000).toLocaleString() : '—'}</span>`;
    let line2 = '';
    if (mode === 'ma') {
      els.maToggles.forEach(btn => {
        if (btn.dataset.active !== 'true') return;
        const key = btn.dataset.ma;
        const v = bar[key];
        if (v != null) {
          const col = (isDarkMode() ? MA_COLORS : MA_COLORS_LIGHT)[key] || '#94a3b8';
          line2 += ` <span style="color:${col};">${key.toUpperCase()}: </span><span class="text-gray-800 dark:text-slate-200">${fmtNum(v)}</span>`;
        }
      });
    } else {
      if (bar.bband_upper != null) {
        line2 += ` <span style="color:#a78bfa;">上: </span><span class="text-gray-800 dark:text-slate-200">${fmtNum(bar.bband_upper)}</span>`;
      }
      if (bar.ma20 != null) {
        line2 += ` <span style="color:#8b5cf6;">中: </span><span class="text-gray-800 dark:text-slate-200">${fmtNum(bar.ma20)}</span>`;
      }
      if (bar.bband_lower != null) {
        line2 += ` <span style="color:#a78bfa;">下: </span><span class="text-gray-800 dark:text-slate-200">${fmtNum(bar.bband_lower)}</span>`;
      }
    }
    el1.innerHTML = line1;
    el2.innerHTML = line2 || '&nbsp;';
  }

  function updateModeUI() {
    if (!els.btnModeMa || !els.btnModeBb) return;
    const isMA = currentMode === 'ma';
    els.btnModeMa.className = isMA ? 'px-2 py-0.5 rounded bg-slate-300 dark:bg-slate-600 text-gray-800 dark:text-slate-200' : 'px-2 py-0.5 rounded text-gray-500 dark:text-gray-400';
    els.btnModeBb.className = isMA ? 'px-2 py-0.5 rounded text-gray-500 dark:text-gray-400' : 'px-2 py-0.5 rounded bg-slate-300 dark:bg-slate-600 text-gray-800 dark:text-slate-200';
    // 隱藏/顯示 MA 膠囊按鈕容器
    if (els.maCheckboxes) {
      els.maCheckboxes.style.display = isMA ? '' : 'none';
    }
    // BB lines
    if (lwcBBUpper) lwcBBUpper.applyOptions({ visible: !isMA });
    if (lwcBBLower) lwcBBLower.applyOptions({ visible: !isMA });
    // MA lines: in BB mode hide all except ma20 (as bband center line); in MA mode restore capsule active state
    for (const w of MA_WINDOWS) {
      const key = 'ma' + w;
      const s = lwcMASeries[key];
      if (!s) continue;
      if (isMA) {
        // restore capsule active state
        let visible = false;
        els.maToggles.forEach(cb => { if (cb.dataset.ma === key && cb.dataset.active === 'true') visible = true; });
        s.applyOptions({ visible });
      } else {
        // BB mode: only ma20 visible as center line
        s.applyOptions({ visible: w === 20 });
      }
    }
    // 重新繪製 hover legend（依據切換後模式及最後一筆或當前 crosshair 位置）
    if (lwcChart && els.hoverLegend) {
      updateHoverLegend(null, currentMode); // trigger fallback to last bar — see renderCandlestick crosshair handler
    }
  }

  // ── Watchlist helpers ──

  function getWatchlistStore() {
    return (typeof window !== 'undefined' && window.WatchlistStore) ? window.WatchlistStore : null;
  }

  async function renderWatchlistDropdown() {
    const dd = els.watchlistDropdown;
    if (!dd) return;
    const store = getWatchlistStore();
    if (!store || store.isReadOnly()) { dd.innerHTML = ''; dd.classList.add('hidden'); return; }
    const allLists = await store.getAllLists();
    const listNames = Object.keys(allLists);
    if (!listNames.length) { dd.innerHTML = ''; dd.classList.add('hidden'); return; }
    const sid = currentStockId;
    let html = '';
    for (const name of listNames) {
      const checked = sid ? await store.isInList(name, sid) : false;
      const safeName = esc(name);
      html += `<label class="flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer"><input type="checkbox" class="watchlist-cb w-3.5 h-3.5 rounded border-slate-300 dark:border-slate-600 text-emerald-600 dark:text-emerald-500 focus:ring-emerald-500" data-list="${safeName}" ${checked ? 'checked' : ''}> ${safeName}</label>`;
    }
    html += `<button id="watchlist-new-btn" class="flex items-center gap-2 w-full text-left text-xs text-gray-500 dark:text-slate-400 hover:text-gray-800 dark:hover:text-slate-200 border-t border-slate-200 dark:border-slate-700 mt-1 pt-1.5 pb-1 px-3 hover:bg-slate-100 dark:hover:bg-slate-800"><span class="inline-flex items-center justify-center w-3.5 h-3.5"><svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg></span>新建清單</button>`;
    dd.innerHTML = html;

    // bind checkboxes
    dd.querySelectorAll('.watchlist-cb').forEach(cb => {
      cb.addEventListener('change', async () => {
        const listName = cb.dataset.list;
        if (!store || !listName || !sid) return;
        if (cb.checked) {
          await store.addToList(listName, sid);
        } else {
          await store.removeFromList(listName, sid);
        }
        // updateWatchlistButton will be called by watchlistchange event handler
      });
    });

    // 輔助：在下拉內重建「+ 新建清單」button 並綁定事件
    const bindCreateBtn = (container) => {
      const btn = container.querySelector('#watchlist-new-btn');
      if (!btn) return;
      btn.addEventListener('click', () => {
        if (!store || !sid) return;
        const wrapper = document.createElement('div');
        wrapper.className = 'flex flex-col gap-1.5 px-3 py-1.5 border-t border-slate-200 dark:border-slate-700 mt-1';
        const input = document.createElement('input');
        input.type = 'text';
        input.maxLength = 20;
        input.placeholder = '新清單名稱';
        input.className = 'w-full bg-slate-50 dark:bg-slate-900 border border-slate-300 dark:border-slate-600 rounded text-xs text-gray-800 dark:text-slate-200 px-2 py-0.5 outline-none focus:border-emerald-600 dark:focus:border-emerald-500';
        const btnRow = document.createElement('div');
        btnRow.className = 'flex items-center justify-end gap-1';
        const confirmBtn = document.createElement('button');
        confirmBtn.textContent = '確認';
        confirmBtn.className = 'text-xs px-2 py-0.5 rounded bg-emerald-700 dark:bg-emerald-600 text-white dark:text-white hover:bg-emerald-600 dark:hover:bg-emerald-500 whitespace-nowrap';
        const cancelBtn = document.createElement('button');
        cancelBtn.textContent = '取消';
        cancelBtn.className = 'text-xs px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-600 text-gray-700 dark:text-slate-300 hover:bg-slate-300 dark:hover:bg-slate-500 whitespace-nowrap';
        btnRow.appendChild(confirmBtn);
        btnRow.appendChild(cancelBtn);
        const errEl = document.createElement('div');
        errEl.id = 'watchlist-create-error';
        errEl.className = 'hidden text-[11px] leading-tight text-rose-600 dark:text-rose-500 mt-1';
        errEl.textContent = '';
        wrapper.appendChild(input);
        wrapper.appendChild(btnRow);
        wrapper.appendChild(errEl);
        btn.replaceWith(wrapper);
        input.focus();

        let errTimer = null;
        const showError = (msg) => {
          clearTimeout(errTimer);
          errEl.textContent = msg;
          errEl.classList.remove('hidden');
          errTimer = setTimeout(() => { errEl.textContent = ''; errEl.classList.add('hidden'); }, 3000);
        };
        const clearError = () => {
          clearTimeout(errTimer);
          errEl.textContent = '';
          errEl.classList.add('hidden');
        };

        const commit = async () => {
          const name = input.value.trim();
          if (!name) { cancel(); return; }
          const ok = await store.createList(name);
          if (!ok) {
            showError('建立失敗：名稱可能重複、過長或為純數字。');
            input.focus();
            return;
          }
          await store.addToList(name, sid);
          renderWatchlistDropdown();
        };
        const cancel = () => {
          clearError();
          const restoreBtn = document.createElement('button');
          restoreBtn.id = 'watchlist-new-btn';
          restoreBtn.className = 'flex items-center gap-2 w-full text-left text-xs text-gray-500 dark:text-slate-400 hover:text-gray-800 dark:hover:text-slate-200 border-t border-slate-200 dark:border-slate-700 mt-1 pt-1.5 pb-1 px-3 hover:bg-slate-100 dark:hover:bg-slate-800';
          restoreBtn.innerHTML = '<span class="inline-flex items-center justify-center w-3.5 h-3.5"><svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg></span>新建清單';
          wrapper.replaceWith(restoreBtn);
          bindCreateBtn(container);
        };
        confirmBtn.addEventListener('click', async () => { await commit(); });
        cancelBtn.addEventListener('click', cancel);
        input.addEventListener('keydown', async e => { if (e.key === 'Enter') await commit(); if (e.key === 'Escape') cancel(); });
      });
    };
    bindCreateBtn(dd);
  }

  async function updateWatchlistButton() {
    const btn = els.btnWatchlist;
    if (!btn) return;
    const svg = btn.querySelector('svg');
    const store = getWatchlistStore();
    const sid = currentStockId;

    // 移除所有動態管理的顏色 class（文字色、hover 文字色、hover 背景色）
    btn.classList.remove(
      'text-slate-400', 'dark:text-gray-600', 'hover:text-gray-700', 'dark:hover:text-slate-200',
      'text-slate-500', 'dark:text-slate-400',
      'text-gray-600', 'dark:text-slate-400',
      'text-rose-500', 'dark:text-rose-600', 'hover:text-rose-400', 'dark:hover:text-rose-500', 'hover:text-rose-600', 'dark:hover:text-rose-700',
      'text-emerald-500', 'dark:text-emerald-600',
      'hover:bg-slate-600', 'dark:hover:bg-slate-300',
      'hover:bg-slate-300', 'dark:hover:bg-slate-600'
    );

    if (!store || !sid) {
      if (svg) svg.setAttribute('fill', 'none');
      return;
    }

    const readOnly = store.isReadOnly();
    const wrapper = document.getElementById('modal-btn-watchlist-wrapper');
    if (readOnly) {
      if (wrapper) wrapper.classList.add('hidden');
      return;
    }
    if (wrapper) wrapper.classList.remove('hidden');

    const inAnyList = await store.isStockInAnyList(sid);

    if (_dropdownOpen) {
      // 下拉選單開啟中：凍結所有 hover（無任何 hover 偽類，無背景 hover）
      if (inAnyList) {
        btn.classList.add('text-rose-500', 'dark:text-rose-600');
        if (svg) svg.setAttribute('fill', 'currentColor');
      } else {
        btn.classList.add('text-gray-600', 'dark:text-slate-400');
        if (svg) svg.setAttribute('fill', 'none');
      }
    } else if (inAnyList) {
      // 已收藏 + 正常狀態：底色 hover 一致於同學會，rose 加深而非變淺
      btn.classList.add('text-rose-500', 'dark:text-rose-600', 'hover:text-rose-600', 'dark:hover:text-rose-700', 'hover:bg-slate-300', 'dark:hover:bg-slate-600');
      if (svg) svg.setAttribute('fill', 'currentColor');
    } else {
      // 未收藏 + 正常狀態：灰色空心含文字 hover 與背景 hover（與同學會按鈕一致）
      btn.classList.add('text-gray-600', 'dark:text-slate-400', 'hover:text-gray-700', 'dark:hover:text-slate-200', 'hover:bg-slate-300', 'dark:hover:bg-slate-600');
      if (svg) svg.setAttribute('fill', 'none');
    }
  }

  async function toggleWatchlistDropdown() {
    const dd = els.watchlistDropdown;
    if (!dd) return;
    const store = getWatchlistStore();
    if (!store || store.isReadOnly()) return;
    if (dd.classList.contains('hidden')) {
      await renderWatchlistDropdown();
      dd.classList.remove('hidden');
      _dropdownOpen = true;
      await updateWatchlistButton();
    } else {
      dd.classList.add('hidden');
      _dropdownOpen = false;
      await updateWatchlistButton();
    }
  }

  async function closeWatchlistDropdown() {
    const dd = els.watchlistDropdown;
    if (dd) {
      dd.classList.add('hidden');
      _dropdownOpen = false;
      await updateWatchlistButton();
    }
  }

  // ── End watchlist helpers ──

  function bindEvents() {
    els.closeBtn.addEventListener('click', closeModal);
    let mouseDownOnOverlay = false;
    els.overlay.addEventListener('mousedown', e => { mouseDownOnOverlay = (e.target === els.overlay); });
    els.overlay.addEventListener('mouseup', e => { if (e.target === els.overlay && mouseDownOnOverlay) closeModal(); });
    els.overlay.addEventListener('click', e => { if (e.target === els.overlay && mouseDownOnOverlay) closeModal(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });
    if (els.btnModeMa) els.btnModeMa.addEventListener('click', () => { currentMode = 'ma'; updateModeUI(); });
    if (els.btnModeBb) els.btnModeBb.addEventListener('click', () => { currentMode = 'bb'; updateModeUI(); });

    // ── Watchlist events ──
    if (els.btnWatchlist) {
      els.btnWatchlist.addEventListener('click', e => {
        e.stopPropagation();
        toggleWatchlistDropdown();
      });
    }

    // close dropdown when clicking outside
    outsideClickHandler = async function(e) {
      if (els.watchlistDropdown && !els.watchlistDropdown.classList.contains('hidden')) {
        const wrapper = document.getElementById('modal-btn-watchlist-wrapper');
        if (wrapper && !wrapper.contains(e.target)) {
          await closeWatchlistDropdown();
        }
      }
    };
    document.addEventListener('click', outsideClickHandler, true);

    // listen to watchlist changes from other tabs/windows
    watchlistChangeHandler = async function() {
      if (currentStockId) {
        await renderWatchlistDropdown();
        await updateWatchlistButton();
      }
    };
    window.addEventListener('watchlistchange', watchlistChangeHandler);

    els.maToggles.forEach(btn => {
      btn.addEventListener('click', e => {
        const b = e.currentTarget;
        const key = b.dataset.ma;
        const isActive = b.dataset.active === 'true';
        const newActive = isActive ? 'false' : 'true';
        b.dataset.active = newActive;
        // update capsule style (theme-aware)
        const dark = isDarkMode();
        const palette = dark ? MA_COLORS : MA_COLORS_LIGHT;
        const color = palette[key] || '#64748b';
        const textCol = dark ? '#000' : '#fff';
        const activeBg = `background:${color};color:${textCol};border-color:${color}`;
        const base = 'padding:2px 7px;font-size:10px;border-radius:9999px;border-width:1px;border-style:solid;cursor:pointer;transition:all 150ms ease;font-family:monospace;line-height:1.4;user-select:none;';
        if (newActive === 'true') {
          b.style.cssText = base + activeBg;
          b.className = 'ma-capsule';
        } else {
          b.style.cssText = base;
          b.className = 'ma-capsule bg-transparent text-slate-500 border-slate-700 dark:text-slate-400 dark:border-slate-300';
        }
        // toggle line visibility (only effective in MA mode)
        const s = lwcMASeries[key];
        if (s) {
          s.applyOptions({ visible: currentMode === 'ma' ? (newActive === 'true') : (key === 'ma20') });
        }
        // refresh hover legend
        if (lwcChart && els.hoverLegend) {
          updateHoverLegend(null, currentMode);
        }
      });
    });
    els.subTabBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        els.subTabBtns.forEach(b => { b.classList.remove('border-emerald-500', 'text-emerald-600', 'dark:text-emerald-500'); b.classList.add('border-transparent', 'text-gray-600', 'dark:text-slate-400'); });
        btn.classList.remove('border-transparent', 'text-gray-600', 'dark:text-slate-400');
        btn.classList.add('border-emerald-500', 'text-emerald-600', 'dark:text-emerald-500');
        renderSubTab(btn.dataset.subtab);
      });
    });
    els.btnCmoney.addEventListener('click', () => { if (currentStockId) window.open(`https://www.cmoney.tw/forum/stock/${currentStockId}`, '_blank'); });
    els.btnGoogle.addEventListener('click', () => { if (currentStockId) window.open(`https://www.google.com/search?q=${currentStockId}+%E5%81%9A%E4%BB%80%E9%BA%BC`, '_blank'); });

    // ── Theme change listener ──
    window.addEventListener('themechange', () => {
      applyLwcTheme();       // 更新 Lightweight Charts 圖表背景、網格、文字 + MA 色彩 (若 lwcChart 存在)
      applyMAColors();       // 無論圖表存在與否，都更新 MA 膠囊按鈕 active/inactive 顏色
      updateModeUI();         // 重新套用 MA/BB 模式的可見性狀態
      applyChartJsTheme();   // 更新 Chart.js 顏色（若有 Chart.js）
    });
  }

  /** Apply current theme to Lightweight Charts */
  function applyLwcTheme() {
    if (!lwcChart) return;
    const t = isDarkMode() ? LWC_THEME.dark : LWC_THEME.light;
    lwcChart.applyOptions({
      layout: { background: { type: 'solid', color: t.bg }, textColor: t.text },
      grid: { vertLines: { color: t.grid }, horzLines: { color: t.grid } },
      crosshair: {
        vertLine: { color: t.crosshairLine, labelBackgroundColor: t.crosshairLabelBg },
        horzLine: { color: t.crosshairLine, labelBackgroundColor: t.crosshairLabelBg },
      },
      rightPriceScale: { borderColor: t.border },
      timeScale: { borderColor: t.border },
    });
    applyMAColors();
  }

  /** Update MA capsule colors and LWC series line colors on theme change */
  function applyMAColors() {
    const isDark = isDarkMode();
    const palette = isDark ? MA_COLORS : MA_COLORS_LIGHT;
    // update active capsule styles
    els.maToggles.forEach(btn => {
      if (btn.dataset.active === 'true') {
        const key = btn.dataset.ma;
        const col = palette[key] || '#64748b';
        const textCol = isDark ? '#000' : '#fff';
        const base = 'padding:2px 7px;font-size:10px;border-radius:9999px;border-width:1px;border-style:solid;cursor:pointer;transition:all 150ms ease;font-family:monospace;line-height:1.4;user-select:none;';
        btn.style.cssText = base + `background:${col};color:${textCol};border-color:${col}`;
        btn.className = 'ma-capsule';
      }
    });
    // update LWC MA line series colors
    Object.keys(lwcMASeries).forEach(key => {
      const s = lwcMASeries[key];
      if (s) {
        s.applyOptions({ color: palette[key] });
      }
    });
    // update BB line colors
    const bbColor = isDark ? BB_COLOR : BB_COLOR_LIGHT;
    if (lwcBBUpper) lwcBBUpper.applyOptions({ color: bbColor });
    if (lwcBBLower) lwcBBLower.applyOptions({ color: bbColor });
  }

  /** Apply current theme to Chart.js (via update('none'), no destroy needed) */
  function applyChartJsTheme() {
    if (!chartJsInstance || !chartJsType) return;
    const t = isDarkMode() ? CHARTJS_THEME.dark : CHARTJS_THEME.light;
    const opts = chartJsInstance.options;
    opts.plugins.legend.labels.color = t.legendColor;
    opts.plugins.tooltip.backgroundColor = t.tooltipBg;
    opts.plugins.tooltip.titleColor = t.tooltipTitle;
    opts.plugins.tooltip.bodyColor = t.tooltipBody;
    opts.plugins.tooltip.borderColor = t.tooltipBorder;
    opts.scales.x.grid.color = t.gridColor;
    opts.scales.x.ticks.color = t.tickColor;
    if (opts.scales.y) {
      opts.scales.y.grid.color = t.yGridColor;
      opts.scales.y.ticks.color = t.yTickColor;
      if (opts.scales.y.title) opts.scales.y.title.color = t.yTickColor;
    }
    if (chartJsType === 'margin') {
      if (opts.scales.yFin) opts.scales.yFin.ticks.color = '#f59e0b';
      if (opts.scales.yMar) opts.scales.yMar.ticks.color = '#3b82f6';
      if (opts.scales.yFin && opts.scales.yFin.grid) opts.scales.yFin.grid.color = t.yGridColor;
      if (opts.scales.yMar && opts.scales.yMar.grid) opts.scales.yMar.grid.color = t.yGridColor;
    }
    chartJsInstance.update('none');
  }

  function bindTableRowClicks() {
    const main = document.querySelector('main');
    if (!main) return;
    main.addEventListener('click', e => {
      if (e.target.closest('th, thead')) return;
      const tr = e.target.closest('tr[data-stock-id]');
      if (tr && tr.dataset.stockId) {
        openStockModal(tr.dataset.stockId.trim());
      }
    });
  }

  async function openStockModal(stockId) {
    if (!stockId) return;
    currentStockId = stockId;
    currentStockData = null;
    els.overlay.classList.remove('hidden');
    els.headerInfo.innerHTML = `<span class="text-lg font-bold text-gray-900 dark:text-slate-100">${esc(stockId)}</span><span class="text-gray-400 dark:text-slate-600 text-xs ml-2">載入中...</span>`;
    els.btnCmoney.classList.add('hidden');
    els.btnGoogle.classList.add('hidden');
    closeWatchlistDropdown();
    cleanupCharts();
    els.subchartContainer.innerHTML = '<div class="absolute inset-0 flex items-center justify-center text-gray-400 dark:text-slate-700 text-xs">載入中...</div>';
    try {
      const r = await fetch(`./api/stock/${stockId}.json`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      if (currentStockId !== stockId) return;
      currentStockData = data;
      renderHeader(data);
      renderCandlestick(data.price || []);
      updateModeUI();  // 同步按鈕與圖表狀態（保留上次關閉時的模式選擇）
      els.subTabBtns.forEach(b => { b.classList.remove('border-emerald-500', 'text-emerald-600', 'dark:text-emerald-500'); b.classList.add('border-transparent', 'text-gray-600', 'dark:text-slate-400'); });
      const ft = els.subTabBtns[0];
      if (ft) { ft.classList.remove('border-transparent', 'text-gray-600', 'dark:text-slate-400'); ft.classList.add('border-emerald-500', 'text-emerald-600', 'dark:text-emerald-500'); }
      renderSubTab('institutional');

      // ── update watchlist UI after data loaded ──
      await renderWatchlistDropdown();
      await updateWatchlistButton();
    } catch (e) {
      console.error('[StockModal]', e);
      els.headerInfo.innerHTML = `<span class="text-lg font-bold text-rose-600 dark:text-rose-500">${esc(stockId)}</span><span class="text-rose-700 dark:text-rose-500 text-xs ml-2">載入失敗</span>`;
      els.subchartContainer.innerHTML = '<div class="absolute inset-0 flex items-center justify-center text-rose-700 dark:text-rose-500 text-xs">載入失敗</div>';
      els.btnCmoney.classList.remove('hidden');
      els.btnGoogle.classList.remove('hidden');
      await updateWatchlistButton();
    }
  }

  function closeModal() {
    els.overlay.classList.add('hidden');
    closeWatchlistDropdown();
    cleanupCharts();
    currentStockId = null;
    currentStockData = null;
  }

  function cleanupCharts() {
    if (resizeObserver) { resizeObserver.disconnect(); resizeObserver = null; }
    if (lwcChart) { lwcChart.remove(); lwcChart = null; lwcCandleSeries = null; lwcVolumeSeries = null; lwcMASeries = {}; lwcBBUpper = null; lwcBBLower = null; }
    if (chartJsInstance) { chartJsInstance.destroy(); chartJsInstance = null; chartJsType = null; }
    // Reset hover legend to prevent cross-stock leakage
    if (els.hoverLegendLine1) els.hoverLegendLine1.innerHTML = '&nbsp;';
    if (els.hoverLegendLine2) els.hoverLegendLine2.innerHTML = '&nbsp;';
    lastPriceBar = null;
    currentMode = 'ma';
    // 預設將控制列鎖定 (等待 renderCandlestick 成功後才解鎖)
    if (els.chartControls) els.chartControls.classList.add('opacity-50');
    els.maToggles.forEach(b => b.disabled = true);
    if (els.btnModeMa) els.btnModeMa.disabled = true;
    if (els.btnModeBb) els.btnModeBb.disabled = true;
  }

  function renderHeader(data) {
    const arr = data.price || [];
    const name = data.stock_name || '';
    const industry = data.industry || '';
    const industryBadge = industry ? `<span class="text-[11px] text-gray-700 dark:text-slate-200 ml-2">${esc(industry)}</span>` : '';
    if (!arr.length) { els.headerInfo.innerHTML = `<span class="text-lg font-bold text-gray-900 dark:text-slate-100">${esc(currentStockId)}</span><span class="text-sm text-gray-500 dark:text-slate-400 ml-2">${esc(name)}${industryBadge}</span><span class="text-gray-400 dark:text-slate-600 text-xs ml-4">暫無價量資料</span>`; els.btnCmoney.classList.remove('hidden'); els.btnGoogle.classList.remove('hidden'); return; }
    const last = arr[arr.length - 1], prev = arr.length >= 2 ? arr[arr.length - 2] : null;
    const close = last.close;
    let ch = null, chPct = null;
    if (prev && prev.close != null) { ch = close - prev.close; chPct = (ch / prev.close) * 100; }
    const cc = ch > 0 ? 'text-rose-600 dark:text-rose-500' : ch < 0 ? 'text-emerald-600 dark:text-emerald-500' : 'text-gray-500 dark:text-slate-400';
    const ar = ch > 0 ? '▲' : ch < 0 ? '▼' : '—';
    const disp = close != null ? close.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '--';
    els.headerInfo.innerHTML = `<span class="text-lg font-bold text-gray-900 dark:text-slate-100">${esc(currentStockId)}</span><span class="text-sm text-gray-500 dark:text-slate-400 ml-2">${esc(name)}${industryBadge}</span><span class="text-lg font-mono font-bold text-gray-900 dark:text-slate-100 ml-4">${disp}</span>${ch != null ? `<span class="text-sm font-mono font-semibold ${cc} ml-2">${ar} ${ch >= 0 ? '+' : ''}${ch.toFixed(2)} (${chPct >= 0 ? '+' : ''}${chPct.toFixed(2)}%)</span>` : ''}`;
    els.btnCmoney.classList.remove('hidden');
    els.btnGoogle.classList.remove('hidden');
  }

  function renderCandlestick(priceArr) {
    const lockControls = () => {
      if (els.chartControls) els.chartControls.classList.add('opacity-50');
      els.maToggles.forEach(b => b.disabled = true);
      if (els.btnModeMa) els.btnModeMa.disabled = true;
      if (els.btnModeBb) els.btnModeBb.disabled = true;
    };
    const unlockControls = () => {
      if (els.chartControls) els.chartControls.classList.remove('opacity-50');
      els.maToggles.forEach(b => b.disabled = false);
      if (els.btnModeMa) els.btnModeMa.disabled = false;
      if (els.btnModeBb) els.btnModeBb.disabled = false;
    };

    if (!priceArr || !priceArr.length) { 
      els.klineContainer.innerHTML = '<div class="w-full h-full flex items-center justify-center text-gray-400 dark:text-slate-600 text-xs">無價量資料</div>'; 
      lockControls(); 
      return; 
    }
    // LOCF fill OHLC for halt/suspension days: all four prices use previous close
    let lastClose = null;
    const filledPrice = [];
    for (const p of priceArr) {
      if (p.close != null) lastClose = p.close;
      // skip days at the very beginning that have no close reference yet
      if (lastClose == null) continue;
      const isHalt = (p.open == null || p.high == null || p.low == null || p.close == null);
      filledPrice.push({
        date: p.date,
        open: isHalt ? lastClose : p.open,
        high: isHalt ? lastClose : p.high,
        low: isHalt ? lastClose : p.low,
        close: isHalt ? lastClose : p.close,
        volume: p.volume != null ? p.volume : 0,
        ma5: p.ma5,
        ma10: p.ma10,
        ma20: p.ma20,
        ma60: p.ma60,
        ma120: p.ma120,
        ma240: p.ma240,
        bband_upper: p.bband_upper,
        bband_lower: p.bband_lower,
      });
    }
    if (!filledPrice.length) { 
      els.klineContainer.innerHTML = '<div class="w-full h-full flex items-center justify-center text-gray-400 dark:text-slate-600 text-xs">無有效價量資料</div>'; 
      lockControls(); 
      return; 
    }
    unlockControls();
    els.klineContainer.innerHTML = '';
    const t = isDarkMode() ? LWC_THEME.dark : LWC_THEME.light;
    lwcChart = LightweightCharts.createChart(els.klineContainer, {
      layout: { background: { type: 'solid', color: t.bg }, textColor: t.text, fontSize: 10 },
      grid: { vertLines: { color: t.grid }, horzLines: { color: t.grid } },
      crosshair: { mode: LightweightCharts.CrosshairMode.Normal, vertLine: { color: t.crosshairLine, width: 1, labelBackgroundColor: t.crosshairLabelBg }, horzLine: { color: t.crosshairLine, width: 1, labelBackgroundColor: t.crosshairLabelBg } },
      rightPriceScale: { borderColor: t.border, scaleMargins: { top: 0.05, bottom: 0.25 } },
      localization: {
        locale: 'zh-TW',
        timeFormatter: function(ts) {
          if (ts.year !== undefined) {
            return `${ts.year}-${String(ts.month).padStart(2,'0')}-${String(ts.day).padStart(2,'0')}`;
          }
          if (ts instanceof Date) {
            return ts.getFullYear() + '-' + String(ts.getMonth()+1).padStart(2,'0') + '-' + String(ts.getDate()).padStart(2,'0');
          }
          return String(ts);
        },
      },
      timeScale: {
        borderColor: t.border,
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: function(ts, tickMarkType, locale) {
          if (ts.year !== undefined) {
            switch (tickMarkType) {
              case 0 /* Year */:       return ts.year + '年';
              case 1 /* Month */:      return String(ts.month).padStart(2,'0') + '月';
              case 2 /* DayOfMonth */:
              default:                 return String(ts.month).padStart(2,'0') + '/' + String(ts.day).padStart(2,'0');
            }
          }
          return String(ts);
        },
      },
      handleScroll: { vertTouchDrag: false },
    });
    resizeObserver = new ResizeObserver(entries => { for (const e of entries) { const { width, height } = e.contentRect; if (lwcChart && width > 0 && height > 0) lwcChart.applyOptions({ width, height }); } });
    resizeObserver.observe(els.klineContainer);
    lwcCandleSeries = lwcChart.addCandlestickSeries({ upColor: C.upBorder, downColor: C.downBorder, borderUpColor: C.upBorder, borderDownColor: C.downBorder, wickUpColor: C.upBorder, wickDownColor: C.downBorder });
    lwcCandleSeries.setData(filledPrice.map(p => ({ time: p.date, open: p.open, high: p.high, low: p.low, close: p.close })));
    lwcVolumeSeries = lwcChart.addHistogramSeries({ priceScaleId: 'volume' });
    lwcChart.priceScale('volume').applyOptions({ scaleMargins: { top: 0.85, bottom: 0.02 } });
    lwcVolumeSeries.setData(filledPrice.map(p => ({ time: p.date, value: p.volume != null ? p.volume / 1000 : 0, color: p.close >= p.open ? C.up : C.down })));
    MA_WINDOWS.forEach(w => {
      const key = 'ma' + w;
      // 初始可見性直接根據 currentMode 決定，避免 LWC 內部重新渲染時重置為錯誤狀態
      let visible;
      if (currentMode === 'ma') {
        // MA 模式下，只有膠囊 active (w<=20) 的才顯示
        visible = w <= 20;
      } else {
        // BB 模式下，只有 ma20 作為布林中線顯示
        visible = w === 20;
      }
      const s = lwcChart.addLineSeries({ color: (isDarkMode() ? MA_COLORS : MA_COLORS_LIGHT)[key], lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, visible });
      const d = []; filledPrice.forEach(p => { if (p[key] != null) d.push({ time: p.date, value: p[key] }); });
      s.setData(d);
      lwcMASeries[key] = s;
    });
    const len = filledPrice.length;
    if (len > 0) {
      const from = filledPrice[Math.max(0, len - 60)].date;
      const to = filledPrice[len - 1].date;
      lwcChart.timeScale().setVisibleRange({ from, to });
    }
    // BBands lines
    lwcBBUpper = lwcChart.addLineSeries({
    color: isDarkMode() ? BB_COLOR : BB_COLOR_LIGHT, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.LargeDashed,
    priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
    visible: currentMode === 'bb',
    });
    const bbUpperData = []; filledPrice.forEach(p => { if (p.bband_upper != null) bbUpperData.push({ time: p.date, value: p.bband_upper }); });
    lwcBBUpper.setData(bbUpperData);
    lwcBBLower = lwcChart.addLineSeries({
    color: isDarkMode() ? BB_COLOR : BB_COLOR_LIGHT, lineWidth: 1, lineStyle: LightweightCharts.LineStyle.LargeDashed,
    priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
    visible: currentMode === 'bb',
    });
    const bbLowerData = []; filledPrice.forEach(p => { if (p.bband_lower != null) bbLowerData.push({ time: p.date, value: p.bband_lower }); });
    lwcBBLower.setData(bbLowerData);
    // Hover legend: subscribe crosshair move
    lastPriceBar = filledPrice[filledPrice.length - 1];
    if (els.hoverLegend && lastPriceBar) {
      updateHoverLegend(lastPriceBar, currentMode);
    }
    lwcChart.subscribeCrosshairMove(param => {
      if (!param || !param.time || !filledPrice.length) {
        updateHoverLegend(lastPriceBar, currentMode);
        return;
      }
      const idx = filledPrice.findIndex(p => p.date === param.time);
      if (idx >= 0) {
        updateHoverLegend(filledPrice[idx], currentMode);
      } else {
        updateHoverLegend(lastPriceBar, currentMode);
      }
    });
  }

  function renderSubTab(tab) {
    if (!currentStockId) return;
    const drawTab = (data) => {
      if (chartJsInstance) { chartJsInstance.destroy(); chartJsInstance = null; chartJsType = null; }
      if (tab === 'institutional') renderInstitutional(data.institutional || []);
      else if (tab === 'margin') renderMargin(data.margin || []);
      else if (tab === 'tdcc') { chartJsType = null; renderTdccPyramid(data.tdcc || []); }
    };
    if (currentStockData) {
      drawTab(currentStockData);
      return;
    }
    const targetId = currentStockId;
    fetch(`./api/stock/${targetId}.json`)
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(data => {
        if (currentStockId !== targetId) return;
        currentStockData = data;
        drawTab(data);
      })
      .catch(() => { els.subchartContainer.innerHTML = '<div class="absolute inset-0 flex items-center justify-center text-rose-600 dark:text-rose-500 text-xs">載入失敗</div>'; });
  }

  function renderInstitutional(data) {
    if (!data || !data.length) { els.subchartContainer.innerHTML = '<div class="absolute inset-0 flex items-center justify-center text-gray-400 dark:text-slate-600 text-xs">無法人買賣超資料</div>'; return; }
    const canvas = document.createElement('canvas');
    els.subchartContainer.innerHTML = '';
    els.subchartContainer.appendChild(canvas);
    const t = isDarkMode() ? CHARTJS_THEME.dark : CHARTJS_THEME.light;
    chartJsInstance = new Chart(canvas, {
      type: 'bar',
      data: { labels: data.map(d => d.date.slice(5)), datasets: [
        { label: '外資', data: data.map(d => (d.foreign_buy_sell || 0) / 1000), backgroundColor: C.foreign, borderRadius: 1 },
        { label: '投信', data: data.map(d => (d.trust_buy_sell || 0) / 1000), backgroundColor: C.trust, borderRadius: 1 },
        { label: '自營商', data: data.map(d => (d.prop_buy_sell || 0) / 1000), backgroundColor: C.prop, borderRadius: 1 },
      ]},
      options: {
        responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
        plugins: { legend: { position: 'top', labels: { color: t.legendColor, font: { size: 10 }, boxWidth: 12, padding: 8 } }, tooltip: { backgroundColor: t.tooltipBg, titleColor: t.tooltipTitle, bodyColor: t.tooltipBody, borderColor: t.tooltipBorder, borderWidth: 1, callbacks: { label: ctx => `${ctx.dataset.label}: ${ctx.parsed.y.toFixed(0)} 張` } } },
        scales: { x: { ticks: { color: t.tickColor, font: { size: 9 }, maxRotation: 45 }, grid: { color: t.gridColor } }, y: { ticks: { color: t.yTickColor, font: { size: 9 } }, grid: { color: t.yGridColor } } },
      },
    });
    chartJsType = 'institutional';
  }

  function renderMargin(data) {
    if (!data || !data.length) { els.subchartContainer.innerHTML = '<div class="absolute inset-0 flex items-center justify-center text-gray-400 dark:text-slate-600 text-xs">無融資券資料</div>'; return; }
    const canvas = document.createElement('canvas');
    els.subchartContainer.innerHTML = '';
    els.subchartContainer.appendChild(canvas);
    const t = isDarkMode() ? CHARTJS_THEME.dark : CHARTJS_THEME.light;

    const fmtMarginAxis = v => {
      if (Math.abs(v) < 10000) return v.toLocaleString() + '張';
      return (v / 10000).toFixed(0) + '萬';
    };

    chartJsInstance = new Chart(canvas, {
      type: 'line',
      data: { labels: data.map(d => d.date.slice(5)), datasets: [
        { label: '融資餘額', data: data.map(d => (d.fin_balance || 0)), borderColor: '#f59e0b', backgroundColor: 'rgba(245,158,11,0.05)', fill: true, tension: 0.2, pointRadius: 1.5, pointHitRadius: 8, yAxisID: 'yFin' },
        { label: '融券餘額', data: data.map(d => (d.mar_balance || 0)), borderColor: '#3b82f6', backgroundColor: 'rgba(59,130,246,0.05)', fill: true, tension: 0.2, pointRadius: 1.5, pointHitRadius: 8, yAxisID: 'yMar' },
      ]},
      options: {
        responsive: true, maintainAspectRatio: false, interaction: { mode: 'index', intersect: false },
        plugins: { legend: { position: 'top', labels: { color: t.legendColor, font: { size: 10 }, boxWidth: 12, padding: 8 } }, tooltip: { backgroundColor: t.tooltipBg, titleColor: t.tooltipTitle, bodyColor: t.tooltipBody, borderColor: t.tooltipBorder, borderWidth: 1, callbacks: { label: ctx => { const val = ctx.parsed.y; if (Math.abs(val) < 10000) return `${ctx.dataset.label}: ${val.toLocaleString()} 張`; return `${ctx.dataset.label}: ${(val / 10000).toFixed(2)} 萬張`; } } } },
        scales: {
          x: { ticks: { color: t.tickColor, font: { size: 9 }, maxRotation: 45 }, grid: { color: t.gridColor } },
          yFin: { type: 'linear', position: 'left', stack: 'marginStack', stackWeight: 1, ticks: { color: '#f59e0b', font: { size: 9 }, callback: fmtMarginAxis }, grid: { color: t.yGridColor }, title: { display: true, text: '融資餘額', color: '#f59e0b', font: { size: 9 } } },
          yMar: { type: 'linear', position: 'left', stack: 'marginStack', stackWeight: 1, offset: true, ticks: { color: '#3b82f6', font: { size: 9 }, callback: fmtMarginAxis }, grid: { color: t.yGridColor }, title: { display: true, text: '融券餘額', color: '#3b82f6', font: { size: 9 } } },
        },
      },
    });
    chartJsInstance.update('none');
    chartJsType = 'margin';
  }

  function renderTdccPyramid(data) {
    if (!data || !data.length) { els.subchartContainer.innerHTML = '<div class="absolute inset-0 flex items-center justify-center text-gray-400 dark:text-slate-600 text-xs">無集保資料</div>'; return; }

    let selectedIndex = data.length - 1;

    const wrapper = document.createElement('div');
    wrapper.style.cssText = 'display:flex;flex-direction:column;height:100%;overflow:hidden;';

    const nav = document.createElement('div');
    nav.className = 'flex items-center justify-center gap-3 py-1 flex-shrink-0';
    nav.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:12px;padding:2px 0;flex-shrink:0;';
    const btnPrev = document.createElement('button');
    btnPrev.textContent = '◀';
    btnPrev.className = 'border border-slate-700 dark:border-slate-300 text-slate-400 dark:text-slate-500 rounded';
    btnPrev.style.cssText = 'background:none;border-radius:4px;width:28px;height:24px;cursor:pointer;font-size:11px;display:flex;align-items:center;justify-content:center;padding:0;';
    const spanDate = document.createElement('span');
    spanDate.className = 'text-slate-700 dark:text-slate-300 font-semibold';
    spanDate.style.cssText = 'font-size:12px;font-weight:600;min-width:80px;text-align:center;';
    const btnNext = document.createElement('button');
    btnNext.textContent = '▶';
    btnNext.className = 'border border-slate-700 dark:border-slate-300 text-slate-400 dark:text-slate-500 rounded';
    btnNext.style.cssText = 'background:none;border-radius:4px;width:28px;height:24px;cursor:pointer;font-size:11px;display:flex;align-items:center;justify-content:center;padding:0;';
    nav.appendChild(btnPrev);
    nav.appendChild(spanDate);
    nav.appendChild(btnNext);
    wrapper.appendChild(nav);

    const body = document.createElement('div');
    body.style.cssText = 'flex:1;overflow-y:auto;min-height:0;';
    const chartDiv = document.createElement('div');
    chartDiv.style.cssText = 'display:flex;flex-direction:column;gap:2px;padding:2px 76px;position:relative;';
    body.appendChild(chartDiv);
    wrapper.appendChild(body);

    els.subchartContainer.innerHTML = '';
    els.subchartContainer.appendChild(wrapper);

    function draw() {
      chartDiv.innerHTML = '';
      const cur = data[selectedIndex];
      const prev = selectedIndex > 0 ? data[selectedIndex - 1] : null;
      const rawDate = cur.date || '';
      const fmtDate = rawDate.length === 8 ? rawDate.slice(0, 4) + '-' + rawDate.slice(4, 6) + '-' + rawDate.slice(6, 8) : rawDate;
      spanDate.textContent = fmtDate;
      btnPrev.disabled = (selectedIndex <= 1);
      btnPrev.style.opacity = selectedIndex <= 1 ? '0.3' : '1';
      btnNext.disabled = (selectedIndex >= data.length - 1);
      btnNext.style.opacity = selectedIndex >= data.length - 1 ? '0.3' : '1';

      let levels = [...(cur.levels || [])];
      if (!levels.length) { chartDiv.innerHTML = '<div class="text-gray-400 dark:text-slate-600 text-xs text-center py-4">無持股分級資料</div>'; return; }
      levels = levels.reverse();

      const maxCount = Math.max(...levels.map(l => l.count || 0), 1);
      const maxRatio = Math.max(...levels.map(l => l.ratio || 0), 1);
      const prevMap = {};
      if (prev && prev.levels) { for (const pl of prev.levels) { prevMap[pl.code] = pl; } }
      const MAX_PCT = 94;

      // 垂直漂浮標籤 — 使用 Tailwind class
      const leftLabel = document.createElement('div');
      leftLabel.style.cssText = 'position:absolute;left:6px;top:0;bottom:0;display:flex;align-items:center;justify-content:center;pointer-events:none;z-index:1;';
      leftLabel.innerHTML = '<span class="text-slate-500 dark:text-slate-400 opacity-50" style="writing-mode:vertical-rl;text-orientation:mixed;font-size:16px;white-space:nowrap;letter-spacing:3px;">持股人數</span>';
      const rightLabel = document.createElement('div');
      rightLabel.style.cssText = 'position:absolute;right:6px;top:0;bottom:0;display:flex;align-items:center;justify-content:center;pointer-events:none;z-index:1;';
      rightLabel.innerHTML = '<span class="text-slate-500 dark:text-slate-400 opacity-50" style="writing-mode:vertical-rl;text-orientation:mixed;font-size:16px;white-space:nowrap;letter-spacing:3px;">持股比例</span>';
      chartDiv.appendChild(leftLabel);
      chartDiv.appendChild(rightLabel);

      // 差值顯示 — 語意色保持 hardcoded
      function diffSpan(diff, isRatio) {
        const suffix = isRatio ? '%' : '人';
        if (diff > 0) return `<span style="color:#ef4444;font-size:11px;">▲ +${diff.toLocaleString(undefined, {minimumFractionDigits: isRatio ? 2 : 0, maximumFractionDigits: isRatio ? 2 : 0})}${suffix}</span>`;
        if (diff < 0) return `<span style="color:#10b981;font-size:11px;">▼ -${Math.abs(diff).toLocaleString(undefined, {minimumFractionDigits: isRatio ? 2 : 0, maximumFractionDigits: isRatio ? 2 : 0})}${suffix}</span>`;
        if (isRatio) return `<span class="text-slate-500 dark:text-slate-400" style="font-size:11px;">— +0.00%</span>`;
        return `<span class="text-slate-500 dark:text-slate-400" style="font-size:10px;">— +0人</span>`;
      }

      const barColor = isDarkMode() ? '#226ce2' : '#93c5fd';

      for (const level of levels) {
        const count = level.count || 0;
        const ratio = level.ratio || 0;
        let countPct = maxCount > 0 ? (count / maxCount) * MAX_PCT : 0;
        let ratioPct = maxRatio > 0 ? (ratio / maxRatio) * MAX_PCT : 0;
        let countDiff = 0, ratioDiff = 0;
        if (prevMap[level.code] != null) {
          countDiff = count - (prevMap[level.code].count || 0);
          ratioDiff = ratio - (prevMap[level.code].ratio || 0);
        }
        const countFmt = count.toLocaleString() + '人';
        const ratioFmt = ratio.toFixed(2) + '%';

        // 整列 hover — 使用 event listener (dark: 用 dark hover)
        const row = document.createElement('div');
        row.className = 'flex items-center cursor-default';
        row.style.cssText = 'min-height:18px;margin:0 0;';
        row.addEventListener('mouseenter', () => { row.style.backgroundColor = isDarkMode() ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.15)'; });
        row.addEventListener('mouseleave', () => { row.style.backgroundColor = ''; });

        // 左：人數差值
        const countDiffOuter = document.createElement('span');
        countDiffOuter.style.cssText = 'flex-shrink:0;width:60px;text-align:left;font-size:11px;white-space:nowrap;';
        countDiffOuter.innerHTML = prev ? diffSpan(countDiff, false) : '';
        row.appendChild(countDiffOuter);

        // 左：人數 bar
        const leftBarWrap = document.createElement('div');
        leftBarWrap.style.cssText = 'flex:1;display:flex;flex-direction:row-reverse;align-items:center;height:17px;';
        const leftBar = document.createElement('div');
        leftBar.style.cssText =
          `height:17px;width:${countPct.toFixed(1)}%;min-width:2px;` +
          `background:${barColor};border-radius:4px 0 0 4px;` +
          `position:relative;display:flex;align-items:center;justify-content:flex-end;padding-right:2px;`;
        leftBar.innerHTML = `<span class="text-gray-800 dark:text-white" style="font-size:10px;white-space:nowrap;">${countFmt}</span>`;
        leftBarWrap.appendChild(leftBar);
        row.appendChild(leftBarWrap);

        // 中：級距
        const midCol = document.createElement('div');
        midCol.className = 'text-slate-700 dark:text-slate-300';
        midCol.style.cssText =
          'flex:0 0 auto;width:90px;text-align:center;font-size:11px;' +
          'padding:0 3px;white-space:nowrap;';
        midCol.textContent = level.level || '';
        row.appendChild(midCol);

        // 右：比例 bar
        const rightBarWrap = document.createElement('div');
        rightBarWrap.style.cssText = 'flex:1;display:flex;align-items:center;height:17px;';
        const rightBar = document.createElement('div');
        rightBar.style.cssText =
          `height:17px;width:${ratioPct.toFixed(1)}%;min-width:2px;` +
          `background:${barColor};border-radius:0 4px 4px 0;` +
          `position:relative;display:flex;align-items:center;padding-left:2px;`;
        rightBar.innerHTML = `<span class="text-gray-800 dark:text-white" style="font-size:10px;white-space:nowrap;">${ratioFmt}</span>`;
        rightBarWrap.appendChild(rightBar);
        row.appendChild(rightBarWrap);

        // 右：比例差值
        const ratioDiffOuter = document.createElement('span');
        ratioDiffOuter.style.cssText = 'flex-shrink:0;width:60px;text-align:left;font-size:11px;white-space:nowrap;';
        ratioDiffOuter.innerHTML = prev ? diffSpan(ratioDiff, true) : '';
        row.appendChild(ratioDiffOuter);

        chartDiv.appendChild(row);
      }
    }

    btnPrev.addEventListener('click', () => { if (selectedIndex > 1) { selectedIndex--; draw(); } });
    btnNext.addEventListener('click', () => { if (selectedIndex < data.length - 1) { selectedIndex++; draw(); } });
    draw();
  }

  return { init, openStockModal };
})();