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

// 5. Must separate Per-Coin Deposit/Withdrawal Matrix from Pair Precision Table & include 5-Exchange Catalog Sync Center + Pair Matrix
assert.ok(
    html.includes('id="asset-wallets-tbody"')
        && html.includes('id="filter-catalog-inst"')
        && html.includes('id="venue-sync-cards-grid"')
        && html.includes('id="pair-matrix-tbody"')
        && html.includes('id="rule-listing-matrix-bar"'),
    'Missing Per-Coin Wallet Matrix, 5-Venue Sync Center, or Cross-Venue Pair Matrix'
);
assert.ok(
    js.includes('setAssetWalletStatus(')
        && js.includes('renderAssetWalletsTable(')
        && js.includes('quote_deposit_enabled')
        && js.includes('renderVenueSyncCards(')
        && js.includes('/api/admin/catalog/pairs'),
    'Missing independent per-coin deposit/withdrawal handlers, venue sync cards, or aggregated pair search'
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
runInNewContext(js, monitor);
monitor.renderAdminLiveMonitor({
    live_strategies: [
        { instance_id: 'first', name: '策略一', enabled: true },
        { instance_id: 'second', name: '策略二', enabled: false, loss_guard_tripped: true }
    ]
});
assert.equal(counter.textContent, '1 / 2 运行中');
assert.equal(cards.innerHTML.match(/openStrategyPage\(/g).length, 2);
assert.match(cards.innerHTML, /<details data-strategy="second">/);
assert.equal(cards.innerHTML.match(/toggleInstanceEnabled\(/g).length, 2);
assert.match(cards.innerHTML, /role="alert"/);
assert.match(cards.innerHTML, /解除保护并启动/);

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

console.log('[PASS] cex-arbitrage-admin-web physical isolation, Layer-1/Layer-2 rule linkage, per-coin wallet matrix, Cloud SQL UI & auth assertions passed.');
