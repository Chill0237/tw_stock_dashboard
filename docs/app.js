// ──────────────────────────────────────────
// 共用 HTML 跳脫工具
// ──────────────────────────────────────────
window.escapeHtml = function escapeHtml(str) {
    if (str == null) return "";
    return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
};

// ──────────────────────────────────────────
// 共用股票索引單例載入（避免多個模組重複 fetch index.json）
// ──────────────────────────────────────────
let _sharedStockIndexPromise = null;
window.getStockIndex = function getStockIndex() {
    if (!_sharedStockIndexPromise) {
        _sharedStockIndexPromise = fetch("./api/stock/index.json")
            .then(r => (r.ok ? r.json() : []))
            .then(data => (Array.isArray(data) ? data : []))
            .catch(e => {
                console.warn("[getStockIndex] index.json 載入失敗:", e);
                return [];
            });
    }
    return _sharedStockIndexPromise;
};

// ──────────────────────────────────────────
// Konami Code 偵測與 PAT 輸入 Modal
// ──────────────────────────────────────────
(() => {
    const SEQUENCE = ['ArrowUp', 'ArrowUp', 'ArrowDown', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowLeft', 'ArrowRight', 'b', 'a', 'b', 'a'];
    let _konamiBuffer = [];

    function showPatModal() {
        let modal = document.getElementById('pat-modal-overlay');
        if (!modal) {
            modal = document.createElement('div');
            modal.id = 'pat-modal-overlay';
            modal.className = 'fixed inset-0 z-[110] flex items-center justify-center bg-black/40 dark:bg-black/70';
            modal.style.backdropFilter = 'blur(2px)';
            modal.innerHTML = `
                <div class="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-xl shadow-2xl p-6 w-[400px] max-w-[90vw]">
                    <h2 class="text-base font-bold text-slate-800 dark:text-slate-200 mb-4">GitHub PAT 設定</h2>
                    <input id="pat-input" type="password" placeholder="請輸入 GitHub PAT" class="w-full px-3 py-2 text-sm rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-300 placeholder:text-slate-500 dark:placeholder:text-slate-400 focus:outline-none focus:border-indigo-400 dark:focus:border-indigo-500 mb-4">
                    <div class="flex justify-between gap-3">
                        <button id="pat-clear-btn" class="flex-1 px-3 py-2 text-xs border border-rose-200 dark:border-rose-700 text-rose-500 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900 rounded transition-colors">清除 PAT</button>
                        <button id="pat-save-btn" class="flex-1 px-3 py-2 text-xs bg-indigo-500 hover:bg-indigo-600 text-white rounded transition-colors">儲存</button>
                    </div>
                </div>`;
            document.body.appendChild(modal);

            const closeModal = () => {
                modal.classList.add('hidden');
            };

            // 點擊 overlay 背景關閉
            modal.addEventListener('mousedown', e => {
                if (e.target === modal) closeModal();
            });

            // 儲存 PAT
            modal.querySelector('#pat-save-btn').addEventListener('click', () => {
                const input = document.getElementById('pat-input');
                const token = input.value.trim();
                if (token) {
                    localStorage.setItem('GH_GIST_PAT', token);
                }
                location.reload();
            });

            // 清除 PAT
            modal.querySelector('#pat-clear-btn').addEventListener('click', () => {
                localStorage.removeItem('GH_GIST_PAT');
                location.reload();
            });

            // Escape 關閉
            const escHandler = e => {
                if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
                    closeModal();
                }
            };
            document.addEventListener('keydown', escHandler);
        }

        modal.classList.remove('hidden');
        setTimeout(() => {
            const input = document.getElementById('pat-input');
            if (input) input.focus();
        }, 50);
    }

    document.addEventListener('keydown', e => {
        _konamiBuffer.push(e.key);
        if (_konamiBuffer.length > SEQUENCE.length) {
            _konamiBuffer.shift();
        }

        if (_konamiBuffer.length === SEQUENCE.length) {
            const match = SEQUENCE.every((expected, i) => {
                const actual = _konamiBuffer[i];
                // letters: case insensitive
                if (expected.length === 1 && /^[a-z]$/i.test(expected)) {
                    return actual.toLowerCase() === expected.toLowerCase();
                }
                return actual === expected;
            });
            if (match) {
                _konamiBuffer = [];
                showPatModal();
            }
        }
    });
})();

document.addEventListener("DOMContentLoaded", async () => {
    const statusBar = document.getElementById("data-status");
    const dateSelectLabel = document.getElementById("date-select-label");
    const dateSelectDropdown = document.getElementById("date-select-dropdown");
    const dateSelectBtn = document.getElementById("date-select-btn");

    // 確保 WatchlistStore 已完成 Gist 載入（或 fallback）
    await WatchlistStore.init();

    // ──────────────────────────────────────────
    // 40 項指標對照表（8 個排行頁籤 + 自選）
    // ──────────────────────────────────────────
    const METRIC_CONFIGS = {
        // 1. 法人買超（金額）(4) — 後端單位為千元
        "buysell_total_buy_amount":    { tab:"tab-buy-amount", title:"三大法人買超",        unit:"百萬元", valueKey:"value", sentiment:"bull" },
        "buysell_foreign_buy_amount":  { tab:"tab-buy-amount", title:"外資買超",            unit:"百萬元", valueKey:"value", sentiment:"bull" },
        "buysell_trust_buy_amount":    { tab:"tab-buy-amount", title:"投信買超",            unit:"百萬元", valueKey:"value", sentiment:"bull" },
        "buysell_prop_buy_amount":     { tab:"tab-buy-amount", title:"自營商買超",          unit:"百萬元", valueKey:"value", sentiment:"bull" },
        // 2. 法人賣超（金額）(4) — 後端單位為千元
        "buysell_total_sell_amount":   { tab:"tab-sell-amount", title:"三大法人賣超",        unit:"百萬元", valueKey:"value", sentiment:"bear" },
        "buysell_foreign_sell_amount": { tab:"tab-sell-amount", title:"外資賣超",            unit:"百萬元", valueKey:"value", sentiment:"bear" },
        "buysell_trust_sell_amount":   { tab:"tab-sell-amount", title:"投信賣超",            unit:"百萬元", valueKey:"value", sentiment:"bear" },
        "buysell_prop_sell_amount":    { tab:"tab-sell-amount", title:"自營商賣超",          unit:"百萬元", valueKey:"value", sentiment:"bear" },
        // 3. 法人五日買超（金額）(4) — 後端單位為千元（最近 5 個交易日累計）
        "buysell5d_total_buy_amount":   { tab:"tab-inst-5d-buy", title:"三大法人 5 日買超", unit:"百萬元", valueKey:"value", sentiment:"bull" },
        "buysell5d_foreign_buy_amount": { tab:"tab-inst-5d-buy", title:"外資 5 日買超",     unit:"百萬元", valueKey:"value", sentiment:"bull" },
        "buysell5d_trust_buy_amount":   { tab:"tab-inst-5d-buy", title:"投信 5 日買超",     unit:"百萬元", valueKey:"value", sentiment:"bull" },
        "buysell5d_prop_buy_amount":    { tab:"tab-inst-5d-buy", title:"自營商 5 日買超",   unit:"百萬元", valueKey:"value", sentiment:"bull" },
        // 4. 法人五日賣超（金額）(4)
        "buysell5d_total_sell_amount":   { tab:"tab-inst-5d-sell", title:"三大法人 5 日賣超", unit:"百萬元", valueKey:"value", sentiment:"bear" },
        "buysell5d_foreign_sell_amount": { tab:"tab-inst-5d-sell", title:"外資 5 日賣超",     unit:"百萬元", valueKey:"value", sentiment:"bear" },
        "buysell5d_trust_sell_amount":   { tab:"tab-inst-5d-sell", title:"投信 5 日賣超",     unit:"百萬元", valueKey:"value", sentiment:"bear" },
        "buysell5d_prop_sell_amount":    { tab:"tab-inst-5d-sell", title:"自營商 5 日賣超",   unit:"百萬元", valueKey:"value", sentiment:"bear" },
        // 4b. 法人十日買超（金額）(4) — 最近 10 個交易日累計
        "buysell10d_total_buy_amount":   { tab:"tab-inst-10d-buy", title:"三大法人 10 日買超", unit:"百萬元", valueKey:"value", sentiment:"bull" },
        "buysell10d_foreign_buy_amount": { tab:"tab-inst-10d-buy", title:"外資 10 日買超",     unit:"百萬元", valueKey:"value", sentiment:"bull" },
        "buysell10d_trust_buy_amount":   { tab:"tab-inst-10d-buy", title:"投信 10 日買超",     unit:"百萬元", valueKey:"value", sentiment:"bull" },
        "buysell10d_prop_buy_amount":    { tab:"tab-inst-10d-buy", title:"自營商 10 日買超",   unit:"百萬元", valueKey:"value", sentiment:"bull" },
        // 4c. 法人十日賣超（金額）(4)
        "buysell10d_total_sell_amount":   { tab:"tab-inst-10d-sell", title:"三大法人 10 日賣超", unit:"百萬元", valueKey:"value", sentiment:"bear" },
        "buysell10d_foreign_sell_amount": { tab:"tab-inst-10d-sell", title:"外資 10 日賣超",     unit:"百萬元", valueKey:"value", sentiment:"bear" },
        "buysell10d_trust_sell_amount":   { tab:"tab-inst-10d-sell", title:"投信 10 日賣超",     unit:"百萬元", valueKey:"value", sentiment:"bear" },
        "buysell10d_prop_sell_amount":    { tab:"tab-inst-10d-sell", title:"自營商 10 日賣超",   unit:"百萬元", valueKey:"value", sentiment:"bear" },
        // 5. 融資券增減 (4) — 後端單位為千元
        "margin_fin_buy":    { tab:"tab-margin", title:"融資增加",      unit:"百萬元", valueKey:"value", sentiment:"neutral" },
        "margin_fin_sell":   { tab:"tab-margin", title:"融資減少",      unit:"百萬元", valueKey:"value", sentiment:"neutral" },
        "margin_mar_buy":    { tab:"tab-margin", title:"融券增加",      unit:"百萬元", valueKey:"value", sentiment:"neutral" },
        "margin_mar_sell":   { tab:"tab-margin", title:"融券減少",      unit:"百萬元", valueKey:"value", sentiment:"neutral" },
        // 6. 爆量 (4)
        "surge_daily":   { tab:"tab-momentum", title:"單日爆量倍數",  unit:"倍", valueKey:"surge_ratio",   sentiment:"neutral" },
        "surge_weekly":  { tab:"tab-momentum", title:"週量增溫倍數",  unit:"倍", valueKey:"weekly_ratio",  sentiment:"neutral" },
        "streak_trust":  { tab:"tab-momentum", title:"投信連買強度",  unit:"%", valueKey:"intensity", subKey:"streak_days", subUnit:"天", sentiment:"bull" },
        "streak_foreign":{ tab:"tab-momentum", title:"外資連買強度",  unit:"%", valueKey:"intensity", subKey:"streak_days", subUnit:"天", sentiment:"bull" },
        // 7. 大戶增減 (4)
        "chip_large_ratio_buy":  { tab:"tab-large", title:"大戶比例增", unit:"%", valueKey:"ratio_change", legacyValueKey:"大戶比例增幅", sentiment:"bull" },
        "chip_large_ratio_sell": { tab:"tab-large", title:"大戶比例減", unit:"%", valueKey:"ratio_change", legacyValueKey:"大戶比例增幅", sentiment:"bear" },
        "chip_large_count_buy":  { tab:"tab-large", title:"大戶人數增", unit:"人", valueKey:"count_change", legacyValueKey:"大戶人數增幅", sentiment:"bull" },
        "chip_large_count_sell": { tab:"tab-large", title:"大戶人數減", unit:"人", valueKey:"count_change", legacyValueKey:"大戶人數增幅", sentiment:"bear" },
        // 7b. 大戶(400)增減 (4) — 400 張以上
        "chip_large400_ratio_buy":  { tab:"tab-large400", title:"大戶比例增", unit:"%", valueKey:"ratio_change", legacyValueKey:"大戶比例增幅", sentiment:"bull" },
        "chip_large400_ratio_sell": { tab:"tab-large400", title:"大戶比例減", unit:"%", valueKey:"ratio_change", legacyValueKey:"大戶比例增幅", sentiment:"bear" },
        "chip_large400_count_buy":  { tab:"tab-large400", title:"大戶人數增", unit:"人", valueKey:"count_change", legacyValueKey:"大戶人數增幅", sentiment:"bull" },
        "chip_large400_count_sell": { tab:"tab-large400", title:"大戶人數減", unit:"人", valueKey:"count_change", legacyValueKey:"大戶人數增幅", sentiment:"bear" },
    };

    // ──────────────────────────────────────────
    // Watchlist state
    // ──────────────────────────────────────────
    const WATCHLIST_SORT_STATE = { field: null, asc: null };
    let _snapshotCache = null;
    let _watchlistDirty = false;
    let _currentTabId = localStorage.getItem('ACTIVE_TAB') || 'tab-buy-amount';
    let _selectedDate = "latest";

    function updateDateSelectorVisibility() {
        const label = document.getElementById("date-select-label");
        const btn = document.getElementById("date-select-btn");
        if (_currentTabId === "tab-watchlist") {
            _selectedDate = "latest";
            if (label) label.textContent = "latest";
            if (btn) {
                btn.disabled = true;
                btn.classList.add("opacity-50", "cursor-not-allowed");
                btn.classList.remove("hover:bg-slate-100", "dark:hover:bg-slate-700");
            }
        } else {
            if (btn) {
                btn.disabled = false;
                btn.classList.remove("opacity-50", "cursor-not-allowed");
                btn.classList.add("hover:bg-slate-100", "dark:hover:bg-slate-700");
            }
        }
    }

    // ──────────────────────────────────────────
    // 初始化
    // ──────────────────────────────────────────
    const _fullStatusPromise = fetch("./api/status.json").then(r => r.json()).catch(() => null);

    buildCards();
    initActiveTab();
    setupTabListeners();
    setupWatchlistListeners();
    initDateSelector();
    loadDropdownDates();

    // ──────────────────────────────────────────
    // 1. 在每個 tab-content 內生成卡片容器
    // ──────────────────────────────────────────
    function buildCards() {
        const tabContainers = {};
        document.querySelectorAll(".tab-content").forEach(el => {
            tabContainers[el.id] = el;
        });

        Object.entries(METRIC_CONFIGS).forEach(([key, cfg]) => {
            const parent = tabContainers[cfg.tab];
            if (!parent) return;

            const card = document.createElement("div");
            card.id = `card-${key}`;
            card.className = "h-full";
            card.innerHTML = `
                <div class="p-3 border border-slate-200 dark:border-slate-700 h-full flex flex-col bg-white dark:bg-slate-900">
                    <div class="flex justify-between items-baseline mb-2 pb-1 border-b border-slate-200 dark:border-slate-700">
                        <span class="text-sm font-medium text-slate-700 dark:text-slate-400">${cfg.title}</span>
                        <span class="text-xs text-slate-700 dark:text-slate-400">${cfg.unit}</span>
                    </div>
                    <table class="table-fixed w-full text-xs">
                        <thead>
                            <tr class="text-slate-400 dark:text-slate-500 border-b border-slate-200 dark:border-slate-700">
                                <th class="w-1/2 pb-1 text-left font-normal">代號名稱</th>
                                <th class="w-1/5 pb-1 text-right font-normal">收盤</th>
                                <th class="w-[30%] pb-1 text-right font-normal">數值</th>
                            </tr>
                        </thead>
                        <tbody id="body-${key}" class="divide-y divide-slate-100 dark:divide-slate-800">
                            <tr><td colspan="3" class="text-center py-3 text-slate-700 dark:text-slate-400 text-[11px]">loading</td></tr>
                        </tbody>
                    </table>
                </div>`;
            parent.appendChild(card);
        });
    }

    // ──────────────────────────────────────────
    // 2. 頁籤切換
    // ──────────────────────────────────────────
    function initActiveTab() {
        const buttons = document.querySelectorAll(".tab-btn");
        const contents = document.querySelectorAll(".tab-content");
        let tabId = localStorage.getItem('ACTIVE_TAB') || 'tab-buy-amount';
        if (tabId === 'tab-overlap') {
            tabId = 'tab-overlap-bull';
        }

        let btn = Array.from(buttons).find(b => b.dataset.tab === tabId);
        let target = document.getElementById(tabId);
        if (!btn || !target) {
            tabId = 'tab-buy-amount';
            btn = Array.from(buttons).find(b => b.dataset.tab === tabId);
            target = document.getElementById(tabId);
        }

        if (btn && target) {
            buttons.forEach(b => {
                b.classList.remove("border-emerald-500", "text-emerald-500", "dark:text-emerald-500");
                b.classList.add("border-transparent", "text-slate-400", "dark:text-slate-400");
            });
            btn.classList.remove("border-transparent", "text-slate-400", "dark:text-slate-400");
            btn.classList.add("border-emerald-500", "text-emerald-500", "dark:text-emerald-500");
            contents.forEach(c => c.classList.add("hidden"));
            target.classList.remove("hidden");

            _currentTabId = tabId;
            updateDateSelectorVisibility();

            // 若恢復的是自選頁籤，主動觸發下拉選單填充與表格渲染
            if (tabId === 'tab-watchlist') {
                const ws = window.WatchlistStore;
                if (ws) populateWatchlistSelectDropdown(ws);
                fetchAndRenderWatchlist();
            }
        }
    }

    function setupTabListeners() {
        const buttons = document.querySelectorAll(".tab-btn");
        const contents = document.querySelectorAll(".tab-content");

        buttons.forEach(btn => {
            btn.addEventListener("click", () => {
                localStorage.setItem('ACTIVE_TAB', btn.dataset.tab);

                buttons.forEach(b => {
                    b.classList.remove("border-emerald-500", "text-emerald-500", "dark:text-emerald-500");
                    b.classList.add("border-transparent", "text-slate-400", "dark:text-slate-400");
                });
                btn.classList.remove("border-transparent", "text-slate-400", "dark:text-slate-400");
                btn.classList.add("border-emerald-500", "text-emerald-500", "dark:text-emerald-500");

                contents.forEach(c => c.classList.add("hidden"));

                const target = document.getElementById(btn.dataset.tab);
                if (target) target.classList.remove("hidden");

                _currentTabId = btn.dataset.tab;
                updateDateSelectorVisibility();

                // 切換至自選頁籤時觸發渲染（含 dirty flag 檢查）
                if (btn.dataset.tab === "tab-watchlist") {
                    if (_watchlistDirty) {
                        _snapshotCache = null;
                        const ws = window.WatchlistStore;
                        if (ws) populateWatchlistSelectDropdown(ws);
                        _watchlistDirty = false;
                    }
                    fetchAndRenderWatchlist();
                }
            });
        });
    }

    // ──────────────────────────────────────────
    // 3. 日期下拉選單（自訂 UI）
    // ──────────────────────────────────────────

    function initDateSelector() {
        if (!dateSelectBtn || !dateSelectDropdown || !dateSelectLabel) return;

        const HOVER_CLASSES = ["hover:bg-slate-100", "dark:hover:bg-slate-700"];

        function openDropdown() {
            dateSelectDropdown.classList.remove("hidden");
            dateSelectBtn.classList.remove(...HOVER_CLASSES);
        }
        function closeDropdown() {
            dateSelectDropdown.classList.add("hidden");
            if (!dateSelectBtn.disabled) {
                dateSelectBtn.classList.add(...HOVER_CLASSES);
            }
        }

        // 切換 dropdown
        dateSelectBtn.addEventListener("click", e => {
            e.stopPropagation();
            if (dateSelectBtn.disabled) return;
            const isHidden = dateSelectDropdown.classList.contains("hidden");
            if (isHidden) {
                openDropdown();
            } else {
                closeDropdown();
            }
        });

        // 點擊外部關閉
        document.addEventListener("click", e => {
            if (!e.target.closest("#date-select-wrapper")) {
                closeDropdown();
            }
        });

        dateSelectDropdown.addEventListener("click", e => {
            const item = e.target.closest("[data-date-value]");
            if (!item) return;
            const dateVal = item.dataset.dateValue;
            _selectedDate = dateVal;
            dateSelectLabel.textContent = dateVal === "latest" ? "latest" : `${dateVal.slice(0,4)}-${dateVal.slice(4,6)}-${dateVal.slice(6,8)}`;
            closeDropdown();
            fetchAndRender(dateVal);
            localStorage.setItem("SELECTED_DATE", dateVal);
        });
    }

    async function loadDropdownDates() {
        try {
            const res = await fetch("./api/dates.json");
            if (!res.ok) {
                await fetchAndRender("latest");
                return;
            }
            const dates = await res.json();

            // 建立 dropdown items
            const fragments = [];
            fragments.push(`<div class="px-2.5 py-1.5 text-xs cursor-pointer hover:bg-indigo-50 dark:hover:bg-indigo-900 text-slate-800 dark:text-slate-200" data-date-value="latest">latest</div>`);
            if (Array.isArray(dates)) {
                dates.forEach(date => {
                    const label = `${date.slice(0,4)}-${date.slice(4,6)}-${date.slice(6,8)}`;
                    fragments.push(`<div class="px-2.5 py-1.5 text-xs cursor-pointer hover:bg-indigo-50 dark:hover:bg-indigo-900 text-slate-800 dark:text-slate-200" data-date-value="${date}">${label}</div>`);
                });
            }
            dateSelectDropdown.innerHTML = fragments.join("");

            // 恢復上次選取日期（自選 tab 或已不在 dates.json 中者退回 latest）
            let saved = (_currentTabId === "tab-watchlist")
                ? "latest"
                : (localStorage.getItem("SELECTED_DATE") || "latest");
            if (saved !== "latest" && (!Array.isArray(dates) || !dates.includes(saved))) {
                saved = "latest";
                localStorage.setItem("SELECTED_DATE", "latest");
            }
            _selectedDate = saved;
            dateSelectLabel.textContent = saved === "latest" ? "latest" : `${saved.slice(0,4)}-${saved.slice(4,6)}-${saved.slice(6,8)}`;

            // 恢復日期後觸發一次渲染
            await fetchAndRender(_selectedDate);
        } catch (e) {
            console.error("dates.json load error:", e);
            _selectedDate = "latest";
            if (dateSelectLabel) dateSelectLabel.textContent = "latest";
            await fetchAndRender("latest");
        }
    }

    // ──────────────────────────────────────────
    // 4. 取得資料 & 渲染
    // ──────────────────────────────────────────
    async function fetchAndRender(option) {
        const url = option === "latest" ? "./api/latest.json" : `./api/dashboard_${option}.json`;
        try {
            const res = await fetch(url);
            const payload = await res.json();
            const rankings = payload.rankings || {};
            const dataDate = payload.data_date || "";
            let dataStatus = payload.data_status || {};

            // 若 dashboard JSON 沒有 data_status（舊版），從全量 status.json 補
            if (!dataStatus || Object.keys(dataStatus).length === 0) {
                const full = await _fullStatusPromise;
                if (full && full.dates && full.dates[dataDate]) {
                    dataStatus = full.dates[dataDate];
                }
            }

            renderStatusBar(dataDate, dataStatus);

            Object.keys(METRIC_CONFIGS).forEach(key => {
                renderTable(key, rankings[key] || []);
            });
            renderOverlapTabs(rankings);
        } catch (e) {
            console.error("fetch error:", e);
            renderStatusBar("", null);
            Object.keys(METRIC_CONFIGS).forEach(key => {
                const tbody = document.getElementById(`body-${key}`);
                if (tbody) tbody.innerHTML = `<tr><td colspan="3" class="text-center py-3 text-rose-600 dark:text-rose-400 text-[11px]">error</td></tr>`;
            });
            ["bull", "bear"].forEach(mode => {
                const tbody = document.getElementById(`overlap-${mode}-tbody`);
                if (tbody) tbody.innerHTML = `<tr><td colspan="4" class="text-center py-3 text-rose-600 dark:text-rose-400 text-[11px]">error</td></tr>`;
                const summary = document.getElementById(`overlap-${mode}-summary`);
                if (summary) summary.textContent = "";
            });
        }
    }

    // ──────────────────────────────────────────
    // 5. 渲染單張表格
    // ──────────────────────────────────────────
    function renderTable(metricKey, data) {
        const tbody = document.getElementById(`body-${metricKey}`);
        if (!tbody) return;
        tbody.innerHTML = "";

        if (!data || data.length === 0) {
            tbody.innerHTML = `<tr><td colspan="3" class="text-center py-3 text-slate-700 dark:text-slate-400 text-[11px]">no signal</td></tr>`;
            return;
        }

        const cfg = METRIC_CONFIGS[metricKey];
        const colorClass = cfg.sentiment === "bull"
            ? "text-rose-600 dark:text-rose-500"
            : cfg.sentiment === "bear"
                ? "text-emerald-500 dark:text-emerald-500"
                : "text-amber-600 dark:text-amber-400";

        data.forEach(item => {
            const tr = document.createElement("tr");
            tr.className = "hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer";

            const stockId = item.stock_id || "";
            const stockName = item.stock_name || "";
            tr.dataset.stockId = stockId;
            const closePrice = item.close_price;
            const rawValue = item[cfg.valueKey] ?? (cfg.legacyValueKey ? item[cfg.legacyValueKey] : undefined);

            const displayVal = formatValue(rawValue, cfg.unit);
            const subHtml = (cfg.subKey && item[cfg.subKey] != null && item[cfg.subKey] !== "" && !isNaN(item[cfg.subKey]))
                ? `<span class="font-normal text-slate-400 dark:text-slate-500 mr-1">${Number(item[cfg.subKey]).toLocaleString(undefined, { maximumFractionDigits: 0 })}${cfg.subUnit || ""}</span>`
                : "";
            const displayPrice = (closePrice != null && !isNaN(closePrice))
                ? Number(closePrice).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })
                : "--";

            tr.innerHTML = `
                <td class="py-2 pr-1 truncate">
                    <span class="text-[11px] text-slate-800 dark:text-slate-300">${window.escapeHtml(stockId)}</span>
                    <span class="text-xs text-slate-800 dark:text-slate-300 ml-1">${window.escapeHtml(stockName)}</span>
                </td>
                <td class="py-2 text-right font-mono text-slate-800 dark:text-slate-300 text-xs">${displayPrice}</td>
                <td class="py-2 text-right font-mono font-semibold text-xs whitespace-nowrap ${colorClass}">${subHtml}${displayVal}</td>
            `;
            tbody.appendChild(tr);
        });
    }

    // ──────────────────────────────────────────
    // 5b. 跨榜交集計算與渲染（利多 / 利空獨立頁籤 + 中性標示）
    // ──────────────────────────────────────────
    function getMetricOverlapLabel(key, cfg) {
        if (cfg.tab === "tab-buy-amount" || cfg.tab === "tab-sell-amount") {
            return cfg.title.replace(/(買超|賣超)$/, "單日$1");
        }
        if (cfg.tab === "tab-large") {
            return cfg.title.replace(/^大戶/, "大戶(1000)");
        }
        if (cfg.tab === "tab-large400") {
            return cfg.title.replace(/^大戶/, "大戶(400)");
        }
        return cfg.title;
    }

    function computeOverlapData(rankings) {
        const stockMap = new Map();

        Object.entries(METRIC_CONFIGS).forEach(([key, cfg]) => {
            const items = rankings && Array.isArray(rankings[key]) ? rankings[key] : [];
            if (!items.length) return;

            const seenInBoard = new Set();
            const label = getMetricOverlapLabel(key, cfg);
            const sentiment = cfg.sentiment;

            items.forEach(item => {
                const stockId = String(item.stock_id || "").trim();
                if (!stockId || seenInBoard.has(stockId)) return;
                seenInBoard.add(stockId);

                let entry = stockMap.get(stockId);
                if (!entry) {
                    entry = {
                        stock_id: stockId,
                        stock_name: String(item.stock_name || "").trim(),
                        close_price: (item.close_price != null && !isNaN(item.close_price)) ? item.close_price : null,
                        bull: [],
                        neutral: [],
                        bear: [],
                    };
                    stockMap.set(stockId, entry);
                } else {
                    if (!entry.stock_name && item.stock_name) {
                        entry.stock_name = String(item.stock_name).trim();
                    }
                    if (entry.close_price == null && item.close_price != null && !isNaN(item.close_price)) {
                        entry.close_price = item.close_price;
                    }
                }
                entry[sentiment].push(label);
            });
        });

        const bullRows = [];
        const bearRows = [];
        stockMap.forEach(entry => {
            if (entry.bull.length >= 2) bullRows.push(entry);
            if (entry.bear.length >= 2) bearRows.push(entry);
        });

        bullRows.sort((a, b) =>
            (b.bull.length - a.bull.length) ||
            (b.neutral.length - a.neutral.length) ||
            (a.bear.length - b.bear.length) ||
            a.stock_id.localeCompare(b.stock_id)
        );
        bearRows.sort((a, b) =>
            (b.bear.length - a.bear.length) ||
            (b.neutral.length - a.neutral.length) ||
            (a.bull.length - b.bull.length) ||
            a.stock_id.localeCompare(b.stock_id)
        );

        return { bullRows, bearRows };
    }

    const OVERLAP_BADGE_CLASSES = {
        bull: "inline-block px-1.5 py-0.5 text-[11px] rounded bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800/70 whitespace-nowrap",
        neutral: "inline-block px-1.5 py-0.5 text-[11px] rounded font-medium bg-amber-50 text-amber-700 border border-amber-300 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-700 whitespace-nowrap",
        bear: "inline-block px-1.5 py-0.5 text-[11px] rounded bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800/70 whitespace-nowrap",
    };

    const OVERLAP_COUNT_CLASSES = {
        bull: "text-rose-600 dark:text-rose-400",
        neutral: "text-amber-600 dark:text-amber-400",
        bear: "text-emerald-600 dark:text-emerald-400",
        zero: "text-slate-300 dark:text-slate-600",
    };

    function renderOverlapTable(mode, rows) {
        const tbody = document.getElementById(`overlap-${mode}-tbody`);
        const summary = document.getElementById(`overlap-${mode}-summary`);
        if (!tbody) return;

        if (summary) {
            summary.textContent = `共 ${rows.length} 檔`;
        }

        tbody.innerHTML = "";
        if (!rows.length) {
            tbody.innerHTML = `<tr><td colspan="4" class="text-center py-3 text-slate-700 dark:text-slate-400 text-[11px]">no signal</td></tr>`;
            return;
        }

        const order = mode === "bull" ? ["bull", "neutral", "bear"] : ["bear", "neutral", "bull"];
        const esc = window.escapeHtml;

        rows.forEach(row => {
            const tr = document.createElement("tr");
            tr.className = "hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer";
            tr.dataset.stockId = row.stock_id;

            const displayPrice = (row.close_price != null && !isNaN(row.close_price))
                ? Number(row.close_price).toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })
                : "--";

            const countsHtml = order.map((grp, idx) => {
                const count = row[grp].length;
                const colorCls = count > 0 ? OVERLAP_COUNT_CLASSES[grp] : OVERLAP_COUNT_CLASSES.zero;
                const weightCls = idx === 0 ? "font-semibold" : "font-normal";
                return `<span class="${weightCls} ${colorCls}">${count}</span>`;
            }).join(`<span class="text-slate-300 dark:text-slate-600 mx-0.5">/</span>`);

            const badgesHtml = order.flatMap(grp =>
                row[grp].map(label => `<span class="${OVERLAP_BADGE_CLASSES[grp]}">${esc(label)}</span>`)
            ).join("");

            tr.innerHTML = `
                <td class="py-2 px-2 align-top whitespace-nowrap">
                    <span class="text-[11px] font-mono text-slate-800 dark:text-slate-300">${esc(row.stock_id)}</span>
                    <span class="text-xs text-slate-800 dark:text-slate-300 ml-1">${esc(row.stock_name)}</span>
                </td>
                <td class="py-2 px-2 align-top text-right font-mono text-slate-800 dark:text-slate-300 whitespace-nowrap">${displayPrice}</td>
                <td class="py-2 px-2 align-top text-right font-mono whitespace-nowrap">${countsHtml}</td>
                <td class="py-2 px-2 align-top">
                    <div class="flex flex-wrap gap-1">${badgesHtml}</div>
                </td>
            `;
            tbody.appendChild(tr);
        });
    }

    function renderOverlapTabs(rankings) {
        const { bullRows, bearRows } = computeOverlapData(rankings || {});
        renderOverlapTable("bull", bullRows);
        renderOverlapTable("bear", bearRows);
    }

    // ──────────────────────────────────────────
    // 6. 數值格式化
    // ──────────────────────────────────────────
    function formatValue(val, unit) {
        if (val == null || isNaN(val)) return "--";
        const n = Number(val);
        if (unit === "百萬元") {
            return (n / 1000).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
        }
        if (unit === "元") {
            return (n / 10000).toLocaleString(undefined, { maximumFractionDigits: 0 }) + "萬";
        }
        if (unit === "張") {
            return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
        }
        if (unit === "倍") {
            return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        }
        if (unit === "%") {
            return n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + "%";
        }
        if (unit === "天") {
            return n.toLocaleString(undefined, { maximumFractionDigits: 0 }) + "天";
        }
        if (unit === "人") {
            return n.toLocaleString(undefined, { maximumFractionDigits: 0 });
        }
        return n.toLocaleString(undefined, { maximumFractionDigits: 2 });
    }

    // ──────────────────────────────────────────
    // 7. 資料狀態列渲染
    // ──────────────────────────────────────────
    function renderStatusBar(dataDate, dataStatus) {
        if (!statusBar) return;
        if (!dataDate || !dataStatus) {
            statusBar.innerHTML = `<span class="text-[11px] text-slate-700 dark:text-slate-400">狀態載入中...</span>`;
            return;
        }

        const items = [
            { label: "價量上市", key: "price_twse" },
            { label: "價量上櫃", key: "price_tpex" },
            { label: "法人上市", key: "chip_twse" },
            { label: "法人上櫃", key: "chip_tpex" },
            { label: "融資券上市", key: "margin_twse" },
            { label: "融資券上櫃", key: "margin_tpex" },
            { label: "大戶",      key: "tdcc_date", isDate: true },
        ];

        const dots = items.map(item => {
            let ok, extra = "";
            if (item.isDate) {
                ok = !!dataStatus[item.key];
                if (ok && dataStatus[item.key]) {
                    const d = String(dataStatus[item.key]).replace(/-/g, "");
                    extra = d.slice(4,6) + "/" + d.slice(6,8);
                }
            } else {
                ok = !!dataStatus[item.key];
            }
            const color = ok ? "text-emerald-600 dark:text-emerald-500" : "text-slate-700 dark:text-slate-400";
            const dot = `<span class="${color}">●</span>`;
            const extraHtml = extra ? `<span class="text-slate-700 dark:text-slate-400">${extra}</span>` : "";
            return `<span class="inline-flex items-center gap-1">${dot} ${item.label} ${extraHtml}</span>`;
        });

        statusBar.innerHTML = `
            <span class="text-slate-700 dark:text-slate-400 text-[11px] mr-1">${dataDate.slice(0,4)}-${dataDate.slice(4,6)}-${dataDate.slice(6,8)}</span>
            ${dots.join('<span class="text-slate-300 dark:text-slate-700 mx-0.5">|</span>')}
        `;
    }

    // ──────────────────────────────────────────
    // 8. 日期選擇器於自選 tab 時的顯示/隱藏（已移至 section 0，此處保留初始化呼叫）
    // ──────────────────────────────────────────
    updateDateSelectorVisibility();

    // ──────────────────────────────────────────
    // 9. Watchlist: 設定監聽器
    // ──────────────────────────────────────────
    function setupWatchlistListeners() {
        // watchlistchange 全域事件
        window.addEventListener("watchlistchange", () => {
            const watchlistTab = document.getElementById("tab-watchlist");
            const isVisible = watchlistTab && !watchlistTab.classList.contains("hidden");

            if (isVisible) {
                // 可見 → 立即重繪
                const ws = window.WatchlistStore;
                if (ws) populateWatchlistSelectDropdown(ws);
                _snapshotCache = null;
                _watchlistDirty = false;
                fetchAndRenderWatchlist();
            } else {
                // 不可見 → 標記 dirty
                _watchlistDirty = true;
            }
        });

        // 自訂 dropdown toggle / 切換
        const btn = document.getElementById("watchlist-select-btn");
        const dropdown = document.getElementById("watchlist-select-dropdown");
        if (btn && dropdown) {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                dropdown.classList.toggle("hidden");
            });
            // 點擊 dropdown 內選項 → 切換 active list 並關閉
            dropdown.addEventListener("click", async (e) => {
                const item = e.target.closest("[data-wl-name]");
                if (!item) return;
                const name = item.dataset.wlName;
                const ws = window.WatchlistStore;
                if (ws) await ws.setActiveList(name);
                dropdown.classList.add("hidden");
            });
            // click outside 關閉 dropdown
            document.addEventListener("click", (e) => {
                if (!e.target.closest("#watchlist-select-wrapper")) {
                    dropdown.classList.add("hidden");
                }
            });
        }

        // 表格排序（三態循環：指定欄位升序 → 降序 → 回自訂原始順序）
        // 監聽器掛在 span[data-sort] 上，避免點擊 th 空白處誤觸
        document.querySelectorAll("#watchlist-table [data-sort]").forEach(el => {
            el.addEventListener("click", (e) => {
                e.stopPropagation();
                const field = el.dataset.sort;
                if (WATCHLIST_SORT_STATE.field === field) {
                    if (WATCHLIST_SORT_STATE.asc === true) {
                        // 升序 → 降序
                        WATCHLIST_SORT_STATE.asc = false;
                    } else if (WATCHLIST_SORT_STATE.asc === false) {
                        // 降序 → 回自訂排序（原始 ids 陣列順序）
                        WATCHLIST_SORT_STATE.field = null;
                        WATCHLIST_SORT_STATE.asc = null;
                    }
                } else {
                    // 不同欄位 → 升序
                    WATCHLIST_SORT_STATE.field = field;
                    WATCHLIST_SORT_STATE.asc = true;
                }
                fetchAndRenderWatchlist();
                });
        });

        // 編輯按鈕 → 開啟管理 Modal
        const editTrigger = document.getElementById("watchlist-edit-trigger");
        if (editTrigger) {
            editTrigger.addEventListener("click", () => {
                if (typeof window.WatchlistManagerModal !== "undefined" && window.WatchlistManagerModal.open) {
                    window.WatchlistManagerModal.open();
                }
            });
        }
    }

    // ──────────────────────────────────────────
    // 10. Watchlist: populate dropdown
    // ──────────────────────────────────────────
    async function populateWatchlistSelectDropdown(ws) {
        const label = document.getElementById("watchlist-select-label");
        const panel = document.getElementById("watchlist-select-dropdown");
        if (!label || !panel) return;

        const lists = await ws.getAllLists();
        const active = await ws.getActiveListName();
        const listNames = Object.keys(lists);

        // 更新觸發按鈕上的文字
        if (active && lists[active]) {
            label.textContent = `${active} (${lists[active].length})`;
        } else if (listNames.length) {
            label.textContent = `${listNames[0]} (${lists[listNames[0]].length})`;
        } else {
            label.textContent = "尚無清單";
        }

        // 渲染 dropdown panel 內容（與 stock-modal.js 的 renderWatchlistDropdown style 一致）
        panel.innerHTML = "";
        if (!listNames.length) {
            panel.innerHTML = `<div class="px-3 py-1.5 text-xs text-slate-700 dark:text-slate-400">尚無自選清單</div>`;
            return;
        }

        listNames.forEach(name => {
            const count = lists[name].length;
            const isActive = (name === active);
            const row = document.createElement("div");
            row.className = "flex items-center gap-2 px-3 py-1.5 text-xs text-slate-800 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer";
            row.dataset.wlName = name;
            // active 標記：仿 stock-modal 的 span.watchlist-count 位置，放一個勾選圖示
            row.innerHTML = `
                <span class="w-3.5 h-3.5 flex items-center justify-center text-xs ${isActive ? "text-emerald-600 dark:text-emerald-500" : "text-transparent"}">✓</span>
                <span class="flex-1 truncate">${window.escapeHtml(name)}</span>
                <span class="text-slate-700 dark:text-slate-400 text-[11px]">${count}</span>
            `;
            panel.appendChild(row);
        });
    }

    // ──────────────────────────────────────────
    // 11. Watchlist: fetch & render
    // ──────────────────────────────────────────
    async function fetchAndRenderWatchlist() {
        const tbody = document.getElementById("watchlist-tbody");
        const dropdown = document.getElementById("watchlist-select-dropdown");
        if (!tbody || !dropdown) return;

        const ws = window.WatchlistStore;
        if (!ws) {
            tbody.innerHTML = `<tr><td colspan="6" class="text-center py-3 text-slate-700 dark:text-slate-400 text-[11px]">WatchlistStore 未載入</td></tr>`;
            return;
        }

        // 初始化自訂 dropdown
        await populateWatchlistSelectDropdown(ws);

        // 唯讀模式隱藏編輯按鈕
        const editTrigger = document.getElementById("watchlist-edit-trigger");
        const readOnly = ws.isReadOnly();
        if (editTrigger) {
            editTrigger.style.display = readOnly ? 'none' : '';
        }

        const ids = await ws.getActiveIds();
        if (!ids.length) {
            tbody.innerHTML = `<tr><td colspan="6" class="text-center py-3 text-slate-700 dark:text-slate-400 text-[11px]">尚無自選股</td></tr>`;
            return;
        }

        // 非同步載入 snapshot
        if (!_snapshotCache) {
            try {
                const res = await fetch("./api/snapshot.json");
                if (!res.ok) throw new Error("fetch failed");
                _snapshotCache = await res.json();
            } catch (e) {
                tbody.innerHTML = `<tr><td colspan="6" class="text-center py-3 text-rose-600 dark:text-rose-400 text-[11px]">snapshot 載入失敗</td></tr>`;
                return;
            }
        }

        const stocks = _snapshotCache.stocks || {};
        const rows = [];
        for (let i = 0; i < ids.length; i++) {
            const sid = ids[i];
            const s = stocks[sid];
            if (!s) continue;
            rows.push({
                _order: i,
                stock_id: sid,
                stock_name: s.n || "",
                close: s.c,
                change: s.d,
                change_pct: s.p,
                volume: s.v
            });
        }

        sortWatchlistRows(rows, WATCHLIST_SORT_STATE.field, WATCHLIST_SORT_STATE.asc);
        renderWatchlistTable(tbody, rows);
        updateSortIndicators();
    }

    // ──────────────────────────────────────────
    // 12. Watchlist: sorting
    // ──────────────────────────────────────────
    function sortWatchlistRows(rows, field, asc) {
        if (field === null) {
            rows.sort((a, b) => (a._order || 0) - (b._order || 0));
            return;
        }
        rows.sort((a, b) => {
            let va = a[field], vb = b[field];
            if (va == null) va = 0;
            if (vb == null) vb = 0;
            if (typeof va === "string") va = va.toLowerCase();
            if (typeof vb === "string") vb = vb.toLowerCase();
            if (va < vb) return asc ? -1 : 1;
            if (va > vb) return asc ? 1 : -1;
            return 0;
        });
    }

    // ──────────────────────────────────────────
    // 13. Watchlist: render table
    // ──────────────────────────────────────────
    function renderWatchlistTable(tbody, rows) {
        tbody.innerHTML = "";
        if (!rows.length) {
            tbody.innerHTML = `<tr><td colspan="6" class="text-center py-3 text-slate-700 dark:text-slate-400 text-[11px]">無符合資料</td></tr>`;
            return;
        }
        rows.forEach(r => {
            const closeStr = (r.close != null && !isNaN(r.close))
                ? Number(r.close).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                : "--";
            const changeStr = (r.change != null && !isNaN(r.change))
                ? (r.change > 0 ? "+" : "") + Number(r.change).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
                : "--";
            const pctStr = (r.change_pct != null && !isNaN(r.change_pct))
                ? (r.change_pct > 0 ? "+" : "") + Number(r.change_pct).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + "%"
                : "--";
            const volStr = (r.volume != null && !isNaN(r.volume))
                ? Number(r.volume).toLocaleString(undefined, { maximumFractionDigits: 0 })
                : "--";

            const changeCls = (r.change != null) ? (r.change > 0 ? "text-rose-500" : r.change < 0 ? "text-emerald-500" : "text-slate-800 dark:text-slate-300") : "text-slate-800 dark:text-slate-300";
            const pctCls = (r.change_pct != null) ? (r.change_pct > 0 ? "text-rose-500" : r.change_pct < 0 ? "text-emerald-500" : "text-slate-800 dark:text-slate-300") : "text-slate-800 dark:text-slate-300";

            const tr = document.createElement("tr");
            tr.className = "hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer";
            tr.dataset.stockId = r.stock_id;
            tr.innerHTML = `
                <td class="py-2 px-2 text-slate-800 dark:text-slate-300 font-mono">${window.escapeHtml(r.stock_id)}</td>
                <td class="py-2 px-2 text-slate-800 dark:text-slate-300">${window.escapeHtml(r.stock_name)}</td>
                <td class="py-2 px-2 text-right font-mono text-slate-800 dark:text-slate-300">${closeStr}</td>
                <td class="py-2 px-2 text-right font-mono ${changeCls}">${changeStr}</td>
                <td class="py-2 px-2 text-right font-mono ${pctCls}">${pctStr}</td>
                <td class="py-2 px-2 text-right font-mono text-slate-800 dark:text-slate-300">${volStr}</td>
            `;
            tbody.appendChild(tr);
        });
    }

    // ──────────────────────────────────────────
    // 14. Watchlist: sort indicator arrows
    // ──────────────────────────────────────────
    function updateSortIndicators() {
        document.querySelectorAll("#watchlist-table th").forEach(th => {
            const span = th.querySelector("[data-sort]");
            if (!span) return;
            const field = span.dataset.sort;
            // 清除該 span 內所有舊箭頭
            span.querySelectorAll(".sort-arrow").forEach(a => a.remove());

            if (WATCHLIST_SORT_STATE.field === field) {
                const arrow = document.createElement("span");
                arrow.className = "sort-arrow";
                arrow.textContent = WATCHLIST_SORT_STATE.asc ? "▲" : "▼";
                if (th.classList.contains("text-right")) {
                    // 靠右欄位：箭頭置於文字左側，避免靠右文字被推擠位移
                    arrow.className += " mr-1";
                    span.prepend(arrow);
                } else {
                    arrow.className += " ml-1";
                    span.appendChild(arrow);
                }
            }
        });
    }
});