import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(ROOT, 'admin.js'), 'utf8');

// 1. Must contain enterprise login gate & full user/session modals
assert.ok(html.includes('id="auth-login-screen"'), 'Missing enterprise login gate');
assert.ok(html.includes('id="modal-user"'), 'Missing operator account provisioning modal');
assert.ok(html.includes('id="modal-reset-pwd"'), 'Missing password reset modal');
assert.ok(html.includes('id="modal-change-pwd"'), 'Missing self password change modal');
assert.ok(js.includes('Authorization'), 'Missing Bearer token Authorization header');

// 2. Must contain complete bilingual 10-strategy production deployment specs (prereq, latency, minCapital, defaultCfg) & algorithm leaderboard
for (const stratKey of [
    'spatial_taker_taker',
    'spatial_maker_taker',
    'perp_spatial_taker',
    'perp_basis_mean_reversion',
    'derivatives_funding_lifecycle',
    'cross_perp_funding_arb',
    'auto_graph_triangular',
    'stablecoin_bridge_fx',
    'vip_volume_rebalance_assist',
    'dislocation_wick_sniper',
    'quant_xs_momentum',
    'quant_obi_reversal',
    'quant_vol_breakout',
    'quant_ml_gbdt',
    'quant_hl_cascade'
]) {
    assert.ok(js.includes(stratKey), `Missing strategy guide definition for ${stratKey}`);
}
assert.ok(
    html.includes('id="adm-algo-leaderboard-tbody"')
        && html.includes('id="adm-quant-feature-panel"')
        && js.includes('function renderAdminAlgorithmLeaderboard(')
        && js.includes('function renderAdminQuantFeatureStore(')
        && js.includes('async function deployObservationMatrix('),
    'Missing admin per-algorithm leaderboard, quant feature store panel, or deployObservationMatrix handler'
);
assert.ok(js.includes('STRATEGY_DEPLOY_SPECS') && js.includes('STRATEGY_DEPLOY_SPECS_EN'), 'Missing bilingual production deployment specs');
assert.ok(js.includes('guide-specs-panel'), 'Missing strategy deployment specs panel renderer');

// 3. Must NOT contain any UI database URL/driver/pool configuration forms or runtime hot-switch API calls (DB is strictly env-driven with SQLite default)
for (const removedDbUi of [
    'id="db-driver"',
    'id="db-url"',
    'id="db-max-conns"',
    'id="db-timeout-ms"',
    'id="db-fallback-sqlite"',
    'testDatabaseConnection',
    'saveDatabaseConfig',
    '/api/admin/database/test',
    '/api/admin/database/config'
]) {
    assert.ok(!html.includes(removedDbUi), `Removed DB config UI '${removedDbUi}' still present in admin-web index.html`);
    assert.ok(!js.includes(removedDbUi), `Removed DB config logic '${removedDbUi}' still present in admin.js`);
}
assert.ok(html.includes('id="sys-storage-badge"') && html.includes('id="side-db-badge"'), 'Missing read-only storage engine indicator badge');

// 4. Must contain 3D (Primary Exchange + Target Arbitrage Exchanges x Symbol x Strategy) binding controls in Strategy Instance modal
assert.ok(
    html.includes('id="inst-archetype"')
        && html.includes('id="inst-primary-acc"')
        && html.includes('id="inst-target-acc-checkboxes"')
        && html.includes('id="inst-acc-checkboxes"'),
    'Missing Primary/Target Exchange role binding controls in Strategy modal'
);
assert.ok(
    js.includes('primary_account_id: primaryAccountId')
        && js.includes('target_account_ids: targetAccountIds')
        && js.includes('account_ids: accountIds')
        && js.includes('deleteInstance('),
    'Missing primary/target account role persistence or deleteInstance handler'
);

// 币对查询和各交易所同步结果独立切换，默认展示币对列表。
assert.ok(
    html.includes('id="asset-wallets-tbody"')
        && html.includes('id="filter-catalog-inst"')
        && html.includes('id="adm-catalog-tab-pairs" aria-selected="true"')
        && html.includes('id="panel-venue-sync-center" role="tabpanel" aria-labelledby="adm-catalog-tab-sync" tabindex="0" hidden')
        && html.includes('id="venue-sync-tbody"')
        && html.includes('id="pair-matrix-tbody"')
        && html.includes('id="rule-listing-matrix-bar"'),
    'Missing wallets, sync status tab, or pair matrix'
);
assert.ok(
    js.includes('setAssetWalletStatus(')
        && js.includes('renderAssetWalletsTable(')
        && js.includes('quote_deposit_enabled')
        && js.includes('renderVenueSyncTable(')
        && js.includes('/api/admin/catalog/pairs'),
    'Missing independent per-coin deposit/withdrawal handlers, venue sync table, or aggregated pair search'
);

// 6. Must prevent silent duplicate pair/account overwrite on Create and display Layer-1 rule restriction badges on Strategy rows
assert.ok(html.includes('id="rule-dup-banner"') && js.includes('onRuleSymbolInput(') && js.includes('/api/admin/rules?mode=create'), 'Missing duplicate pair rule protection');
assert.ok(js.includes('diagnoseInstanceAgainstRules(') && js.includes('jumpToCreateStrategyForSymbol('), 'Missing Layer-1 rule impact diagnosis on Strategy rows');

// 6b. Must include Recommended Region & Server Timezone auto-detection column in Exchange Accounts table
assert.ok(html.includes('<th>推荐地区</th>'), 'Missing 推荐地区 column header in Exchange Accounts table');
assert.ok(js.includes('resolveAccountRegionView(') && js.includes('triggerAutoAccountDiagnosticsIfNeeded('), 'Missing exchange region & timezone auto-detection renderer');

// 6c. Must include full Hotcoin Global exchange integration across accounts, transfers, fault isolation, directional blocks & region profile
assert.ok(
    html.includes('<option value="hotcoin">Hotcoin (热币 Global)</option>')
        && html.includes('<option value="hotcoin">仅看 Hotcoin (热币)</option>')
        && html.includes("toggleVenueIsolation('hotcoin')")
        && html.includes('value="binance->hotcoin"'),
    'Missing Hotcoin Global options in admin-web index.html'
);
assert.ok(
    js.includes("hotcoin: 'ap-southeast-1'")
        && js.includes("'Hotcoin Global Master'")
        && js.includes("'HOTCOIN'"),
    'Missing Hotcoin Global region mapping or localization in admin.js'
);

// 6d. Must include full Hyperliquid L1 & HLP Vault integration (EIP-712 credential labels, 4-day lockup guard, quant_hl_cascade)
assert.ok(
    html.includes('<option value="hyperliquid">Hyperliquid (链上 L1 订单簿)</option>')
        && html.includes('id="panel-hlp-vault"')
        && html.includes('id="hlp-confirm-lockup"')
        && html.includes('value="quant_hl_cascade"'),
    'Missing Hyperliquid L1 account option, HLP Vault panel, 4-day lockup checkbox, or quant_hl_cascade archetype in admin-web index.html'
);
assert.ok(
    js.includes("hyperliquid: 'ap-northeast-1'")
        && js.includes('/api/admin/treasury/hlp-vault/transfer')
        && js.includes('function renderHlpVaultCard(')
        && js.includes('14 大算法')
        && html.includes('onclick="deployObservationMatrix()">部署 14 套影子策略</button>')
        && !js.includes('apiJson(')
        && !/\btoast\(/.test(js),
    'Missing Hyperliquid/14-algo copy, deploy button, or found undefined apiJson/toast helper call in admin.js'
);

// 7. Must contain ZERO observation-desk views, ZERO portal switchers, ZERO simulated role dropdowns
for (const forbidden of ['view-desk-', 'rbac-role-select', 'X-Simulated-Role', 'portal-switcher', 'switchPortal']) {
    assert.ok(!html.includes(forbidden), `Forbidden artifact '${forbidden}' found in admin-web index.html`);
    assert.ok(!js.includes(forbidden), `Forbidden artifact '${forbidden}' found in admin.js`);
}

// 8. Must include Vercel / Cloudflare Pages static build configuration (`vercel.json` + `scripts/build-static.mjs`)
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const vercelCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
assert.equal(pkg.scripts?.build, 'node scripts/build-static.mjs', 'Missing npm run build script in package.json');
assert.equal(vercelCfg.outputDirectory, 'dist', 'vercel.json outputDirectory must point to dist');
assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'build-static.mjs')), 'Missing scripts/build-static.mjs');

// 9. Security audit regressions: block ?api= URL hijack, enforce escapeHtml & ephemeral ws-ticket
assert.ok(!js.includes("_searchParams.get('api')"), 'Must NOT auto-overwrite adminApiOrigin from ?api= query parameter');
assert.ok(js.includes('function escapeHtml(') && js.includes('/api/auth/ws-ticket'), 'Missing escapeHtml helper or one-time ws-ticket handshake');

// 10. Apple HIG 2-Level Accordion Sidebar & Single-Purpose Split Pages (Zero Horizontal Sub-Tab Bars)
for (const groupKey of ['sgrp-strategies', 'sgrp-exchanges', 'sgrp-capital', 'sgrp-risk', 'sgrp-system']) {
    assert.ok(html.includes(`id="${groupKey}"`), `Missing 2-level accordion sidebar group '${groupKey}'`);
}
for (const splitViewId of [
    'view-adm-instances',
    'view-adm-leaderboard',
    'view-adm-quant-ml',
    'view-adm-wallets',
    'view-adm-precision',
    'view-adm-ceiling',
    'view-adm-placement'
]) {
    assert.ok(html.includes(`id="${splitViewId}"`), `Missing dedicated single-purpose view '${splitViewId}'`);
}
assert.ok(
    !html.includes('id="adm-hub-subnav"')
        && html.includes('id="modal-guide-cat-tabs"')
        && html.includes('id="modal-seg-strategy-guide"')
        && js.includes('function toggleSidebarGroup(')
        && js.includes('GUIDE_CATEGORY_GROUPS')
        && js.includes('ADMIN_MENU_GROUPS'),
    'Must use 2-level accordion sidebar and grouped 1-click strategy guide tabs'
);

// 11. Exchange Account API Key live verification controls (both table row button & modal test button + result card)
assert.ok(
    html.includes('id="btn-test-acc-creds"')
        && html.includes('id="acc-test-result-box"')
        && js.includes('async function testModalAccountCredentials(')
        && js.includes('async function testSavedAccountCredentials(')
        && js.includes('/api/admin/accounts/test-credentials'),
    'Missing Exchange Account API key test buttons or /api/admin/accounts/test-credentials wiring'
);

// 12. Mandatory Google Authenticator (TOTP) 2FA login & reset UI + zero external QR secret leak + background WS hibernation
assert.ok(
    html.includes('id="login-totp-panel"')
        && html.includes('id="totp-qr-svg-wrap"')
        && html.includes('id="login-totp-code"')
        && html.includes('<th>GA 双重认证</th>')
        && js.includes('function renderLocalQrSvg(')
        && js.includes('async function submitAdminTotpVerify(')
        && js.includes('async function resetUserTotpBinding(')
        && js.includes('/api/auth/totp/verify')
        && js.includes('/reset-totp')
        && js.includes('handleAdminVisibilityChange'),
    'Missing Google Authenticator 2FA binding/verify/reset UI or background WS hibernation'
);
assert.ok(
    !js.includes('qrserver.com') && !js.includes('chart.googleapis.com'),
    'TOTP QR generator must be 100% local SVG without leaking secrets to external QR image services'
);

// 13. 实盘运行看板和策略详情均在工作区显示。
assert.ok(
    html.includes('id="view-adm-live-monitor"')
        && html.includes('id="adm-live-cards-grid"')
        && html.includes('<section id="strategy-detail"')
        && html.includes('id="strategy-back"')
        && !html.includes('id="modal-instance-detail"')
        && js.includes('function renderAdminLiveMonitor(')
        && js.includes('function openStrategyPage(')
        && js.includes('function sendWsViewSubscription(')
        && js.includes("op: 'subscribe'")
        && js.includes('incoming._partial'),
    'Missing live strategy monitor, detail page or view-scoped WebSocket subscription'
);

// 14. Exchange Orders, Trade Fills & Live Positions Sync view & manual trigger endpoint
assert.ok(
    html.includes('id="view-adm-exchange-ledger"')
        && html.includes('id="adm-exl-positions-tbody"')
        && html.includes('id="adm-exl-orders-tbody"')
        && html.includes('id="adm-exl-trades-tbody"')
        && js.includes('function renderAdminExchangeLedger(')
        && js.includes('async function syncExchangeLedgerNow(')
        && js.includes('/api/admin/exchange-ledger/sync'),
    'Missing Admin Exchange Orders, Fills & Positions view or manual sync handler'
);

// 15. Strategy Stop/Start, Emergency Stop-Loss, Single/Batch Position Close, Spot Balance & Sell controls
assert.ok(
    js.includes('async function toggleInstanceEnabled(')
        && js.includes('async function stopAndUnwindInstance(')
        && js.includes('async function closeInstancePositions(')
        && js.includes('async function sellInstanceSpot(')
        && js.includes('function buildStrategyOpenPositionsPanelHtml(')
        && js.includes('function buildStrategySpotBalancesPanelHtml(')
        && js.includes('function buildStrategyDetailHistoryTabHtml(')
        && js.includes('/close-positions')
        && js.includes('/sell-spot'),
    'Missing strategy stop/start, position close, spot balance sell, or detail history tabs'
);

// 16. Per-Strategy Independent Loss Protection controls, progress meter & re-arm action
assert.ok(
    html.includes('id="inst-max-loss"')
        && html.includes('id="inst-loss-action"')
        && html.includes('id="inst-loss-hint"')
        && js.includes('function updateInstLossHint(')
        && js.includes('function buildLiveLossGuardSectionHtml(')
        && js.includes('function buildInstanceLossGuardTagsHtml(')
        && js.includes('loss_protection_action')
        && js.includes('loss_guard_tripped')
        && js.includes('max_loss_usd'),
    'Missing per-strategy independent loss protection controls or status views in admin-web'
);

// 同时显示两套策略，验证每套都有独立的详情和启停入口，保护停机告警无需展开即可见。
const cards = { querySelectorAll: () => [] };
const counter = {};
const elements = { 'adm-live-cards-grid': cards, 'adm-lm-count': counter };
const monitor = {
    URLSearchParams,
    window: { location: new URL('http://localhost/'), addEventListener() {} },
    localStorage: { getItem: () => null },
    document: {
        activeElement: { closest: () => null, getAttribute: () => null },
        getElementById: id => elements[id]
    }
};
const recordsJs = fs.readFileSync(path.join(ROOT, 'strategy-records.js'), 'utf8');
runInNewContext(recordsJs, monitor);
runInNewContext(js, monitor);

// 每个业务页面只对应一个导航入口，搜索结果能定位到同页的实际数据标签。
const navigation = runInNewContext('menuPages', monitor);
const viewIds = Array.from(html.matchAll(/<section id="view-([^"]+)"/g), match => match[1]);
assert.equal(navigation.size, viewIds.length);
for (const view of viewIds) {
    const page = navigation.get(view);
    assert.ok(page, view);
    assert.equal(html.split(`data-view="${view}"`).length, 2, view);
    const group = html.split(`id="${page.groupId}-pages"`)[1].split('</div>')[0];
    assert.ok(group.includes(`data-view="${view}"`), view);
    for (const tab of Object.keys(page.tabs || {})) {
        if (view.endsWith('-strategy-records')) continue;
        const selector = view.endsWith('-exchange-ledger') ? `data-sec="${tab}"` : `id="${view}-tab-${tab}"`;
        assert.ok(html.includes(selector), selector);
    }
}

// 搜索回车打开首个匹配结果，页名与某个标签同时命中时直达该标签。
const shortcuts = [
    ['回滚', 'adm-strategy-records', 'executions'],
    ['交易所订单', 'adm-exchange-ledger', 'orders'],
    ['  Rollback  ', 'adm-strategy-records', 'executions'],
    ['密钥', 'adm-accounts', 'access'],
    ['手续费率', 'adm-accounts', 'fees'],
    ['行情状态', 'adm-accounts', 'feeds'],
    ['网络测速', 'adm-accounts', 'network'],
    ['币对列表', 'adm-catalog', 'pairs'],
    ['同步状态', 'adm-catalog', 'sync'],
    ['登录会话', 'adm-users', 'sessions'],
    ['审计日志', 'adm-system', 'audit'],
    ['模拟演练', 'adm-wizard', 'drills'],
    ['模板', 'adm-wizard', 'templates'],
    ['HLP', 'adm-treasury', 'vault'],
    ['划转记录', 'adm-treasury', 'history'],
    ['全部平仓', 'adm-treasury', 'positions']
];
for (const [term, view, tab] of shortcuts) {
    const [first] = monitor.findMenuMatches(term);
    assert.equal(first.view, view, term);
    assert.equal(first.tab, tab, term);
}
assert.equal(monitor.findMenuMatches('   ').length, 0);
assert.equal(monitor.findMenuMatches('未收录的菜单名称').length, 0);

// 每行的长来源、异常信息与同步按钮分别展示，刷新时仅禁用正在同步的交易所。
const syncTable = { querySelectorAll: () => [] };
elements['venue-sync-tbody'] = { closest: () => syncTable };
elements['venue-sync-summary'] = {};
elements['catalog-global-totals'] = {};
monitor.renderVenueSyncTable();
assert.equal(elements['venue-sync-tbody'].innerHTML.match(/<tr>/g).length, 6);
assert.equal(elements['venue-sync-summary'].textContent, '0/6');
monitor.venues = [
    { exchange: 'okx', synced: true, spot_pairs_count: 16, sync_source: 'okx_v5_public+asset_currencies' },
    { exchange: 'hotcoin', last_error: '超时 <retry>', spot_pairs_count: 20, sync_source: 'hotcoin_rest+perp_ws+currencies' }
];
runInNewContext("catalogVenueStatusesCache = venues; _syncingVenues.add('okx')", monitor);
monitor.renderVenueSyncTable();
const syncHtml = elements['venue-sync-tbody'].innerHTML;
assert.equal(elements['venue-sync-summary'].textContent, '1 待处理');
assert.match(elements['catalog-global-totals'].textContent, /现货 36 对/);
assert.match(syncHtml, /hotcoin_rest\+perp_ws\+currencies/);
assert.match(syncHtml, /超时 &lt;retry&gt;/);
assert.match(syncHtml, /data-exchange="okx" disabled/);
assert.doesNotMatch(syncHtml, /data-exchange="hotcoin" disabled/);
runInNewContext('catalogVenueStatusesCache = []; _syncingVenues.clear()', monitor);

// 资金与持仓操作独立于演练，保留原有交易权限和全平确认。
const wizard = html.split('id="view-adm-wizard"')[1].split('</section>')[0];
const treasury = html.split('id="adm-treasury-positions"')[1].split('</section>')[0];
for (const action of ['closeAllPositions', 'sweepDust', 'settleFundingCycle']) {
    assert.ok(!wizard.includes(action));
    assert.ok(treasury.includes(`data-perm="strategy_edit" onclick="${action}()"`));
}

monitor.renderAdminLiveMonitor({
    live_strategies: [
        { instance_id: 'first', name: '策略一', enabled: true },
        { instance_id: 'second', name: '策略二', enabled: false, loss_guard_tripped: true }
    ]
});
assert.equal(counter.textContent, '1 / 2 运行中');
assert.equal(cards.innerHTML.match(/openStrategyPage\(/g).length, 2);
assert.match(cards.innerHTML, /class="live-strat-card" data-strategy="second"/);
assert.doesNotMatch(cards.innerHTML, /<details|<summary/);
assert.equal(cards.innerHTML.match(/toggleInstanceEnabled\(/g).length, 2);
assert.match(cards.innerHTML, /role="alert"/);
assert.match(cards.innerHTML, /解除保护并启动/);

// 长币对清单在配置页逐项展示，列表只保留概要和入口。
const strategy = {
    instance_id: 'first', name: '套利策略', enabled: true, symbols: ['ETH/USDT', 'BTC/USDT'],
    stage: 'production_live', archetype: 'spatial_taker_taker', account_ids: ['first'], realized_pnl_usd: 0
};
const strategyRow = monitor.buildAdminInstanceRowHtml(strategy, new Map(), []);
assert.doesNotMatch(strategyRow, /<details|<summary|BTC\/USDT|deleteInstance/);
assert.match(strategyRow, /data-section="config"/);
const configHtml = monitor.buildStrategyConfiguration(strategy, {
    accounts: [{ account_id: 'first', exchange: 'okx', enabled: true }],
    rules: [{ symbol: 'BTC/USDT', enabled: false }]
});
assert.match(configHtml, /ETH\/USDT/);
assert.match(configHtml, /BTC\/USDT · 币对已停用/);
assert.match(configHtml, /data-perm="strategy_edit"[\s\S]*?deleteInstance/);

// 取消停止确认后，应留在原页面且不发起交易请求。
let stopPrompt;
monitor.confirm = message => {
    stopPrompt = message;
    return false;
};
monitor.apiFetch = () => assert.fail('取消确认后不应发起请求');
monitor.showToast = message => assert.fail(message);
await monitor.toggleInstanceEnabled('first', false);
assert.match(stopPrompt, /已有持仓将保留/);
await monitor.closeAllPositions();
assert.match(stopPrompt, /全部实盘永续持仓/);

// 公开网络在线、配置完整都不能代替真实鉴权。同一交易所的账户各自展示检测结果。
assert.ok(html.includes('<th>密钥访问</th>'));
const account = {
    account_id: 'first', exchange: 'okx', environment: 'mainnet', enabled: true,
    has_api_key: true, has_api_secret: true, has_passphrase: true, last_health_status: 'ONLINE'
};
const access = { authenticated: true, checked_at_ms: Date.now() };
const table = { querySelectorAll: () => [] };
const accountRows = { closest: () => table };
elements['accounts-tbody'] = accountRows;
elements['fees-tbody'] = { closest: () => table };
elements['network-tbody'] = { closest: () => table };
monitor.renderAccountsTable([
    { ...account, credential_access: access },
    { ...account, account_id: 'second', credential_access: { ...access, authenticated: false } }
]);
const rows = accountRows.innerHTML.split('<tr>').slice(1);
assert.equal(rows.length, 2);
assert.match(rows[0], /tag-positive">正常</);
assert.match(rows[1], /tag-negative">访问异常</);
assert.doesNotMatch(rows[1], /ONLINE|测速校准|bps/);
assert.match(elements['network-tbody'].innerHTML, /ONLINE/);
assert.match(elements['fees-tbody'].innerHTML, /bps/);
assert.match(rows[0], /class="access-checked"/);

// 过期结果、缺失凭证和不参与自动检测的账户不应显示绿色正常。
for (const [changes, expected] of [
    [{}, '待验证'],
    [{ has_api_key: false }, '未配置'],
    [{ has_passphrase: false }, '配置不全'],
    [{ enabled: false }, '账户停用'],
    [{ environment: 'local_paper' }, '无需验证'],
    [{ credential_access: { ...access, checked_at_ms: Date.now() - 360_000 } }, '待复查']
]) {
    const item = { ...account, ...changes };
    const cell = monitor.renderAccountAccessCell(item, monitor.accountCredentialSetup(item));
    assert.ok(cell.includes(expected), cell);
    assert.ok(!cell.includes('tag-positive'));
}

assert.ok(html.includes('id="view-adm-strategy-records"'));
assert.ok(html.includes('aria-controls="live-positions"') && html.includes('aria-controls="live-executions"'));
assert.ok(js.includes('/api/admin/strategy-records'));

// 同一笔共享回报只展示一次；订单号在同一交易所、市场和币对下精确关联。
const leg = { exchange: 'binance', instrument: 'spot', symbol: 'BTC/USDT', exchange_order_id: '7' };
const rollback = { exchange: 'okx', instrument: 'perp', symbol: 'ETH/USDT', is_rollback: true };
const report = { execution_id: 'fill', timestamp_ms: 7, legs: [leg, rollback], status: 'rolled_back' };
const candidates = [{ detected_at_ms: 42, legs: [leg], net_edge_bps: '6.0' }];
const shared = { ...leg, order_id: '7', strategy_ids: ['a', 'b', 'c'] };
const groups = monitor.groupStrategyRecords({
    strategies: [
        { instance_id: 'a', recent_executions: [report], min_net_spread_bps: '5.0', recent_candidates: candidates },
        { instance_id: 'b', recent_executions: [report], min_net_spread_bps: '9.0', recent_candidates: candidates }
    ],
    orders: [shared, { ...shared, instrument: 'perp' }],
    trades: [shared],
    positions: [{ ...leg, strategy_ids: [] }],
    hedges: [{ ...shared, short_exchange: 'okx', status: 'open' }, { ...shared, status: 'closed' }],
    history: [],
    balances: []
});
assert.equal(groups.executions.length, 1);
assert.equal(groups.trades.length, 1);
assert.equal(groups.history.length, 1);
assert.equal(groups.positions.length, 2);
assert.deepEqual([...groups.trades[0].strategy_ids], ['a', 'b']);
assert.deepEqual([...groups.orders[1].strategy_ids], ['a', 'b', 'c']);
assert.equal(groups.candidates[0].status, 'qualified');
assert.equal(groups.candidates[1].status, 'below');
const query = monitor.normalizeRecordPair('eth-usdt');
const filters = { tab: 'executions', venue: 'okx', strategy: 'b', query, status: 'rolled_back' };
assert.ok(monitor.matchesRecord(groups.executions[0], filters));
assert.ok(!monitor.matchesRecord(groups.executions[0], { ...filters, venue: 'binance' }));
assert.ok(!monitor.matchesRecord(groups.executions[0], { ...filters, strategy: 'c' }));
assert.ok(!monitor.matchesRecord(groups.executions[0], { ...filters, status: 'filled' }));
assert.ok(monitor.matchesRecord(groups.positions[1], { venue: 'okx', query: 'BTCUSDT' }));
assert.ok(!monitor.matchesRecord(groups.positions[0], { strategy: 'a' }));
assert.match(monitor.recordStrategyNames(shared, new Map([['a', '<test>']])), /&lt;test&gt;/);

console.log('[PASS] cex-arbitrage-admin-web physical isolation, Layer-1/Layer-2 rule linkage, per-coin wallet matrix, Cloud SQL UI & auth assertions passed.');
