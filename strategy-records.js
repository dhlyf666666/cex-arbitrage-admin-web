'use strict';

// 两组明细共用键盘操作，左右方向键在标签之间循环，Home 和 End 跳到首尾。
function moveRecordTab(event) {
    const tabs = Array.from(event.currentTarget.querySelectorAll('[role="tab"]'));
    const index = tabs.indexOf(event.target);
    const last = tabs.length - 1;
    const targets = {
        ArrowLeft: index ? index - 1 : last,
        ArrowRight: index === last ? 0 : index + 1,
        Home: 0,
        End: last
    };
    const next = tabs[targets[event.key]];
    if (!next) return;
    event.preventDefault();
    next.focus({ preventScroll: true });
    next.click();
}

/** 显示所选标签关联的面板，持续刷新数据时保留当前选择。 */
function selectDataTab(selected) {
    for (const button of selected.parentElement.querySelectorAll('[role="tab"]')) {
        const active = button === selected;
        button.setAttribute('aria-selected', String(active));
        button.tabIndex = active ? 0 : -1;
        document.getElementById(button.getAttribute('aria-controls')).hidden = !active;
    }
}

/** 通过搜索或键盘选中屏幕外的标签时，仅横向移动标签栏，保留页面纵向位置。 */
function setTabButtons(tabList, html) {
    if (!setHtml(tabList, html) || tabList.scrollWidth <= tabList.clientWidth) return;
    const active = tabList.querySelector('[aria-selected="true"], [aria-pressed="true"]');
    const end = active.offsetLeft + active.offsetWidth;
    if (active.offsetLeft < tabList.scrollLeft) tabList.scrollLeft = active.offsetLeft;
    if (end > tabList.scrollLeft + tabList.clientWidth) tabList.scrollLeft = end - tabList.clientWidth;
}

/** 窄屏表格的字段名直接取自对应列标题。 */
function labelRecordCells(table) {
    const headers = table.querySelectorAll('th');
    for (const cell of table.querySelectorAll('td:not([colspan])')) {
        cell.dataset.label = headers[cell.cellIndex].textContent;
    }
}

/** 更新表格内容，并在行有变更时同步更新窄屏字段名。 */
function setLabeledRows(id, html) {
    if (setHtml(id, html)) labelRecordCells(document.getElementById(id).closest('table'));
}

const RECORD_PAGE_SIZE = 20;
let recordsPage = null;

/** 进入汇总页时默认查看所有策略，使用独立的筛选和分页状态。 */
function openStrategyRecords() {
    recordsPage = { tab: 'positions', tabSelected: false, page: 1, snapshot: null, loading: false, failed: false };
    refreshStrategyRecords();
}

/** 离开页面时丢弃快照及筛选内容，使在途请求失效。 */
function closeStrategyRecords() {
    recordsPage = null;
    document.getElementById('records-filter-toggle').setAttribute('aria-expanded', 'false');
    document.getElementById('records-filters').classList.remove('expanded');
    document.getElementById('records-filters').reset();
    for (const name of ['strategy', 'venue', 'status', 'content', 'tabs']) {
        setHtml('records-' + name, '');
    }
    setText('records-total', '');
    setText('records-time', '');
}

/** 一次获取所有策略的同一份账本，刷新失败时保留上次成功的快照和时间。 */
async function refreshStrategyRecords() {
    const page = recordsPage;
    if (page.loading) return;
    page.loading = true;
    page.failed = false;
    renderStrategyRecords();
    try {
        const snapshot = await strategyRecordSource.request();
        if (recordsPage !== page) return;
        if (!Array.isArray(snapshot.strategies)) throw new Error('策略明细格式错误');
        const groups = groupStrategyRecords(snapshot);
        if (!page.snapshot && !page.tabSelected) {
            page.tab = Object.keys(groups).find(key => groups[key].length) || 'positions';
        }
        page.snapshot = snapshot;
        page.groups = groups;
    } catch (error) {
        page.failed = true;
    } finally {
        page.loading = false;
        if (recordsPage === page) renderStrategyRecords();
    }
}

/** 交易所订单号只在同所同币对下匹配，成交记录用关联订单号定位执行策略。 */
function recordOrderKey(leg, orderId) {
    return JSON.stringify([leg.exchange, leg.instrument, leg.symbol, orderId]);
}

/** 按执行编号合并重复回报，并收集包括回滚腿在内的原始订单关联。 */
function collectStrategyActivity(strategies) {
    const executions = new Map();
    const orderOwners = new Map();
    const candidates = [];
    for (const strategy of strategies) {
        const id = strategy.instance_id;
        for (const execution of strategy.recent_executions) {
            const key = execution.execution_id;
            if (!executions.has(key)) {
                executions.set(key, { ...execution, strategy_ids: [] });
            }
            const owners = executions.get(key).strategy_ids;
            if (!owners.includes(id)) owners.push(id);
            for (const leg of execution.legs) {
                if (!leg.exchange_order_id) continue;
                const order = recordOrderKey(leg, leg.exchange_order_id);
                if (!orderOwners.has(order)) orderOwners.set(order, new Set());
                orderOwners.get(order).add(id);
            }
        }
        // 同一机会在各策略的触发门槛不同，分别保留各自的判断。
        for (const candidate of strategy.recent_candidates) {
            const threshold = Number(strategy.min_net_spread_bps);
            const status = Number(candidate.net_edge_bps) >= threshold ? 'qualified' : 'below';
            candidates.push({ ...candidate, strategy_ids: [id], threshold, status });
        }
    }
    return { executions: [...executions.values()], candidates, orderOwners };
}

/** 将平台持仓和交易所记录分组，保留未关联记录，按时间从新到旧排列。 */
function groupStrategyRecords(snapshot) {
    const { executions, candidates, orderOwners } = collectStrategyActivity(snapshot.strategies);
    const byOrder = row => {
        const owners = orderOwners.get(recordOrderKey(row, row.order_id));
        if (!owners) return row;
        const matching = row.strategy_ids.filter(id => owners.has(id));
        return matching.length ? { ...row, strategy_ids: matching } : row;
    };
    const positions = snapshot.positions.map(row => ({ ...row, status: 'venue' }));
    const history = snapshot.history.map(row => ({ ...row, status: 'venue' }));
    for (const hedge of snapshot.hedges) {
        const row = { ...hedge, status: 'hedged' };
        if (hedge.status === 'open') positions.push(row);
        if (hedge.status === 'closed') history.push(row);
    }
    return {
        positions: positions.sort((a, b) => Number(b.notional_usd) - Number(a.notional_usd)),
        executions: executions.sort((a, b) => b.timestamp_ms - a.timestamp_ms),
        history: history.sort((a, b) => b.closed_at_ms - a.closed_at_ms),
        orders: snapshot.orders.map(byOrder).sort((a, b) => b.updated_at_ms - a.updated_at_ms),
        trades: snapshot.trades.map(byOrder),
        candidates: candidates.sort((a, b) => b.detected_at_ms - a.detected_at_ms),
        balances: snapshot.balances
    };
}

/** 返回记录涉及的所有市场，跨所持仓同时包含多头和空头交易所。 */
function recordMarkets(row) {
    if (row.legs) return row.legs;
    if (!row.short_exchange) return [row];
    return [row, { exchange: row.short_exchange, symbol: row.symbol }];
}

/** 统一币对输入格式，让 BTC/USDT、BTC-USDT 和 btcusdt 都能检索。 */
function normalizeRecordPair(value) {
    return String(value || '').toUpperCase().replace(/[\s/_-]/g, '');
}

/** 组合筛选要求交易所和币对命中同一条腿，避免跨腿误匹配。 */
function matchesRecord(row, filters) {
    if (filters.strategy && !row.strategy_ids.includes(filters.strategy)) return false;
    if (filters.status && recordStatusKey(filters.tab, row) !== filters.status) return false;
    if (!filters.venue && !filters.query) return true;
    return recordMarkets(row).some(market => {
        if (filters.venue && market.exchange !== filters.venue) return false;
        return normalizeRecordPair(market.symbol || market.asset).includes(filters.query);
    });
}

/** 每组记录按其实际字段分档，成交可选方向，余额可选币种用途。 */
function recordStatusKey(tab, row) {
    if (tab === 'trades') return row.side;
    if (tab === 'balances') return row.is_quote_currency ? 'quote' : 'base';
    return row.status;
}

/** 返回选项和表格共用的状态文案及颜色。 */
function recordStatus(tab, key) {
    if (tab === 'orders') return strategyRecordSource.orderStatus(key);
    const labels = {
        filled: [t('已成交', 'Filled'), 'tag-positive'],
        rolled_back: [t('已回滚', 'Rolled back'), 'tag-warning'],
        rollback_failed: [t('回滚失败', 'Rollback failed'), 'tag-negative'],
        rejected_by_risk: [t('风控拒绝', 'Risk rejected'), 'tag-negative'],
        qualified: [t('已达标', 'Qualified'), 'tag-positive'],
        below: [t('未达标', 'Below threshold'), ''],
        hedged: [t('策略对冲', 'Hedge'), 'tag-cyan'],
        venue: [t('交易所仓位', 'Exchange'), ''],
        buy: [t('买入', 'Buy'), 'tag-positive'],
        sell: [t('卖出', 'Sell'), 'tag-cyan'],
        quote: [t('计价币', 'Quote'), ''],
        base: [t('基础币', 'Base'), 'tag-cyan']
    };
    const [label, cls] = labels[key] || [key, ''];
    return { label, cls };
}

/** 按当前语言填充筛选项，刷新或切换语言时保留有效选择。 */
function setRecordOptions(id, title, options) {
    const select = document.getElementById('records-' + id);
    const previous = select.value;
    const rows = [['', title], ...options].map(([value, label]) =>
        `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`);
    setHtml(select, rows.join(''));
    select.value = options.has(previous) ? previous : '';
}

/** 名称重复时补上实例编号，确保下拉选项和表格中的同名策略可辨认。 */
function recordStrategyLabels(strategies) {
    const labels = new Map(strategies.map(s => [s.instance_id, localizeName(s.name)]));
    const counts = new Map();
    for (const name of labels.values()) counts.set(name, (counts.get(name) || 0) + 1);
    for (const [id, name] of labels) {
        if (counts.get(name) > 1) labels.set(id, name + ' · ' + id);
    }
    return labels;
}

/** 填充当前快照的所有策略与交易所，状态选项只使用当前标签下的记录。 */
function renderRecordFilters(page) {
    page.names = recordStrategyLabels(page.snapshot.strategies);
    const strategies = new Map();
    const venues = new Set();
    const statuses = new Map();
    for (const strategy of page.snapshot.strategies) {
        const name = page.names.get(strategy.instance_id);
        strategies.set(strategy.instance_id, `${name} · ${stageLabel(strategy.stage)}`);
    }
    for (const rows of Object.values(page.groups)) {
        for (const row of rows) {
            for (const market of recordMarkets(row)) venues.add(market.exchange);
        }
    }
    for (const row of page.groups[page.tab]) {
        const key = recordStatusKey(page.tab, row);
        if (!statuses.has(key)) statuses.set(key, recordStatus(page.tab, key).label);
    }
    const exchanges = new Map([...venues].sort().map(venue => [venue, venue.toUpperCase()]));
    setRecordOptions('strategy', t('全部策略', 'All strategies'), strategies);
    setRecordOptions('venue', t('全部交易所', 'All exchanges'), exchanges);
    const statusLabel = recordStatusTitle(page.tab);
    setText('records-status-label', statusLabel);
    setRecordOptions('status', t('全部' + statusLabel, 'All'), statuses);
    const balances = page.tab === 'balances';
    setText('records-query-label', balances ? t('币种', 'Asset') : t('币对', 'Pair'));
    document.getElementById('records-query').placeholder = balances ? 'BTC' : 'BTC / USDT';
}

/** 状态筛选名称和最后一列一致。 */
function recordStatusTitle(tab) {
    if (tab === 'trades') return t('方向', 'Side');
    if (['positions', 'history', 'balances'].includes(tab)) return t('类型', 'Type');
    return t('状态', 'Status');
}

/** 切换标签时保留策略、交易所与币对条件，重置当前分组独有的状态。 */
function changeStrategyRecordTab(tab) {
    // 从菜单直接指定默认标签时也要保留选择，防止首个快照改为其他非空标签。
    recordsPage.tabSelected = true;
    if (recordsPage.tab === tab) return;
    // 币种与币对搜索项的语义不同，切换时避免无关条件遮住余额。
    if (tab === 'balances' || recordsPage.tab === 'balances') {
        document.getElementById('records-query').value = '';
    }
    document.getElementById('records-status').value = '';
    recordsPage.tab = tab;
    recordsPage.page = 1;
    renderStrategyRecords();
    document.getElementById('records-tab-' + tab).focus({ preventScroll: true });
}

/** 渲染页头、加载状态和当前分组，筛选与翻页只更新表格。 */
function renderStrategyRecords() {
    const page = recordsPage;
    // 搜索命中的标签和明细页共用名称及顺序。
    const tabs = strategyRecordSource.tabs;
    const tabList = document.getElementById('records-tabs');
    tabList.setAttribute('aria-label', t('策略明细', 'Strategy records'));
    const tabHtml = Object.entries(tabs).map(([key, [zh, en]]) => `
        <button type="button" role="tab" id="records-tab-${key}" aria-controls="records-content"
            aria-selected="${key === page.tab}" tabindex="${key === page.tab ? 0 : -1}" onclick="changeStrategyRecordTab('${key}')">
            ${t(zh, en)}
        </button>`).join('');
    setTabButtons(tabList, tabHtml);
    const content = document.getElementById('records-content');
    content.setAttribute('aria-labelledby', 'records-tab-' + page.tab);
    content.setAttribute('aria-busy', String(page.loading));
    document.getElementById('records-refresh').disabled = page.loading;
    document.getElementById('records-filters').hidden = !page.snapshot;
    document.getElementById('records-filter-toggle').hidden = !page.snapshot;
    const notice = page.failed ? t('加载失败，请刷新重试', 'Could not load records. Retry with Refresh.') : '';
    const loading = t('正在加载明细…', 'Loading records…');
    if (!page.snapshot) {
        setText('records-total', page.loading ? loading : notice);
        document.getElementById('records-pages').hidden = true;
        return;
    }
    const updated = t('快照时间 ', 'Snapshot ') + fmtTime(page.snapshot.updated_at_ms);
    setText('records-time', [page.loading ? loading : notice, updated].filter(Boolean).join(' · '));
    renderRecordFilters(page);
    renderFilteredRecords();
}

/** 窄屏下按需展开筛选条件，为明细留出首屏空间。 */
function toggleRecordFilters() {
    const expanded = document.getElementById('records-filters').classList.toggle('expanded');
    document.getElementById('records-filter-toggle').setAttribute('aria-expanded', String(expanded));
}

/** 选择筛选条件后回到第一页。 */
function filterStrategyRecords() {
    recordsPage.page = 1;
    renderFilteredRecords();
}

/** 清除所有筛选项，保留当前标签。 */
function clearRecordFilters() {
    document.getElementById('records-filters').reset();
    filterStrategyRecords();
}

/** 翻页后将首条记录移入可视区域，长列表无需手动回滚。 */
function pageStrategyRecords(offset) {
    recordsPage.page += offset;
    renderFilteredRecords();
    const content = document.getElementById('records-content');
    content.focus({ preventScroll: true });
    document.getElementById('records-tabs').scrollIntoView({ block: 'start' });
}

/** 对整份快照先筛选再分页，显示命中范围及总数。 */
function renderFilteredRecords() {
    const { tab, groups, names } = recordsPage;
    const filters = {
        tab,
        strategy: document.getElementById('records-strategy').value,
        venue: document.getElementById('records-venue').value,
        query: normalizeRecordPair(document.getElementById('records-query').value),
        status: document.getElementById('records-status').value
    };
    const filterCount = [filters.strategy, filters.venue, filters.query, filters.status].filter(Boolean).length;
    const filterTitle = t('筛选', 'Filters');
    setText('records-filter-toggle', filterCount ? filterTitle + ' · ' + filterCount : filterTitle);
    const matches = groups[tab].filter(row => matchesRecord(row, filters));
    const total = matches.length;
    const pages = Math.max(1, Math.ceil(total / RECORD_PAGE_SIZE));
    const page = Math.min(pages, Math.max(1, recordsPage.page));
    recordsPage.page = page;
    const start = (page - 1) * RECORD_PAGE_SIZE;
    const end = Math.min(start + RECORD_PAGE_SIZE, total);
    const count = t(`共 ${total} 条`, `${total} records`);
    const range = pages > 1 ? `${start + 1}–${end} / ${total}` : count;
    const scoped = !['executions', 'candidates'].includes(tab);
    const scopeHint = t('按当前绑定范围关联，共享记录只列一次', 'Matched by current bindings. Shared records appear once.');
    const activityHint = t('各策略保留的近期记录', 'Recent records retained per strategy');
    const hint = scoped ? scopeHint : activityHint;
    setText('records-total', `${range} · ${hint}`);
    document.getElementById('records-pages').hidden = pages === 1;
    document.getElementById('records-prev').disabled = page === 1;
    document.getElementById('records-next').disabled = page === pages;
    setText('records-index', `${page} / ${pages}`);
    const rows = matches.slice(start, end);
    const empty = groups[tab].length ? t('没有符合筛选条件的记录', 'No matching records') : t('暂无记录', 'No records yet');
    setHtml('records-content', rows.length ? strategyRecordTable(tab, rows, names) : `<p class="records-empty">${empty}</p>`);
}

/** 关联策略只列一次，多套策略共用时可展开查看完整名单。 */
function recordStrategyNames(row, names) {
    const labels = row.strategy_ids.map(id => escapeHtml(names.get(id) || id));
    if (!labels.length) return `<span class="muted">${t('未关联', 'Unlinked')}</span>`;
    if (labels.length === 1) return labels[0];
    const title = t(`共享 · ${labels.length} 套`, `Shared · ${labels.length}`);
    return `<details><summary>${title}</summary>${labels.join('<br>')}</details>`;
}

/** 明细横跨多天，同时展示交易日期和本地时间。 */
function recordTime(ms) {
    if (!ms) return '—';
    const date = new Date(ms);
    const day = date.toLocaleDateString(isEn() ? 'en-US' : 'zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
    return `${fmtTime(ms)}<small>${day}</small>`;
}

/** 保留盈亏正负符号，并通过颜色辅助区分。 */
function recordPnl(value) {
    const amount = Number(value);
    let color = 'muted';
    if (amount > 0) color = 'pos';
    if (amount < 0) color = 'neg';
    return `<strong class="mono ${color}">${amount > 0 ? '+' : ''}$${fmtNum(amount, 4)}</strong>`;
}

/** 将当前币对与对应交易所放在同一格，跨所持仓按腿顺序列出。 */
function recordMarket(row) {
    const venues = new Set(recordMarkets(row).map(leg => leg.exchange.toUpperCase()));
    return `<strong>${escapeHtml(row.symbol || row.asset)}</strong><small>${escapeHtml([...venues].join(' / '))}</small>`;
}

/** 按执行顺序展示各腿的交易所、币对、价格与成交量，单独标明回滚腿。 */
function recordLegs(legs) {
    return legs.map(leg => {
        const side = leg.side === 'buy' ? t('买', 'Buy') : t('卖', 'Sell');
        const prefix = leg.is_rollback ? t('回滚 · ', 'Rollback · ') : '';
        const price = leg.expected_price ?? leg.avg_fill_price;
        const quantity = leg.filled_qty ?? leg.quantity;
        const venue = escapeHtml(leg.exchange.toUpperCase());
        return `<div>${prefix}${side} ${venue} ${escapeHtml(leg.symbol)} · $${fmtNum(price, 4)} × ${escapeHtml(quantity)}</div>`;
    }).join('') || '—';
}

/** 展示对冲双腿价格或交易所单腿价格，已平仓取平仓价。 */
function recordPrices(row) {
    if (row.status === 'venue') {
        const direction = escapeHtml(row.direction);
        return `${direction} $${fmtNum(row.entry_price, 4)} → $${fmtNum(row.exit_price ?? row.mark_price, 4)}`;
    }
    const long = `${t('多', 'Long')} $${fmtNum(row.entry_spot_price, 4)} → $${fmtNum(row.current_spot_price, 4)}`;
    const short = `${t('空', 'Short')} $${fmtNum(row.entry_perp_price, 4)} → $${fmtNum(row.current_perp_price, 4)}`;
    return `${long}<br>${short}`;
}

/** 表头与取值函数成对定义，窄屏卡片复用同一组字段名。 */
function strategyRecordColumns(tab) {
    const time = [t('时间', 'Time'), r => recordTime(r.timestamp_ms)];
    const market = [t('币对 / 交易所', 'Pair / Venue'), recordMarket];
    const notional = [t('名义本金', 'Notional'), r => '$' + fmtNum(r.notional_usd, 2)];
    const pnl = [t('已实现盈亏', 'Realized PnL'), r => recordPnl(r.realized_pnl_usd)];
    const legs = [t('交易明细', 'Legs'), r => recordLegs(r.legs)];
    if (tab === 'executions') return [
        time, legs,
        [t('耗时', 'Latency'), r => `${fmtNum(r.total_latency_us / 1000, 1)} ms`],
        [t('手续费', 'Fees'), r => '$' + fmtNum(r.total_fees_usd, 4)], pnl
    ];
    if (tab === 'candidates') return [
        [t('发现时间', 'Detected'), r => recordTime(r.detected_at_ms)], legs, notional,
        [t('净差价', 'Spread'), r => `${fmtNum(r.net_edge_bps, 2)} bps`],
        [t('开单门槛', 'Threshold'), r => `${fmtNum(r.threshold, 2)} bps`]
    ];
    if (tab === 'orders') return [
        [t('更新时间', 'Updated'), r => recordTime(r.updated_at_ms || r.created_at_ms)], market,
        [t('方向 / 订单号', 'Side / ID'), r => `${escapeHtml(r.side.toUpperCase())}<small>#${escapeHtml(r.order_id)}</small>`],
        [t('已成 / 委托量', 'Filled / Qty'), r => `${escapeHtml(r.executed_qty)} / ${escapeHtml(r.orig_qty)}`],
        [t('委托价 / 均价', 'Price / Avg'), r => `$${fmtNum(r.price, 4)} / $${fmtNum(r.avg_fill_price, 4)}`], notional
    ];
    if (tab === 'trades') return [
        time, market,
        [t('价格 × 数量', 'Price × Qty'), r => `$${fmtNum(r.price, 4)} × ${escapeHtml(r.qty)}`],
        [t('手续费', 'Fee'), r => `${fmtNum(r.fee, 5)} ${escapeHtml(r.fee_asset)}`], pnl,
        [t('成交号', 'Trade ID'), r => escapeHtml(r.trade_id)]
    ];
    if (tab === 'balances') return [
        [t('币种 / 交易所', 'Asset / Venue'), recordMarket],
        [t('现货数量', 'Amount'), r => escapeHtml(r.amount)],
        [t('参考价', 'Price'), r => '$' + fmtNum(r.usd_price, 6)],
        [t('估值', 'Value'), r => '$' + fmtNum(r.usd_value, 2)]
    ];
    const size = [t('数量 / 名义本金', 'Qty / Notional'), r => {
        const quantity = r.base_qty ?? r.closed_qty ?? r.quantity;
        return `${escapeHtml(quantity)}<small>$${fmtNum(r.notional_usd, 2)}</small>`;
    }];
    const funding = [t('资金费', 'Funding'), r => recordPnl(r.accrued_funding_usd ?? r.cumulative_funding_usd)];
    if (tab === 'history') return [
        [t('平仓时间', 'Closed'), r => recordTime(r.closed_at_ms)], market,
        [t('开仓 → 平仓', 'Entry → Exit'), recordPrices], size, funding,
        [pnl[0], r => recordPnl(r.net_pnl_usd ?? r.realized_pnl_usd)],
        [t('平仓原因', 'Reason'), r => escapeHtml(r.close_reason || '—')]
    ];
    return [
        market, [t('开仓 → 现价', 'Entry → Mark'), recordPrices], size, funding,
        [t('浮动净盈亏', 'Unrealized PnL'), r => recordPnl(r.net_pnl_usd ?? r.unrealized_pnl_usd)]];
}

/** 只生成当前页的明细行，所有外部文本在写入 HTML 前转义。 */
function strategyRecordTable(tab, rows, names) {
    const columns = strategyRecordColumns(tab);
    const owned = ['executions', 'candidates'].includes(tab);
    const heading = owned ? t('策略', 'Strategy') : t('关联策略', 'Related strategies');
    columns.splice(1, 0, [heading, row => recordStrategyNames(row, names)]);
    columns.push([recordStatusTitle(tab), row => {
        const status = recordStatus(tab, recordStatusKey(tab, row));
        return `<span class="tag ${status.cls}">${escapeHtml(status.label)}</span>`;
    }]);
    const headers = columns.map(([title]) => `<th scope="col">${title}</th>`).join('');
    const body = rows.map(row => {
        const cells = columns.map(([title, value]) => `<td data-label="${title}">${value(row)}</td>`);
        return `<tr>${cells.join('')}</tr>`;
    }).join('');
    return `<table><thead><tr>${headers}</tr></thead><tbody>${body}</tbody></table>`;
}
