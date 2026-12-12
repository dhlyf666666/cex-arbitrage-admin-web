// ============================================================================
// ArbitrageOS v4.0 — Standalone Enterprise Admin Console (cex-arbitrage-admin-web)
// Physically separated from Observation Desk; enforces PBKDF2 Bearer Sessions.
// ============================================================================

const _runtimeCfg = (typeof window !== 'undefined' && window.__ARB_ADMIN_CONFIG__) ? window.__ARB_ADMIN_CONFIG__ : {};
const _searchParams = new URLSearchParams(window.location.search);

/**
 * 规范化用户或构建期环境变量输入的后端服务根地址（自动补齐协议并移除末尾 `/api` 或斜杠）。
 * @param {string} raw 原始后端地址字符串
 * @returns {string}
 */
function normalizeApiOriginInput(raw) {
    let val = String(raw || '').trim();
    if (!val) return '';
    if (!/^https?:\/\//i.test(val)) {
        const isLocalOrIp = /^(localhost|127\.0\.0\.1|\d{1,3}(?:\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(val);
        val = `${isLocalOrIp ? 'http' : 'https'}://${val}`;
    }
    val = val.replace(/\/+$/, '');
    if (/\/api$/i.test(val)) {
        val = val.replace(/\/api$/i, '');
    }
    return val;
}

/**
 * 转义动态业务文本中的 HTML 特殊字符，防止存储型或反射型 DOM XSS。
 * @param {unknown} raw 原始值
 * @returns {string}
 */
function escapeHtml(raw) {
    return String(raw ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * 解析当前生效的管理后端网关地址：禁止 URL 查询参数静默覆盖后端地址，防止会话 Token 外泄。
 * @returns {string}
 */
function computeDefaultAdminApiOrigin() {
    const envBase = normalizeApiOriginInput(_runtimeCfg.adminApiBase);
    const prevEnvBase = localStorage.getItem('arb_v4_admin_env_api_origin') || '';
    if (envBase && envBase !== prevEnvBase) {
        localStorage.setItem('arb_v4_admin_env_api_origin', envBase);
        localStorage.removeItem('arb_v4_admin_api_origin');
    }
    const saved = normalizeApiOriginInput(localStorage.getItem('arb_v4_admin_api_origin'));
    if (saved) return saved;
    if (_runtimeCfg.sameOriginProxy) return window.location.origin;
    if (envBase) return envBase;
    if (window.location.port === '8080') return window.location.origin;
    return `${window.location.protocol}//${window.location.hostname || '127.0.0.1'}:8080`;
}

const SESSION_STORAGE_KEY = 'arb_v4_admin_session_token';
let adminApiOrigin = computeDefaultAdminApiOrigin();
let sessionToken = localStorage.getItem(SESSION_STORAGE_KEY) || '';
let currentUser = null; // { username, display_name, role, session_id }
let currentPermissions = {
    can_access_admin: false,
    can_manage_accounts_and_users: false,
    can_edit_risk_ceilings: false,
    can_trade_or_edit_strategies: false,
    can_mutate_anything: false
};

let currentView = 'adm-live-monitor';
const _urlLang = _searchParams.get('lang');
if (_urlLang === 'en' || _urlLang === 'zh') {
    localStorage.setItem('arb_lang', _urlLang);
}
let currentLang = (_urlLang === 'en' || _urlLang === 'zh') ? _urlLang : (localStorage.getItem('arb_lang') || 'zh');
let adminDarkTheme = localStorage.getItem('arb_admin_dark') === 'true';
let latestState = null;
let wsConnected = false;
let activeWs = null;
let wsReconnectTimer = null;
let activeGuideArch = 'spatial_taker_taker';
let activeGuideCustomTitle = null;
let catalogSpecsCache = [];
let catalogWalletsCache = [];
let catalogVenueStatusesCache = [];
let catalogAggPairsCache = [];
let catalogTotalsMeta = { specs: 0, wallets: 0, pairs: 0 };
let _catalogMatrixTimer = null;
let _catalogWalletTimer = null;
let _catalogSpecTimer = null;
let _ruleSuggestTimer = null;
const CATALOG_VENUES = ['binance', 'okx', 'bybit', 'astralx', 'hotcoin', 'hyperliquid'];
const CATALOG_PAIR_LIMIT = 120;
const CATALOG_SEARCH_DELAY_MS = 160;
const _syncingVenues = new Set();
let presetsCache = [];
let usersDirectoryCache = [];

function isEn() {
    return currentLang === 'en';
}

function t(zh, en) {
    return currentLang === 'en' ? en : zh;
}

function formatHostShort(originUrl) {
    try {
        return new URL(originUrl).host;
    } catch (_) {
        return originUrl;
    }
}

function updateApiOriginBadge() {
    const hostShort = formatHostShort(adminApiOrigin);
    const badge = document.getElementById('badge-api-origin');
    if (badge) badge.textContent = `Admin-API: ${hostShort}`;
    const loginLbl = document.getElementById('login-api-label');
    if (loginLbl) loginLbl.textContent = hostShort;
    const metricsLink = document.getElementById('link-metrics');
    if (metricsLink) metricsLink.href = `${adminApiOrigin}/metrics`;
}

function configureApiGatewayPrompt() {
    const input = window.prompt(
        t(
            '配置独立后端 arb-admin-api 服务地址（输入 reset 恢复默认 :8080；切换网关将自动退出当前会话）：',
            'Configure standalone backend arb-admin-api URL (enter "reset" for default :8080; switching host clears current session):'
        ),
        adminApiOrigin
    );
    if (!input) return;
    const trimmed = input.trim();
    const prevOrigin = adminApiOrigin;
    if (trimmed.toLowerCase() === 'reset') {
        localStorage.removeItem('arb_v4_admin_api_origin');
    } else {
        localStorage.setItem('arb_v4_admin_api_origin', normalizeApiOriginInput(trimmed));
    }
    adminApiOrigin = computeDefaultAdminApiOrigin();
    updateApiOriginBadge();
    if (activeWs) {
        try { activeWs.close(); } catch (_) {}
    }
    if (adminApiOrigin !== prevOrigin) {
        sessionToken = '';
        currentUser = null;
        localStorage.removeItem(SESSION_STORAGE_KEY);
        showLoginGate();
        return;
    }
    if (sessionToken) {
        bootstrapAuthenticatedSession();
    }
}

// 页面名称、用途和检索词集中维护，侧栏、页头和详情页返回按钮使用同一套名称。
const ADMIN_MENU_GROUPS = {
    'sgrp-monitor': {
        zh: ['实盘监控', '策略状态、持仓、订单与成交'],
        en: ['Live monitoring', 'Strategies, positions and fills'],
        pages: {
            'adm-live-monitor': {
                zh: ['实盘运行看板', '查看实盘和小额试跑策略的运行状态、节点延迟和开单进度。'],
                en: ['Live strategy monitor', 'Check live and trial strategies, worker latency and distance to the entry threshold.'],
                terms: '实盘监控 实盘策略实况 运行中 停机 卡片 策略详情 价差 套利 rtt live'
            },
            'adm-strategy-records': {
                zh: ['全部策略明细', '按策略、交易所和币对筛选持仓、订单、成交与候选差价。'],
                en: ['All strategy records', 'Filter positions, orders, executions and spreads by strategy, exchange or pair.'],
                terms: '全部策略 汇总 策略总览 执行记录 影子策略 跨策略 交易明细',
                tabs: {
                    positions: ['当前持仓', 'Positions', '对冲持仓 在途仓位 策略持仓 当前仓位 open positions'],
                    executions: ['成交与回滚', 'Executions', '回滚失败 策略成交 成交流水 交易记录 执行记录 双腿成交 rollback fills'],
                    history: ['仓位历史', 'Position history', '已平仓 历史持仓 历史仓位 平仓记录 closed'],
                    orders: ['委托订单', 'Orders', '策略订单 历史订单 挂单 撤单'],
                    trades: ['交易所成交', 'Exchange fills', '成交记录 成交号 撮合 交易明细 trades'],
                    candidates: ['候选差价', 'Candidate spreads', '候选价差 触发条件 开单门槛'],
                    balances: ['现货余额', 'Spot balances', '账户余额 币种余额 现货持仓 钱包 可用资金']
                }
            },
            'adm-exchange-ledger': {
                zh: ['交易所账本', '核对交易所同步的合约仓位、委托订单和逐笔成交。'],
                en: ['Exchange ledger', 'Reconcile positions, orders and individual fills reported by the exchanges.'],
                terms: '交易所订单与仓位 交易所持仓 账户持仓 真实仓位 对账 挂单 成交号 exchange ledger',
                tabs: {
                    positions: ['实时仓位', 'Positions', '交易所持仓 账户持仓 合约持仓 实盘仓位'],
                    orders: ['委托订单', 'Orders', '交易所订单 挂单 撤单 历史订单 订单号 委托单'],
                    trades: ['成交记录', 'Fills', '交易所成交 交易流水 撮合成交 成交号 trades']
                }
            },
        }
    },
    'sgrp-strategies': {
        zh: ['策略管理与评估', '策略配置、信号表现、回测'],
        en: ['Strategy management', 'Setup, signals and backtests'],
        pages: {
            'adm-instances': {
                zh: ['策略列表', '新建、配置或启停策略，打开单套策略查看运行详情。'],
                en: ['Strategy list', 'Create, configure, start or stop strategies and inspect individual results.'],
                terms: '策略管理 策略编辑 新建策略 影子策略 策略详情 停止策略 启动策略 新增策略'
            },
            'adm-leaderboard': {
                zh: ['算法信号排行', '按捕获机会数比较算法，查看平均差价和累计理论收益。'],
                en: ['Algorithm rankings', 'Compare signal counts, average spreads and estimated profit by algorithm.'],
                terms: '算法对比榜 排名 排行榜 信号次数 机会占比 leaderboard'
            },
            'adm-quant-ml': {
                zh: ['量化模型表现', '查看模型训练状态、模拟信号到期后的胜率和扣费收益。'],
                en: ['Model performance', 'Check model training, simulated win rate and returns after fees at expiry.'],
                terms: 'AI 验真 模型训练 量化验真 GBDT 样本 特征 预测'
            },
            'adm-backtest': {
                zh: ['历史回测', '输入延迟和手续费假设，比较不同条件下的策略回测结果。'],
                en: ['Backtests', 'Compare simulated strategy returns under different latency and fee assumptions.'],
                terms: '模拟收益 历史收益 手续费率'
            },
            'adm-wizard': {
                zh: ['模拟演练与模板', '在模拟盘演练成交和异常回滚，或用模板创建策略。'],
                en: ['Paper trading & templates', 'Test fills and rollbacks in paper mode or create strategies from templates.'],
                terms: '沙盘 模拟盘 模板配置',
                tabs: {
                    drills: ['模拟演练', 'Simulations', '模拟演练台 插针 故障 异常回滚 paper'],
                    templates: ['策略模板', 'Strategy templates', '常用套利方案 从模板添加 预设'],
                    guide: ['配置引导', 'Setup guide', '新手 设置向导 配置步骤 入门']
                }
            },
        }
    },
    'sgrp-exchanges': {
        zh: ['交易所与币对', '账户密钥、币对规则、行情订阅'],
        en: ['Exchanges & pairs', 'API keys, pairs and feeds'],
        pages: {
            'adm-accounts': {
                zh: ['交易所账户与密钥', '查看 API 密钥访问结果和检查时间，单独核对网络延迟。'],
                en: ['Exchange accounts & keys', 'Check API key access and verification time separately from network latency.'],
                terms: '交易所账户 交易所账户管理',
                tabs: {
                    access: ['账户与密钥', 'Accounts & keys', '密钥访问 API Key 秘钥 联通 连通性 连接 测试密钥 鉴权 权限 验证 绑定账户'],
                    fees: ['手续费率', 'Fees', '费率 手续费优惠 等级 VIP 现货手续费 合约吃单费'],
                    network: ['网络测速', 'Network', '网络延迟 网络与时间同步 推荐地区 测速校准 服务器时区 RTT'],
                    feeds: ['行情状态', 'Feeds', '行情源 模拟行情 行情连接 实盘行情']
                }
            },
            'adm-catalog': {
                zh: ['币对上架目录', '对比各交易所的现货、永续上架情况，查找共同支持的币对。'],
                en: ['Listed pairs', 'Compare spot and perpetual listings across exchanges.'],
                tabs: {
                    pairs: ['币对列表', 'Trading pairs', '币对矩阵 上架矩阵 交易对 查询币种 上币 下架 跨所 共同上架'],
                    sync: ['同步状态', 'Sync status', '币对同步矩阵 目录同步 交易所同步 单独同步 全部同步 数据源']
                }
            },
            'adm-rules': {
                zh: ['币对白名单', '设置可交易的币对、授权账户、允许方向和单笔上限。'],
                en: ['Pair permissions', 'Set allowed pairs, accounts, trade directions and order limits.'],
                terms: '币池 币对规则 黑名单 路径 下单金额 交易对 开关'
            },
            'adm-precision': {
                zh: ['交易精度查询', '查询最小报价变动、最小下单量和合约面值。'],
                en: ['Trading precision', 'Find tick sizes, minimum quantities and contract values.'],
                terms: '币对精度 数量精度 价格精度 步长 tick lot'
            },
            'adm-subscriptions': {
                zh: ['行情订阅', '设置默认盘口深度和连接上限，查看当前订阅的币对和频道。'],
                en: ['Market data subscriptions', 'Set book depth and connection limits, then inspect active subscriptions.'],
                terms: '行情订阅设置 WS WebSocket 深度 频道 盘口订阅 行情连接'
            },
        }
    },
    'sgrp-capital': {
        zh: ['资金与对冲', '充提、划转、持仓操作、对冲'],
        en: ['Funds & hedging', 'Transfers, positions and hedges'],
        pages: {
            'adm-wallets': {
                zh: ['币种充提状态', '按交易所核对和调整各币种的充值、提现开关。'],
                en: ['Deposits & withdrawals', 'Review and control deposit and withdrawal availability by asset and exchange.'],
                terms: '单币充提开关 充币 提币 停提 钱包 停充'
            },
            'adm-treasury': {
                zh: ['资金与持仓操作', '核对划转和金库记录，处理资金费、碎币和持仓。'],
                en: ['Funds & positions', 'Review transfers and HLP activity, settle funding, sweep dust or close all positions.'],
                terms: '资金划转与金库 跨所资金与划转',
                tabs: {
                    transfer: ['资金划转', 'Transfer', '跨所资金划转 调拨 转账 资金调度'],
                    history: ['划转记录', 'Transfer history', '在途资金 余额核对 账本核对 对账'],
                    vault: ['HLP 金库', 'HLP vault', 'Hyperliquid 金库存入 赎回 HLP 划转审计记录'],
                    positions: ['持仓与结算', 'Positions & settlement', '一键全部平仓 持仓操作 全平 结算资金费 归集碎币 碎币归集']
                }
            },
            'adm-hedge': {
                zh: ['现货底仓对冲', '对比各币种现货库存、永续空单和未覆盖敞口。'],
                en: ['Spot inventory hedge', 'Compare spot balances with perpetual shorts and remaining exposure.'],
                terms: '保值 对冲空单 裸露 风险 现货持仓 现货敞口'
            },
        }
    },
    'sgrp-risk': {
        zh: ['风控与通知', '交易限额、紧急隔离、告警渠道'],
        en: ['Risk & alerts', 'Limits, isolation and alerts'],
        pages: {
            'adm-risk': {
                zh: ['日常交易限额', '设置单笔金额、总敞口、单日亏损和下单冷却时间。'],
                en: ['Trading limits', 'Set order size, exposure, daily loss and order cooldown limits.'],
                terms: '日常风控限额 止损 风控参数 每日 亏损停机'
            },
            'adm-ceiling': {
                zh: ['风控上限与隔离', '设置全局资金上限、异常价差拦截和单个交易所的紧急隔离。'],
                en: ['Risk ceilings & isolation', 'Configure global ceilings, spread checks and emergency exchange isolation.'],
                terms: '安全红线 最高安全红线 熔断 假差价 风控总监 风险上限'
            },
            'adm-alerts': {
                zh: ['告警通知设置', '配置飞书、Telegram 和 Slack 的告警接收渠道。'],
                en: ['Alert channels', 'Configure alert delivery to Feishu, Telegram and Slack.'],
                terms: '消息告警通知 webhook 推送 通知机器人 报警'
            },
        }
    },
    'sgrp-nodes': {
        zh: ['节点与性能', '节点延迟、策略分配、压测'],
        en: ['Workers & performance', 'Latency, routing and load tests'],
        pages: {
            'adm-fleet': {
                zh: ['执行节点状态', '查看各执行节点的在线状态、交易所延迟、负载和承载策略。'],
                en: ['Worker status', 'Check worker availability, exchange latency, load and assigned strategies.'],
                terms: '在线 心跳 机房 租约 cpu rtt ping worker 服务器 延迟 执行节点集群'
            },
            'adm-placement': {
                zh: ['策略节点分配', '查看策略运行在哪台机器，调整节点分配并追踪迁移记录。'],
                en: ['Strategy placement', 'Review strategy assignments, choose workers and trace migrations.'],
                terms: '故障转移 接管 调度 热迁移 自动漂移',
                tabs: {
                    assign: ['节点分配', 'Assignments', '调度'],
                    migrations: ['迁移记录', 'Migrations', '故障转移 漂移 接管']
                }
            },
            'adm-cluster': {
                zh: ['计算分片与压测', '调整计算分片，查看队列积压、策略沙箱耗时和压测结果。'],
                en: ['Shards & load tests', 'Inspect queues and strategy timing, adjust shards and run load tests.'],
                terms: '分片并发 吞吐 并发测试 运行时 性能',
                tabs: {
                    controls: ['分片与压测', 'Settings & tests', '高并发 调整分片'],
                    sandboxes: ['策略沙箱', 'Sandboxes', '故障隔离 崩溃'],
                    shards: ['分片队列', 'Shard queues', '积压 吞吐']
                }
            },
        }
    },
    'sgrp-system': {
        zh: ['系统管理', '登录权限、配置快照、操作审计'],
        en: ['Administration', 'Access, backups and audit'],
        pages: {
            'adm-users': {
                zh: ['用户与权限', '管理系统登录账号、角色权限和在线会话。'],
                en: ['Users & access', 'Manage user accounts, roles and signed-in sessions.'],
                terms: '账号与权限 账号与角色权限 登录账号 系统账号 管理员 密码 2FA GA 二次认证 强制下线',
                tabs: {
                    accounts: ['系统账号', 'Users', '角色 权限'],
                    sessions: ['在线会话', 'Sessions', '登录会话 强制下线 在线用户']
                }
            },
            'adm-system': {
                zh: ['配置与审计', '查看和恢复配置快照，按时间追溯后台操作。'],
                en: ['Configuration & audit', 'Review or restore configuration snapshots and inspect administrator actions.'],
                terms: '备份与审计 版本 恢复出厂 配置回滚 操作日志',
                tabs: {
                    versions: ['配置快照', 'Snapshots', '恢复 配置历史 备份'],
                    audit: ['审计日志', 'Audit log', '操作记录 操作日志 后台操作']
                }
            },
        }
    },
};

// 反向索引保证每个页面只有一条导航路径。
const menuPages = new Map();
for (const [groupId, group] of Object.entries(ADMIN_MENU_GROUPS)) {
    for (const [view, page] of Object.entries(group.pages)) {
        menuPages.set(view, { ...page, groupId });
    }
}

/** 按当前语言返回目标页面的分组、标题和观测范围。 */
function getMenuPage(view) {
    const page = menuPages.get(view);
    const language = isEn() ? 'en' : 'zh';
    const [title, description] = page[language];
    const [category] = ADMIN_MENU_GROUPS[page.groupId][language];
    return { category, title, description };
}

const I18N = {
    zh: {
        mhub_strategies: '实盘',
        mhub_exchanges: '账户',
        mhub_risk: '风控',
        mhub_system: '节点',
        mhub_menu: '全部菜单'
    },
    en: {
        mhub_strategies: 'Live',
        mhub_exchanges: 'Accounts',
        mhub_risk: 'Risk',
        mhub_system: 'Workers',
        mhub_menu: 'Menu'
    }
};

const DEPTH_LABELS = {
    bbo: '一档极速 (BBO)',
    l2_top5: '5档深度 (标准)',
    l2_top20: '20档深度 (防滑点)',
    l2_incremental50: '50档全深度'
};

const DEPTH_LABELS_EN = {
    bbo: 'BBO (Top-of-Book)',
    l2_top5: 'L2 Top-5 (Standard)',
    l2_top20: 'L2 Top-20 (Anti-Slip)',
    l2_incremental50: 'L2 50-Lvl Full Book'
};

function depthLabel(k) {
    return (isEn() ? DEPTH_LABELS_EN : DEPTH_LABELS)[k] || k;
}

const STAGE_LABELS = {
    backtest: '仅回测',
    shadow_paper: '模拟试跑 (不真下单)',
    canary_live: '小额验证 ($250上限)',
    production_live: '正式全额运行'
};

const STAGE_LABELS_EN = {
    backtest: 'Backtest Only',
    shadow_paper: 'Shadow Paper (No Live Orders)',
    canary_live: 'Canary Live ($250 Cap)',
    production_live: 'Production Live'
};

function stageLabel(k) {
    return (isEn() ? STAGE_LABELS_EN : STAGE_LABELS)[k] || k;
}

const ARCH_LABELS = {
    spatial_taker_taker: '跨所现货双边吃单套利',
    spatial_maker_taker: '主从被动挂单对冲套利',
    perp_spatial_taker: '跨所双永续极速价差套利',
    perp_basis_mean_reversion: '跨所永续基差均值回归',
    derivatives_funding_lifecycle: '同所期现对冲吃资金费率',
    cross_perp_funding_arb: '跨所双永续资金费率差套利',
    auto_graph_triangular: '单交易所三角循环套利',
    stablecoin_bridge_fx: '稳定币桥梁隐含汇率套利',
    vip_volume_rebalance_assist: 'VIP 刷量与零费率搬仓',
    dislocation_wick_sniper: '主从盘插针脱钩狙击套利',
    quant_xs_momentum: '量化多空截面强弱对冲',
    quant_obi_reversal: '量化微观盘口失衡反转',
    quant_vol_breakout: '量化波动率突破共振 CTA',
    quant_ml_gbdt: '量化机器学习自进化 GBDT',
    quant_hl_cascade: '量化链上强平瀑布与拥挤反转'
};

const ARCH_LABELS_EN = {
    spatial_taker_taker: 'Cross-CEX Spot Taker-Taker',
    spatial_maker_taker: 'Lead-Lag Maker-Taker Rebate',
    perp_spatial_taker: 'Cross-Venue Dual-Perp Spatial',
    perp_basis_mean_reversion: 'Cross-Perp Spread Z-Score Mean-Rev',
    derivatives_funding_lifecycle: 'Single-Venue Spot-Perp Funding',
    cross_perp_funding_arb: 'Cross-Venue Dual-Perp Funding Diff',
    auto_graph_triangular: 'Single-Venue Triangular Cycle',
    stablecoin_bridge_fx: 'Stablecoin Bridge Implied FX',
    vip_volume_rebalance_assist: 'Zero-Fee Rebalance & VIP Assist',
    dislocation_wick_sniper: 'Anchor-Target Dislocation & Wick Sniper',
    quant_xs_momentum: 'Quant Cross-Sectional L/S Momentum',
    quant_obi_reversal: 'Quant Micro OBI & Z-Score Reversal',
    quant_vol_breakout: 'Quant Volatility Breakout CTA',
    quant_ml_gbdt: 'Quant Self-Evolving GBDT ML',
    quant_hl_cascade: 'Quant On-Chain OI Liquidation Cascade'
};

function archLabel(k) {
    return (isEn() ? ARCH_LABELS_EN : ARCH_LABELS)[k] || k;
}

const STRATEGY_GUIDES = {
    spatial_taker_taker: {
        title: '跨所现货搬砖（两边同时一买一卖）',
        oneLiner: '同一个币，哪家交易所便宜就在哪家买，同一秒在贵的那家卖掉，赚中间的差价。',
        example: `比如现在 <strong>ETH</strong> 在币安卖 <strong>3400 刀</strong>，在欧易能卖到 <strong>3408 刀</strong>，两边差了 8 刀。<br/>
如果你从币安买了再提币去欧易卖，路上等好几分钟，差价早没了。所以正确做法是<strong>提前在币安放好 U，在欧易放好 1 个 ETH</strong>：<br/>
• <strong>第 1 步（同一秒）</strong>：币安花 3400 U <strong>买进 1 个 ETH</strong>；<br/>
• <strong>第 2 步（同一秒）</strong>：欧易<strong>卖出 1 个 ETH</strong> 拿到 3408 U。<br/>
<strong>最终结果：</strong>你手里的 ETH 总数还是 1 个没少（只是从欧易挪到了币安），扣掉两边大约 5 刀手续费，你的 U <strong>当场白多了 3 刀</strong>！`,
        prepAndParams: `<strong>1. 开跑前要放什么钱？</strong><br/>
两边交易所<strong>都要放一半 U、一半币</strong>（比如各放 2000 U + 0.5 个 ETH）。只放 U 没币是卖不出去的！<br/>
<span class="muted">（怕手里拿的币跌价？去左边菜单【现货底仓保值对冲】开个等量 1 倍空单锁住，币价怎么跌都不亏本金。）</span><br/><br/>
<strong>2. 参数怎么填？</strong><br/>
• <strong>最低净利要求</strong>：填 <strong>4 ~ 6</strong> 就行（系统已经自动把手续费扣掉了，这里填 5 的意思就是每 1000 刀扣完手续费至少净赚 0.5 刀才动手）；<br/>
• <strong>行情深度</strong>：BTC、ETH 这种大币选<strong>一档</strong>或 <strong>5 档</strong>；挂单少的小币选 <strong>20 档</strong>防止买贵。`,
        pitfalls: `• <strong>一边买成了、另一边没卖掉怎么办？</strong><br/>
偶尔另一边被人抢先买走了，系统会在几毫秒内自动把刚买进来的币原价卖掉（最多亏几美分手续费），绝不会让你单边套住。<br/><br/>
• <strong>一边的币卖光了怎么办？</strong><br/>
跑久了可能欧易的币卖完了、全变成币安的币了。你可以等反向差价出来让它自己搬回去，或者去【跨所资金与划转】挑条便宜的链提过去。<br/><br/>
• <strong>差价大得离谱敢做吗？</strong><br/>
有时候某家交易所暂停充提，价格会差出好几个点（假差价）。系统发现差价太大或充提暂停会自动不买，防你买进提不出来。`
    },
    spatial_maker_taker: {
        title: '跨所挂单搬砖（先挂单省手续费，成交再去另一家补货）',
        oneLiner: '不急着两边直接硬买，先在一家挂个单等着别人来买（省一半手续费），一旦成交立刻去另一家补回来。',
        example: `上面第 1 种策略虽然快，但两边都是直接吃现成的单子，<strong>要交两份最贵的手续费</strong>，平时常见的小差价根本不够交手续费。<br/>
这个策略换了个聪明打法：<br/>
• 比如现在币安 SOL 卖 <strong>100 刀</strong>，你就在 Bybit <strong>挂一个 100.12 刀的卖单</strong>等着（挂单手续费极低，有的平台甚至倒贴你返佣）；<br/>
• 只要有人把你 Bybit 100.12 刀的单子买走了，系统<strong>立马去币安花 100 刀买回来补上</strong>。<br/>
<strong>最终结果：</strong>省掉了一半手续费，别人做不了的小差价你全能做，一天能成交的次数比第 1 种多好几倍！`,
        prepAndParams: `<strong>1. 开跑前要放什么钱？</strong><br/>
和第 1 种一样，两边交易所都要放好 <strong>U 和对应的币</strong>。最好把挂单放在你手续费最便宜的那个交易所账号上。<br/><br/>
<strong>2. 参数怎么填？</strong><br/>
• <strong>最低净利要求</strong>：填 <strong>4 ~ 8</strong>（留一点余量，防止去另一家补货时价格跳了一丁点）；<br/>
• <strong>单笔下单金额</strong>：别设太大，<strong>300 ~ 1500 刀</strong>最好，单子小去另一家补货一秒就能补完；<br/>
• <strong>行情深度</strong>：建议选 <strong>20 档深度</strong>，看得更准。`,
        pitfalls: `• <strong>挂在那里的单子一直没成交要紧吗？</strong><br/>
不要紧，没成交一分钱手续费都不收；一旦另一家参考价格变了，系统会自动帮你撤单重新挂。<br/><br/>
• <strong>什么时候容易吃亏？</strong><br/>
如果刚好遇到大盘突然一根大针暴跌，别人把你的买单砸成交了，你去另一家卖的时候价格可能也掉了一点。所以单笔金额别填太大，震荡行情开它最舒服。`
    },
    derivatives_funding_lifecycle: {
        title: '期现套利吃利息（买现货 + 开等量空单，不赌涨跌白拿利息）',
        oneLiner: '买多少现货，就同时开多少 1 倍合约空单，把币价涨跌完全抵消掉，专门赚每 8 小时发一次的合约利息。',
        example: `行情好的时候大家都爱开合约做多，交易所规定<strong>每 8 小时（一天 3 次）让做多的人给做空的人发一笔“资金费利息”</strong>，很多时候年化能有 <strong>20% ~ 60% 以上</strong>。<br/>
假设你拿 <strong>10000 刀</strong> 出来做 ETH：<br/>
• 拿 <strong>5000 刀买进 ETH 现货</strong>，同时拿剩下 <strong>5000 刀开等量的 1 倍 ETH 空单</strong>；<br/>
• 如果 ETH <strong>涨了 500 刀</strong>：现货赚 500，空单亏 500 —— <strong>抵消完本金还是 10000 刀</strong>；<br/>
• 如果 ETH <strong>跌了 500 刀</strong>：现货亏 500，空单赚 500 —— <strong>抵消完本金依然是 10000 刀</strong>！<br/>
<strong>最终结果：</strong>币价怎么涨跌都伤不到你本金，但<strong>每过 8 小时你就白领一笔利息</strong>！一般拿 1~2 天就把手续费赚回来了，后面拿多久就纯赚多久。等哪天变成空头要倒贴钱了，系统自动帮你把现货和空单一起平掉。`,
        prepAndParams: `<strong>1. 开跑前要放什么钱？（最省心的一种！）</strong><br/>
<strong>只需要在一家交易所里放纯 USDT 就行！</strong>不用提前买币，也不用跨交易所转钱。<br/>
强烈建议用欧易或 Bybit 的<strong>「统一账户 (UTA)」</strong>，买进来的现货也能算保证金，抗暴涨能力强一倍。<br/><br/>
<strong>2. 参数怎么填？</strong><br/>
• <strong>单笔下单金额</strong>：适合大资金稳稳收息，填 <strong>1000 ~ 10000 刀</strong>都可以；<br/>
• <strong>行情深度</strong>：这个不拼毫秒手速，选默认的 <strong>5 档深度</strong>就够了。`,
        pitfalls: `• <strong>唯一的坑：币价猛涨把空单爆仓了怎么办？</strong><br/>
如果你杠杆开太高，遇到币价一天翻倍，现货虽然大赚，但合约空单可能保证金不够被强平。所以系统默认只开 1~3 倍低杠杆，而且只要离强平线不到 <strong>15%</strong>，系统会自动帮你减仓保命，绝不让它单边爆仓。<br/><br/>
• <strong>什么时候适合开？</strong><br/>
看观测端【实时盘口与费率】页面，哪个币标了绿色「高息推荐」（年化 > 25%）开哪个最划算。`
    },
    auto_graph_triangular: {
        title: '单所三角套利（一家交易所内 U → 币A → 币B → 换回 U）',
        oneLiner: '只用一家交易所里的纯 USDT，趁三个币之间的兑换汇率瞬间没对齐，1 秒内倒腾三手换一圈，手里的 U 就变多了。',
        example: `平时大家都在买 <code>BTC/USDT</code> 和 <code>ETH/USDT</code>，其实交易所里还有个直接拿比特币换以太坊的盘子叫 <strong><code>ETH/BTC</code></strong>。<br/>
当比特币突然猛拉的一瞬间，<code>BTC/USDT</code> 已经涨上去了，但 <code>ETH/BTC</code> 还没反应过来，这时候拿 BTC 换 ETH 就等于打折买！系统 1 秒内连走三步：<br/>
• <strong>第 1 步</strong>：拿 <strong>1000 USDT</strong> 买成 BTC；<br/>
• <strong>第 2 步</strong>：立刻拿这些 BTC 换成便宜的 ETH；<br/>
• <strong>第 3 步</strong>：立刻把 ETH 卖回成 USDT —— 到手变成 <strong>1001.5 USDT</strong>！<br/>
<strong>最终结果：</strong>一圈转完不到 1 秒，<strong>手里拿的还是纯 USDT，没留任何币，白赚 1.5 刀</strong>。`,
        prepAndParams: `<strong>1. 开跑前要放什么钱？</strong><br/>
<strong>只在一家交易所（最推荐币安，币对最全）放纯 USDT 就行</strong>，不用去别的交易所开户，也不用提前囤币。<br/>
<strong>重点：一定要开 BNB 抵扣手续费！</strong>因为转一圈要交 3 次手续费，手续费省一点，能做的机会就多一倍。<br/><br/>
<strong>2. 参数怎么填？</strong><br/>
• <strong>最低净利要求</strong>：填 <strong>5 ~ 8</strong>（系统已经扣完 3 次手续费了，这里填的是转完一圈还得净剩多少）；<br/>
• <strong>单笔下单金额</strong>：币换币的盘子没那么厚，填 <strong>500 ~ 2000 刀</strong>最稳，太大了容易买贵。`,
        pitfalls: `• <strong>换了前两步，第三步价格突然变了怎么办？</strong><br/>
系统发现第三步不划算时，会直接把中间拿到的币卖回成 USDT 退出，不把币留在手里过夜。<br/><br/>
• <strong>账户里多出几毛钱卖不掉的零头碎币？</strong><br/>
连换三次经常会剩一点点尾数，去观测端【成交记录与碎币】点一下「一键把碎币换成 USDT」就清干净了。`
    },
    vip_volume_rebalance_assist: {
        title: '自动平衡仓位 & 刷 VIP 交易量（省提币费的辅助工具）',
        oneLiner: '注意：这个不是用来赚差价的！是趁两边价格持平不亏钱时，免费帮你把两边的币和 U 重新平分好，顺便刷交易量升 VIP 的工具。',
        example: `<strong>什么时候最需要开它？</strong><br/>
• <strong>场景 1（不花提币费把仓位搬平）</strong>：比如你跑了一上午跨所搬砖，结果币安的 ETH 全卖光只剩 U 了，欧易的 U 全买成 ETH 了，两边卡住没法继续跑了。如果去链上提币，又要交提币费又要干等十几分钟。开了它之后，只要两边价格刚好差不多（<strong>算上手续费不亏钱</strong>），它就自动在币安买回 ETH、欧易卖掉 ETH —— <strong>一分钱不亏就把两边仓位重新平分好了</strong>！<br/><br/>
• <strong>场景 2（刷交易量升交易所 VIP）</strong>：交易所 VIP 越高手续费越便宜。它专门挑“不亏钱打平”的机会帮你凑够 30 天交易量，等你升了 VIP，前面几个主力策略每天能省下一大笔手续费。`,
        prepAndParams: `<strong>参数怎么填？</strong><br/>
• <strong>最低净利要求</strong>：填 <strong>0.1 ~ 1</strong> 就行（意思是不亏钱、保本或者微赚几美分就可以动手搬仓）；<br/>
• <strong>单笔下单金额</strong>：填 <strong>500 ~ 2000 刀</strong>分批慢慢搬；<br/>
• 平时仓位挺平衡、也不急着刷 VIP 的时候，把它设成<strong>「已暂停」</strong>关掉就行。`,
        pitfalls: `• <strong>会不会为了刷量一直亏手续费？</strong><br/>
不会，系统算死了一定要覆盖掉两边手续费（不亏钱）才会动手，而且同样受全局每日最大亏损停机线保护，放心用。`
    },
    dislocation_wick_sniper: {
        title: '主从盘插针脱钩狙击（抓小所流动性真空大针，大所同步锁仓吃大肉）',
        oneLiner: '拿币安和欧易两家大所当真实价格标尺，趁某个薄盘交易所被砸出大针或做市商撤单脱钩时瞬间抄底，同一秒在币安开空单把风险锁死，等价格恢复平仓吃大肉。',
        example: `平时第 1 种跨所搬砖策略看到差价超过 <strong>1.5%</strong> 会自动拒单（怕是黑客盗币或暂停充提的假差价）。但币圈经常有<strong>真送钱的插针</strong>：某个二线所挂单薄，大户一脚市价单把 <strong>SOL 从 100 刀砸到 96.8 刀（跌了 3.2%）</strong>，而同一秒<strong>币安和欧易都稳稳停在 100 刀</strong>！<br/>
系统靠<strong>「双大所比对」</strong>一眼认出这是单所插针，1 秒内干两件事：<br/>
• <strong>第 1 步（抄底针尖）</strong>：立马在插针的那家交易所花 <strong>968 U 抄底买进 10 个 SOL 现货</strong>；<br/>
• <strong>第 2 步（大所锁死风险）</strong>：<strong>同一毫秒在币安开出 10 个 SOL 的 1 倍永续空单（开在 100 刀）</strong>！<br/>
<strong>最终结果：</strong>哪怕下一秒大盘真崩到 80 刀，你币安空单赚的钱也完全兜底！而几秒钟后小所价格弹回 100 刀，两边一平仓，<strong>单笔直接净赚 30 多刀（3%+ 暴利）</strong>！`,
        prepAndParams: `<strong>1. 开跑前要放什么钱？</strong><br/>
• 在容易出插针的目标交易所放好 <strong>USDT</strong>（专门用来接下插针抄底；如果手头也有现货，遇到向上暴拉插针也能高价卖掉并在大所买回）；<br/>
• 在<strong>币安主账户</strong>放好 <strong>USDT 合约保证金</strong>，用来在抄底的同一毫秒开 1 倍对冲空单锁住利润。<br/><br/>
<strong>2. 参数怎么填？</strong><br/>
• <strong>脱钩触发区间</strong>：默认 <strong>1.6% ~ 12%（160 ~ 1200 bps）</strong>才出手，既避开普通小差价，又防住暴雷归零币；<br/>
• <strong>单笔下单金额</strong>：薄盘交易所针尖挂单有限，填 <strong>600 ~ 2500 刀</strong>最容易一口气吃满针尖；<br/>
• <strong>行情深度</strong>：必须选 <strong>20 档深度 (L2Top20)</strong>，系统算完针尖真实可成交均价依然暴赚才会扣扳机。`,
        pitfalls: `• <strong>怎么防止买到交易所暴雷、黑客增发或关门停提的“死币”？（四道保命铁律）</strong><br/>
1. <strong>双大所铁锚校验</strong>：必须<strong>币安 + 欧易</strong>两家大所价格完全一致（差距 &lt; 0.25%），证明全网基本面没崩，纯粹是那一家小所流动性断档；<br/>
2. <strong>充提开放硬校验</strong>：一旦目标交易所暂停了该币种的充币或提币，风控当场一票否决绝不抄底；<br/>
3. <strong>12% 暴雷熔断顶</strong>：如果偏离超过 12%（比如跌了 40%），极可能是合约漏洞增发或交易所跑路，系统自动放弃不接飞刀；<br/>
4. <strong>币安 1 倍空单秒锁</strong>：绝不裸拿现货赌反弹，抄底同时币安空单已经锁死利润！`
    },
    perp_spatial_taker: {
        title: '跨所双永续极速价差套利（双边合约多空对锁，免囤币、低手续费）',
        oneLiner: '在合约价格偏低的交易所开多永续，同时在合约价格偏高的交易所开空永续——手续费比现货低 60% 以上，且无需预先在各所囤币即可双向抓山寨币价差。',
        example: `跨所现货双吃最大的痛点是两家所吃单费加起来高达 20~30 bps，且必须在贵的那家提前存有现货。<strong>双永续极速价差</strong>直接解决了这两个难题：<br/>
• 永续吃单费通常仅 <strong>4~6 bps/边（双边共约 10 bps）</strong>，只要山寨币跨所差出 <strong>13 bps (0.13%)</strong> 以上就能净赚钱；<br/>
• 两家交易所都只需要放 <strong>纯 USDT 保证金</strong>，随时可以做空溢价交易所、做多折价交易所，待两所合约价格向指数价回归即可平仓落袋！`,
        prepAndParams: `• <strong>资金准备</strong>：在参与的 2~5 家交易所合约账户各放 <strong>USDT 保证金</strong>即可，无需买任何现货底仓。<br/>• <strong>建议参数</strong>：最低净利 <strong>1.8 ~ 3.0 bps</strong>，深度选 <strong>5 档 (L2Top5)</strong>，单笔 <strong>$500 ~ $1,500</strong>。`,
        pitfalls: `• 合约有效杠杆务必控制在 <strong>1x ~ 2x</strong>，避免极端插针触发单边减仓；系统自动跳过 >150 bps 的异常脱钩行情。`
    },
    perp_basis_mean_reversion: {
        title: '跨所永续基差 Z-Score 统计均值回归（捕捉统计偏离脉冲）',
        oneLiner: '实时计算两家交易所永续价差的滚动均值与标准差，当瞬时价差偏离历史基线达 2.2 倍标准差（Z-Score ≥ 2.2）且覆盖手续费时反向双边锁仓。',
        example: `有些二线所永续平时长期比币安贴水 -4 bps（滚动均值 -4 bps，标准差 3 bps）。某秒跟单盘突然把二线所拉高到 +8 bps（偏离基线 +12 bps，<strong>Z-Score = 4.0</strong>）：<br/>
• 系统在币安开多永续、在二线所开空永续，等几分钟回归 -4 bps 常态即可收获 12 bps 统计回归收益。`,
        prepAndParams: `• <strong>资金准备</strong>：多所合约账户纯 <strong>USDT</strong>。<br/>• <strong>建议参数</strong>：系统自动预热 12+ 个采样点后才允许触发，最低回归净利建议 <strong>2.0 ~ 3.5 bps</strong>。`,
        pitfalls: `• 遇到单边交易所停机或 >150 bps 极端黑天鹅时系统自动屏蔽统计回归信号，防止把结构性脱锚误判为均值回归。`
    },
    cross_perp_funding_arb: {
        title: '跨所双永续资金费率差套利（多负费率所 + 空正费率所，双向吃息）',
        oneLiner: '不再苦等全市场高正费率：只要 A 所与 B 所的永续资金费率出现分歧（例如 Bybit 为 -2.1 bps 而 Hotcoin 为 +1.7 bps），做多负费率所 + 做空正费率所即可两头同时收利息！',
        example: `传统同所期现吃息只有在牛市正费率很高时才有机会；但在震荡或熊市，不同交易所多空散户结构不同，经常出现<strong>跨所费率劈叉</strong>：<br/>
• 假设 <code>ARB/USDT</code> 在 Bybit 费率为 <strong>-2.16 bps/8h</strong>（空头赔钱给多头），在 Hotcoin 为 <strong>+1.71 bps/8h</strong>（多头赔钱给空头）；<br/>
• 我们在 <strong>Bybit 开多永续（每 8 小时白拿 +2.16 bps）</strong>，同时在 <strong>Hotcoin 开空永续（每 8 小时再白拿 +1.71 bps）</strong>，合起来每 8 小时净收 <strong>+3.87 bps（折合年化 42.4% APR）</strong>，且双边合约建仓费仅约 11 bps，不到 1 天即可回本！`,
        prepAndParams: `• <strong>资金准备</strong>：在 2~5 家交易所合约账户备好 <strong>纯 USDT</strong>，保持 <strong>1x ~ 2x</strong> 低杠杆。<br/>• <strong>建议参数</strong>：费率差折合年化 ≥ 18%~25%，最大逆向建仓基差 ≤ 8 bps。`,
        pitfalls: `• 关注两边资金费率结算时间点与费率反转，当两所费率差收窄至接近 0 时平仓换车到更高费率差币种。`
    },
    stablecoin_bridge_fx: {
        title: '稳定币桥梁隐含汇率套利（利用 USDC/USDT、FDUSD/USDT 零费/超低费通道）',
        oneLiner: '利用主流交易所稳定币直兑对（USDC/USDT、FDUSD/USDT）免佣或 0.01% 超低手续费优势，捕捉同一币种在 USDT 盘与 USDC/FDUSD 盘之间的瞬时隐含汇率差。',
        example: `普通三角套利（USDT→BTC→ETH→USDT）要交 3 份高额现货吃单费（共约 30 bps）；而<strong>稳定币桥梁环（USDT → USDC/FDUSD → SOL → USDT）</strong>中，稳定币兑换腿手续费仅 <strong>0 ~ 1 bps</strong>，总摩擦立降三分之一以上！当行情剧烈波动时，<code>SOL/USDC</code> 盘口往往比 <code>SOL/USDT</code> 慢半拍，系统瞬间在单所内闭环换回更多 USDT。`,
        prepAndParams: `• <strong>资金准备</strong>：单家主流交易所（首选 <strong>币安 / OKX / Bybit</strong>）现货账户放 <strong>纯 USDT</strong>。<br/>• <strong>建议参数</strong>：最低净利 <strong>1.0 ~ 2.0 bps</strong>，单笔 <strong>$500 ~ $1,500</strong>。`,
        pitfalls: `• 系统内置稳定币脱锚护盾（USDC/FDUSD 偏离 $1.00 超过安全阈值时自动熔断），避免稳定币本身剧烈脱锚风险。`
    },
    quant_xs_momentum: {
        title: '量化多空截面强弱对冲（做多最强逼空币 + 做空最弱拥挤币）',
        oneLiner: '结合风险调整动量、前 10 档盘口买盘支撑与资金费率拥挤度对全市场永续合约实时打分，等金额做多最强币、做空最弱币，剥离比特币大盘暴涨暴跌风险，纯赚币种分化收益。',
        example: `假如大盘横盘，<code>SOL</code> 过去 15 分钟稳步放量上涨且资金费率仍为负值（空头拥挤逼空），而 <code>XRP</code> 滞涨走弱且多头费率高达 +3 bps：<br/>• 系统同时在永续合约<strong>做多 $500 SOL + 做空 $500 XRP</strong>（总敞口完全对冲）；无论大盘涨跌，只要强者继续跑赢弱者即可稳赚超额收益，且不受 VIP0 费率掣肘！`,
        prepAndParams: `• <strong>资金准备</strong>：主流交易所永续合约账户放 <strong>纯 USDT</strong>。<br/>• <strong>建议参数</strong>：最低预期净利 <strong>8.0 ~ 12.0 bps</strong>，深度选 <strong>20 档 (L2Top20)</strong>。`,
        pitfalls: `• 系统自动在 15 分钟持仓窗口后用真实买卖盘口与双边手续费验真模拟盈亏，可在面板直接观察真实扣费胜率后再切入小额实盘。`
    },
    quant_obi_reversal: {
        title: '量化微观盘口失衡与短时超调反转（OBI + Z-Score 均值回归）',
        oneLiner: '当某币种 5 分钟偏离度达到 Z-Score ≥ 2.15（短时急跌或急拉超调）且 L2 前 10 档逆向挂单墙开始显著增厚吸收抛压时，捕捉高盈亏比的脉冲反弹/回落。',
        example: `散户连环止损把某币 1 分钟内急砸 -35 bps（Z-Score = -2.8），此时系统检测到买一至买十挂单厚度达到卖盘的 2.1 倍（主力大单在底部接盘）且微价格上翘，立即触发超跌回归信号！`,
        prepAndParams: `• <strong>资金准备</strong>：单家或多家永续合约账户放 <strong>纯 USDT</strong>。<br/>• <strong>建议参数</strong>：最低扣费净利 <strong>6.0 ~ 10.0 bps</strong>，深度必须开启 <strong>20 档 (L2Top20)</strong>。`,
        pitfalls: `• 严格要求盘口挂单失衡度（OBI）与微价格反向确认才触发，绝不在买盘空虚的单边崩盘途中盲目接飞刀。`
    },
    quant_vol_breakout: {
        title: '量化波动率通道突破与跨所共振 CTA（顺势趋势跟踪）',
        oneLiner: '监测 15 分钟高低波动率通道突破，叠加多交易所价格共振、L2 盘口顺向买压确认与资金费率未过热过滤假突破，单笔目标空间大，天然适合普通 VIP0 费率账户。',
        example: `横盘蓄势后价格放量突破过去 15 分钟最高点、5 分钟涨幅超过 2 倍滚动波动率、买盘前 5 档持续垫厚且资金费率未过热，系统顺势做多捕捉主升浪。`,
        prepAndParams: `• <strong>资金准备</strong>：永续合约账户放 <strong>纯 USDT</strong>。<br/>• <strong>建议参数</strong>：最低预期净利 <strong>8.0 ~ 15.0 bps</strong>，深度选 <strong>20 档</strong>。`,
        pitfalls: `• 震荡市胜率约 42%~50%，依靠高盈亏比（赚大波段、小止损）获利，建议与多空截面或资金费率套利组合运行平滑曲线。`
    },
    quant_ml_gbdt: {
        title: '量化机器学习自进化直方图 GBDT（零人工闭环训练 + 样本外门禁）',
        oneLiner: '服务端纯 Rust 自动流式读取本地 Snappy Parquet 样本库，基于 17 维盘口微观与跨所特征训练多空双森林 GBDT，仅在 15m 隔离带样本外盲测扣费净收益为正时自动热更新上线。',
        example: `系统积累达标样本后自动按时间轴切分前 70% 训练、中间 15 分钟隔离防穿越、后 30% 盲测；只有盲测扣完双边手续费与点差仍净赚 ≥ +0.50 bps 且胜率 ≥ 50.5% 时才自动上线推理。`,
        prepAndParams: `• <strong>全自动闭环</strong>：无需下载或部署 Python，峰值训练内存 &lt; 15 MB，每 6 小时自动滚动重训适应最新行情。`,
        pitfalls: `• 样本尚未攒够或市场处于无序噪音期时，样本外门禁会自动拦截新模型上线，杜绝过拟合模型盲目交易。`
    },
    quant_hl_cascade: {
        title: 'Hyperliquid 链上强平瀑布与多空拥挤反转（链上透明 OI + 预言机溢价）',
        oneLiner: '直接读取 Hyperliquid L1 链上公开透明的未平仓合约量（Open Interest）、预言机溢价（Oracle Premium）与 1 小时高频资金费率，精准捕捉连环爆仓出清后的均值回归及极端杠杆拥挤衰竭。',
        example: `中心化交易所（CEX）的爆仓与真实持仓变化有延迟黑盒，而 <strong>Hyperliquid 所有仓位与强平都在 L1 链上实时透明广播</strong>：<br/>
• <strong>形态 1（连环强平出清反弹）</strong>：<code>SOL</code> 1 分钟急砸 -30 bps，同时系统监测到 Hyperliquid 链上 <strong>OI 1 分钟骤降 -1.8%</strong>（高倍多头已被彻底强平出清），且 L2 买盘前 5 档重新垫厚吸收余压，立即反向做多吃强平超调回归！<br/>
• <strong>形态 2（极端杠杆拥挤衰竭）</strong>：1 小时资金费率飙至 <strong>+2.5 bps/h（年化 &gt;210%）</strong>、预言机正溢价高企且 5m OI 急速膨胀后开始拐头跌破，顺势捕捉多头踩踏回落。<br/>
• <strong>跨资产扩展</strong>：同步支持 <code>PAXG/USDT</code>（7×24h 链上黄金）与 <code>HYPE/USDT</code> 跨 CEX 价差、1 小时资金费套利及【资金与持仓操作】页官方 HLP 金库被动做市分红。`,
        prepAndParams: `• <strong>资金准备</strong>：Hyperliquid 账户充值 <strong>Arbitrum USDC</strong>（系统自动按实时 <code>USDC/USDT</code> 盘口汇率折算跨所价差，防稳定币汇差误报），建议绑定 <strong>API Agent 交易子私钥</strong>。<br/>• <strong>建议参数</strong>：最低扣费净利 <strong>6.0 ~ 10.0 bps</strong>，深度选 <strong>20 档 (L2Top20)</strong>。`,
        pitfalls: `• 必须等链上 OI 实质骤降（强平已完成）且 L2 盘口逆向挂单吸收确认后才入场，绝不在 OI 尚未出清的下跌中继盲目接刀。`
    }
};

const STRATEGY_GUIDES_EN = {
    spatial_taker_taker: {
        title: 'Cross-Exchange Spot Spatial Arbitrage (Simultaneous Buy & Sell)',
        oneLiner: 'Buy a coin on whichever exchange is cheaper and sell the exact same amount in the same millisecond on the pricier exchange to pocket the spread.',
        example: `Suppose <strong>ETH</strong> is trading at <strong>$3,400</strong> on Binance while selling at <strong>$3,408</strong> on OKX — an $8 spread.<br/>
If you bought on Binance and withdrew on-chain to OKX, the spread would vanish long before confirmation. Instead, you <strong>pre-position USDT on Binance and 1 ETH on OKX</strong>:<br/>
• <strong>Leg 1 (Same millisecond)</strong>: Spend 3,400 USDT on Binance to <strong>buy 1 ETH</strong>;<br/>
• <strong>Leg 2 (Same millisecond)</strong>: <strong>Sell 1 ETH</strong> on OKX for 3,408 USDT.<br/>
<strong>Net Result:</strong> Your total ETH holding is still 1 ETH (shifted from OKX to Binance), and after ~$5 in dual-leg fees your USDT balance is <strong>instantly +$3 richer</strong> with zero directional exposure.`,
        prepAndParams: `<strong>1. Capital Preparation</strong><br/>
Hold <strong>50% USDT and 50% Coin on both exchanges</strong> (e.g., $2,000 USDT + 0.5 ETH each). You cannot sell on the expensive venue without inventory!<br/>
<span class="muted">(Worried about coin price drops? Open a 1x short hedge in [Spot Inventory Hedge] to lock 100% of your USD principal.)</span><br/><br/>
<strong>2. Recommended Parameters</strong><br/>
• <strong>Min Net Edge</strong>: Set <strong>4 ~ 6 bps</strong> (fees are already deducted automatically; 5 bps = at least $0.50 net profit per $1,000 traded);<br/>
• <strong>Market Depth</strong>: Use <strong>BBO</strong> or <strong>L2 Top-5</strong> for BTC/ETH; use <strong>L2 Top-20</strong> for thinner altcoins to avoid slippage.`,
        pitfalls: `• <strong>What if one leg fills and the other misses?</strong><br/>
If liquidity disappears on the second leg, the engine automatically flattens the filled leg within milliseconds (costing only a few cents in fees) so you never hold naked directional risk.<br/><br/>
• <strong>What if one side runs out of coin inventory?</strong><br/>
Wait for reverse spreads to naturally move inventory back, or use [Cross-Exchange Transfers] to rebalance via low-fee chains like Arbitrum.<br/><br/>
• <strong>Are huge 3%+ spreads safe?</strong><br/>
Abnormally wide spreads usually mean deposits/withdrawals are suspended. Our Fake-Spread Trap Shield automatically blocks entry above 150 bps or on frozen wallets.`
    },
    spatial_maker_taker: {
        title: 'Cross-Exchange Maker-Taker Arbitrage (Rest Limit Order First to Cut Fees in Half)',
        oneLiner: 'Instead of paying two expensive Taker fees, rest a limit order on one exchange first (near-zero fee or Maker rebate) and immediately hedge on the second exchange once filled.',
        example: `Strategy #1 is fast, but crossing the spread on both sides pays <strong>two Taker fees</strong>, making small everyday spreads unprofitable.<br/>
Maker-Taker flips the fee math in your favor:<br/>
• Suppose SOL is <strong>$100.00</strong> on Binance. You rest a passive <strong>Limit Sell at $100.12</strong> on Bybit (paying ~0 Maker fee or earning a negative Maker rebate);<br/>
• The instant someone buys your $100.12 order on Bybit, the engine <strong>immediately buys SOL at $100.00 on Binance</strong> to replenish inventory.<br/>
<strong>Net Result:</strong> Cutting fees in half unlocks tight spreads other bots ignore, multiplying daily trade frequency several times over!`,
        prepAndParams: `<strong>1. Capital Preparation</strong><br/>
Just like Strategy #1, hold both <strong>USDT and Base Coin</strong> across your paired exchanges. Place the passive Maker leg on the account with your best Maker fee / VIP rebate.<br/><br/>
<strong>2. Recommended Parameters</strong><br/>
• <strong>Min Net Edge</strong>: Set <strong>4 ~ 8 bps</strong> (leaves a small cushion in case the hedge venue ticks by 1-2 bps);<br/>
• <strong>Order Notional</strong>: Keep moderate at <strong>$300 ~ $1,500</strong> so the Taker hedge leg fills 100% on top-of-book depth;<br/>
• <strong>Market Depth</strong>: <strong>L2 Top-20</strong> is recommended for accurate depth VWAP tracking.`,
        pitfalls: `• <strong>Does an unfilled resting limit order cost anything?</strong><br/>
Zero! Unfilled Maker orders pay $0 in fees, and whenever the reference venue moves, the engine cancels and re-quotes automatically.<br/><br/>
• <strong>When should I be careful?</strong><br/>
During sudden flash crashes, an aggressive sweep can fill your Maker bid right as the hedge venue ticks lower. Keep single-order size modest — range-bound markets are its sweet spot.`
    },
    derivatives_funding_lifecycle: {
        title: 'Delta-Neutral Cash & Carry (Buy Spot + Short 1x Perp to Collect Funding Yield)',
        oneLiner: 'Buy Spot and short the exact same quantity on 1x Perpetual futures so price swings cancel out to zero while collecting 8-hour funding payments.',
        example: `In bullish markets, Perpetual traders pay shorts a <strong>Funding Fee every 8 hours (3x/day)</strong> — often yielding <strong>20% ~ 60%+ APR</strong>.<br/>
Suppose you allocate <strong>$10,000</strong> to ETH Cash & Carry:<br/>
• Buy <strong>$5,000 of ETH Spot</strong> and open a matching <strong>$5,000 1x ETH Perp Short</strong>;<br/>
• If ETH <strong>rises +$500</strong>: Spot gains +$500, Perp short loses -$500 — <strong>principal stays $10,000</strong>;<br/>
• If ETH <strong>drops -$500</strong>: Spot loses -$500, Perp short gains +$500 — <strong>principal still stays $10,000</strong>!<br/>
<strong>Net Result:</strong> Zero price-direction risk while collecting funding payouts every 8 hours. Entry fees typically break even in 1-2 days, and the system unwinds both legs automatically if funding turns negative.`,
        prepAndParams: `<strong>1. Capital Preparation (Simplest Setup!)</strong><br/>
<strong>You only need pure USDT on a single exchange!</strong> No pre-bought coins and no cross-exchange transfers needed.<br/>
Using an OKX or Bybit <strong>Unified Trading Account (UTA)</strong> is highly recommended so your Spot leg counts as shared margin collateral.<br/><br/>
<strong>2. Recommended Parameters</strong><br/>
• <strong>Order Notional</strong>: Scales smoothly for larger capital — <strong>$1,000 ~ $10,000</strong> per tranche;<br/>
• <strong>Market Depth</strong>: Not a sub-millisecond race; standard <strong>L2 Top-5</strong> depth is ideal.`,
        pitfalls: `• <strong>What if a violent rally threatens to liquidate the short leg?</strong><br/>
We cap leverage at 1x-3x, and if Liquidation Distance ever drops below <strong>15%</strong>, the engine automatically deleverages both legs synchronously before liquidation can occur.<br/><br/>
• <strong>Which coin should I pick?</strong><br/>
Check [Orderbooks & Funding] on the Observation Desk and target pairs badged green with <strong>High Yield (> 25% APR)</strong>.`
    },
    auto_graph_triangular: {
        title: 'Single-Exchange Triangular Arbitrage (USDT -> Coin A -> Coin B -> USDT)',
        oneLiner: 'Using pure USDT inside one exchange, exploit fleeting cross-rate mispricings across three pairs within <1 second to end up with more USDT.',
        example: `Everyone watches <code>BTC/USDT</code> and <code>ETH/USDT</code>, but exchanges also list the direct cross pair <strong><code>ETH/BTC</code></strong>.<br/>
When BTC spikes abruptly, <code>BTC/USDT</code> jumps first while <code>ETH/BTC</code> lags by a fraction of a second — letting you buy ETH at an implied discount:<br/>
• <strong>Leg 1</strong>: Spend <strong>1,000 USDT</strong> to buy BTC;<br/>
• <strong>Leg 2</strong>: Immediately swap that BTC into discounted ETH via <code>ETH/BTC</code>;<br/>
• <strong>Leg 3</strong>: Immediately sell ETH back into USDT — receiving <strong>1,001.50 USDT</strong>!<br/>
<strong>Net Result:</strong> All 3 legs finish in under 1 second, leaving you in <strong>100% pure USDT with +$1.50 net profit</strong> and zero overnight coin inventory.`,
        prepAndParams: `<strong>1. Capital Preparation</strong><br/>
<strong>Deposit pure USDT on a single exchange (Binance recommended for deepest cross-pair liquidity)</strong>.<br/>
<strong>Tip: Enable BNB fee discount!</strong> Because a cycle pays 3 legs of fees, a 25% BNB fee discount doubles the number of profitable cycles.<br/><br/>
<strong>2. Recommended Parameters</strong><br/>
• <strong>Min Net Edge</strong>: Set <strong>5 ~ 8 bps</strong> (all 3 leg fees are already deducted by the engine);<br/>
• <strong>Order Notional</strong>: Cross pairs (<code>ETH/BTC</code>, <code>SOL/BTC</code>) have thinner books — <strong>$500 ~ $2,000</strong> avoids slippage.`,
        pitfalls: `• <strong>What if Leg 3 moves after Leg 1 & 2 fill?</strong><br/>
The coordinator immediately exits the intermediate coin back to USDT at market so you never hold unhedged altcoins overnight.<br/><br/>
• <strong>Tiny leftover coin fractions?</strong><br/>
3-leg fills leave small lot-step dust; click [Sweep Dust to USDT] in [Trade Blotter & Dust] anytime to convert them cleanly.`
    },
    vip_volume_rebalance_assist: {
        title: 'Zero-Fee Inventory Rebalancer & VIP Volume Farming Assistant',
        oneLiner: 'Note: This is an operational utility, not a profit-seeking alpha bot! It rebalances split coin/USDT inventory at break-even (saving withdrawal fees) while building 30-day VIP volume.',
        example: `<strong>When is this tool most useful?</strong><br/>
• <strong>Use Case 1 (Zero-Withdrawal-Fee Inventory Rebalance)</strong>: After a busy morning of spatial arbitrage, Binance might hold only USDT while OKX holds all your ETH. Instead of paying on-chain gas fees and waiting 15 minutes, this bot waits for moments when prices align at <strong>zero net loss after fees</strong>, buying ETH back on Binance and selling on OKX for free!<br/><br/>
• <strong>Use Case 2 (Climbing Exchange VIP Fee Tiers)</strong>: Higher 30-day volume unlocks lower Taker/Maker fees across all your primary alpha strategies.`,
        prepAndParams: `<strong>Recommended Parameters</strong><br/>
• <strong>Min Net Edge</strong>: Set <strong>0.1 ~ 1.0 bps</strong> (executes at break-even or +a few cents after covering dual-leg fees);<br/>
• <strong>Order Notional</strong>: <strong>$500 ~ $2,000</strong> in gradual tranches;<br/>
• Keep it <strong>Paused</strong> whenever your inventory is already balanced and you aren't farming a VIP tier.`,
        pitfalls: `• <strong>Could it bleed fees trying to farm volume?</strong><br/>
No — the engine strictly requires gross spread to cover 100% of dual-leg fees (net >= +0.1 bps) and remains bound by the global Daily Drawdown Kill-Switch.`
    },
    dislocation_wick_sniper: {
        title: 'Anchor-Target Dislocation & Flash-Wick Sniper (Dual-Anchor Consensus + 1x Perp Lock)',
        oneLiner: 'Use Binance + OKX dual-anchor consensus as your true fair-price ruler: when a thin/lagging exchange suffers a 1.6%~12% flash wick, snipe the discounted Spot and simultaneously lock 100% directional risk with a 1x Perp short on Binance.',
        example: `Standard spatial arbitrage blocks spreads above <strong>1.5% (150 bps)</strong> to avoid frozen-wallet traps. Yet crypto venues frequently suffer genuine <strong>single-venue liquidity vacuums</strong>: suppose a whale market-sells on a thinner exchange, wicking <strong>SOL from $100.00 down to $96.80 (-3.2%)</strong> while <strong>both Binance and OKX stand rock-solid at $100.00</strong>!<br/>
Using <strong>Dual-Anchor Consensus</strong>, the sniper verifies global fair value hasn't broken and fires two legs in the same millisecond:<br/>
• <strong>Leg 1 (Snipe the Wick)</strong>: Spend <strong>968 USDT</strong> on the dislocated exchange to <strong>buy 10 SOL Spot</strong> at the wick tip;<br/>
• <strong>Leg 2 (Lock Delta on Primary Anchor)</strong>: Simultaneously open a <strong>10 SOL 1x Perp Short at $100.00 on Binance</strong>!<br/>
<strong>Net Result:</strong> Even if the entire market crashes to $80 a second later, your Binance Perp short protects 100% of principal! Once the thin book mean-reverts back to $100, unwinding both legs pockets <strong>+$30+ net profit (>3% capture in one shot)</strong>!`,
        prepAndParams: `<strong>1. Capital Preparation</strong><br/>
• Hold <strong>USDT</strong> on thinner/secondary exchanges to snipe downward flash wicks (and optional working Spot inventory to sell upward short-squeeze spikes);<br/>
• Hold <strong>USDT Perp margin on your Primary Anchor (Binance)</strong> so the instant 1x short hedge executes without margin rejection.<br/><br/>
<strong>2. Recommended Parameters</strong><br/>
• <strong>Dislocation Band</strong>: Default <strong>160 ~ 1,200 bps (1.6% ~ 12.0%)</strong> — above normal spatial spreads, capped below catastrophic exploit drops;<br/>
• <strong>Order Notional</strong>: Thin-book wicks have limited tip liquidity — <strong>$600 ~ $2,500</strong> fills cleanly without self-slippage;<br/>
• <strong>Market Depth</strong>: Always use <strong>L2 Top-20</strong> so L2 VWAP confirms real fillable depth at the wick price.`,
        pitfalls: `• <strong>How do we avoid catching a "falling knife" from an exchange hack, token exploit, or frozen wallet? (4 Iron Safeguards)</strong><br/>
1. <strong>Dual-Anchor Consensus (&le; 25 bps)</strong>: Both <strong>Binance AND OKX</strong> must agree tightly on fair value, proving the move is an isolated single-venue liquidity vacuum rather than a fundamental crash;<br/>
2. <strong>Mandatory Open-Wallet Gate</strong>: If deposits or withdrawals on the target exchange are suspended in [Coin Precision & Wallets], RiskEngine vetoes the snipe immediately;<br/>
3. <strong>1,200 bps (12%) Exploit Ceiling</strong>: Deviations >12% (e.g., -40% infinite-mint exploit or insolvency) are automatically blocked;<br/>
4. <strong>Instant 1x Perp Delta Lock</strong>: Never holds naked Spot hoping for a bounce — directional Beta is neutralized on millisecond zero!`
    },
    perp_spatial_taker: {
        title: 'Cross-Venue Dual-Perp Spatial Arbitrage (Low Fees, Zero Coin Inventory)',
        oneLiner: 'Go Long Perp on the cheaper exchange and Short Perp on the richer exchange simultaneously — cutting Spot Taker fees by 60%+ with zero pre-positioned coin inventory.',
        example: `Instead of paying 20~30 bps in dual Spot Taker fees and holding Spot bags across exchanges, Perp Taker fees average 4~6 bps/leg (~10 bps total), unlocking frequent 12~35 bps altcoin lead-lag spreads using pure USDT margin.`,
        prepAndParams: `• Hold <strong>USDT Perp margin</strong> across ≥2 exchanges.<br/>• Set Min Net Edge to <strong>1.8 ~ 3.0 bps</strong> and Depth to <strong>L2 Top-5</strong>.`,
        pitfalls: `• Keep effective leverage at 1x~2x so volatile altcoins never trigger premature margin liquidation.`
    },
    perp_basis_mean_reversion: {
        title: 'Cross-Perp Spread Z-Score Statistical Mean-Reversion',
        oneLiner: 'Tracks rolling Perp spread mean and std-dev across venues, entering delta-neutral Long/Short Perp trades when Z-Score >= 2.2.',
        example: `Captures temporary 2.2+ sigma basis spikes relative to each exchange pair's own historical rolling spread baseline and harvests the reversion back to mean.`,
        prepAndParams: `• Pure <strong>USDT Perp margin</strong> on ≥2 exchanges; Min Net Edge <strong>2.0 ~ 3.5 bps</strong>.`,
        pitfalls: `• Automatically suppresses signals above 150 bps so black-swan exchange dislocations are never treated as routine mean-reversion.`
    },
    cross_perp_funding_arb: {
        title: 'Cross-Venue Dual-Perp Funding Rate Differential Arbitrage',
        oneLiner: 'Long Perp on a negative/low-funding exchange and Short Perp on a positive/high-funding exchange to earn funding yield on both legs simultaneously.',
        example: `If Exchange A quotes -2.16 bps/8h while Exchange B quotes +1.71 bps/8h, going Long on A + Short on B collects +3.87 bps every 8h (42.4% APR) even in neutral or bearish markets!`,
        prepAndParams: `• Pure <strong>USDT Perp margin</strong> on 2~5 venues at 1x~2x leverage; break-even typically < 1.5 days.`,
        pitfalls: `• Monitor funding convergence and rotate into higher-differential pairs once rates equalize.`
    },
    stablecoin_bridge_fx: {
        title: 'Zero/Low-Fee Stablecoin Bridge Implied FX Arbitrage',
        oneLiner: 'Uses zero-fee or 0.01%-fee USDC/USDT & FDUSD/USDT spot pairs to capture implied FX lag between USDT-quoted and USDC/FDUSD-quoted crypto books.',
        example: `Replaces one expensive crypto leg with a 0~1 bps stablecoin FX leg (USDT -> USDC/FDUSD -> Asset -> USDT), lowering 3-leg fee friction by 35%+.`,
        prepAndParams: `• Pure <strong>USDT Spot balance</strong> on Binance, OKX, or Bybit; Min Net Profit <strong>1.0 ~ 2.0 bps</strong>.`,
        pitfalls: `• Protected automatically by the built-in Stablecoin Depeg Shield.`
    },
    quant_xs_momentum: {
        title: 'Quant Cross-Sectional Long/Short Momentum & Funding Crowding Basket',
        oneLiner: 'Scores all active Perp contracts by risk-adjusted momentum, L2 orderbook support, and funding crowding, pairing equal-notional Long Strongest + Short Weakest for Beta-neutral Alpha.',
        example: `Pairs $500 Long on the highest-ranked squeeze candidate with $500 Short on the weakest overcrowded Perp, neutralizing market-wide BTC swings while beating VIP0 fees.`,
        prepAndParams: `• Pure <strong>USDT Perp margin</strong>; Min Net Edge <strong>8.0 ~ 12.0 bps</strong>; Depth <strong>L2 Top-20</strong>.`,
        pitfalls: `• Verify live 15-minute post-fee markout win rate in ShadowPaper before promoting to CanaryLive.`
    },
    quant_obi_reversal: {
        title: 'Quant Microstructure Orderbook Imbalance (OBI) & Z-Score Reversal',
        oneLiner: 'Captures short-term Z-Score >= 2.15 oversold/overbought extremes only when L2 Top-10 passive liquidity walls confirm exhaustion and absorption.',
        example: `Enters mean-reversion Perp trades after sharp 1-minute liquidation spikes when top-10 bid/ask depth flips >= 24% in the reversal direction.`,
        prepAndParams: `• Pure <strong>USDT Perp margin</strong>; Min Net Edge <strong>6.0 ~ 10.0 bps</strong>; Depth <strong>L2 Top-20</strong>.`,
        pitfalls: `• OBI + Microprice confirmation blocks catching unabsorbed falling knives.`
    },
    quant_vol_breakout: {
        title: 'Quant 15m Volatility Channel Breakout & Multi-Venue Consensus CTA',
        oneLiner: 'Enters directional Perp trends on 15-minute channel breakouts confirmed by 2x volatility expansion, L2 orderbook thrust, and uncrowded funding.',
        example: `Targets 25~120+ bps trend bursts where VIP0 round-trip Perp fees (~8-10 bps) represent a small fraction of gross move.`,
        prepAndParams: `• Pure <strong>USDT Perp margin</strong>; Min Net Edge <strong>8.0 ~ 15.0 bps</strong>; Depth <strong>L2 Top-20</strong>.`,
        pitfalls: `• Trend-following thrives on high reward-to-risk ratios; pair with funding carry for smooth equity curves.`
    },
    quant_ml_gbdt: {
        title: 'Quant Self-Evolving Histogram GBDT (Zero-Touch In-Process Auto-ML)',
        oneLiner: 'Pure-Rust background trainer fits dual Long/Short Histogram GBDT forests on 17 dimensionless microstructure features and hot-swaps models only after passing Purged Walk-Forward OOS net-profit gates.',
        example: `Enforces chronological 70% Train -> 15m Embargo -> 30% Blind OOS validation; automatically rejects models that fail post-fee profitability on unseen future ticks.`,
        prepAndParams: `• Zero Python dependencies (&lt;15 MB peak RAM); pure <strong>USDT Perp margin</strong>; automatic 6-hour rolling retrain.`,
        pitfalls: `• Stays silent during initial sample accumulation or noisy regimes where OOS net edge is below +0.50 bps.`
    },
    quant_hl_cascade: {
        title: 'Hyperliquid On-Chain OI Liquidation Cascade & Funding Crowding Reversal',
        oneLiner: 'Ingests Hyperliquid L1 transparent Open Interest (OI), Oracle Premium, and 1-hour funding rates to capture post-liquidation exhaustion bounces and crowded-leverage unwinds.',
        example: `Detects >=0.60% 1-minute OI flushes paired with >=16 bps price dislocations and L2 Top-5 passive orderbook absorption, plus 24/7 PAXG/USDT & HYPE/USDT cross-venue pricing normalized by live USDC/USDT FX.`,
        prepAndParams: `• Deposit <strong>USDC on Hyperliquid L1</strong> (configure 0x Master Wallet + 0x EIP-712 Agent Sub-Key); Min Net Edge <strong>6.0 ~ 10.0 bps</strong>; Depth <strong>L2 Top-20</strong>.`,
        pitfalls: `• Requires verified OI flush + L2 OBI absorption before entry so unexhausted waterfalls are never caught prematurely.`
    }
};

const STRATEGY_DEPLOY_SPECS = {
    spatial_taker_taker: {
        badge: '极速拼延迟 · 双边吃单',
        prereq: '• <strong>账户与底仓</strong>：至少 2 家交易所开通现货交易 API（<strong>严禁勾选提币权限</strong>），且两边必须各预留 <strong>50% USDT + 50% 目标现货</strong>（可配合【现货底仓保值对冲】开 1x 空单防币价下跌）。<br/>• <strong>费率硬门槛</strong>：双边吃单付 2 份 Taker 费，散户默认费率（双边共 20 bps）几乎无利可图；<strong>必须开启 BNB/OKB 抵扣（降至 ≤ 7.5 bps/边）或具备 VIP1+ / 零费率币对</strong>。',
        latency: '• <strong>推荐延迟</strong>：Worker 到主所 <strong>≤ 5 ms</strong>、辅所 <strong>≤ 20 ms</strong>（强烈建议绑定 <strong>东京 ap-northeast-1</strong> 节点贴近币安）。<br/>• <strong>高延迟后果</strong>：若延迟 <strong>&gt; 30~50 ms</strong>，订单在途时盘口易被同行抢空，导致第 1 腿成交、第 2 腿撤单并频繁触发<strong>自动平仓回滚</strong>，虽无裸敞口但会磨损手续费；<strong>家用宽带（&gt;80 ms）不建议实盘开启</strong>。',
        minCapital: '• <strong>单笔硬下限</strong>：交易所限制约 $10，考虑步长截断与回滚余量<strong>单笔建议 ≥ $50</strong>。<br/>• <strong>建议启动总资金</strong>：<strong>≥ $2,000</strong>（如两家所各放 $500 U + $500 等值主流币）；主力舒适规模 <strong>$10,000 ~ $100,000</strong>。',
        defaultCfg: '• <strong>系统默认参数</strong>：币对 <code>BTC / ETH / SOL</code> ｜ 深度 <strong>一档 BBO</strong> ｜ 最低净利 <strong>4.2 bps</strong>（已扣双边手续费） ｜ 单笔 <strong>$1,500</strong> ｜ 滑点缓冲 <strong>1.0 bps</strong>。<br/>• <strong>调参建议</strong>：首次上线先选「小额验证 ($250 上限)」；若跑挂单较薄的山寨币，务必改为 <strong>20 档深度</strong>并将最低净利调至 <strong>6 ~ 8 bps</strong>。'
    },
    spatial_maker_taker: {
        badge: '高频高性价比 · 省一半手续费',
        prereq: '• <strong>账户分工</strong>：<strong>挂单腿（Maker）</strong>放在 Maker 费率最低甚至有负费率返佣的平台（如 Bybit / OKX，0 ~ 2 bps）；<strong>对冲腿（Taker）</strong>放在深度最厚的定价主所（币安）。<br/>• <strong>底仓要求</strong>：做现货需双所预留 <strong>USDT + 对应币</strong>；若做双永续合约跨所基差，两边只需放纯 <strong>USDT 保证金</strong>。',
        latency: '• <strong>推荐延迟</strong>：到<strong>挂单所机房 ≤ 3~8 ms</strong>（挂 Bybit 绑<strong>新加坡节点</strong>，挂欧易绑<strong>香港节点</strong>），到对冲主所 ≤ 25 ms。<br/>• <strong>高延迟后果</strong>：最怕<strong>“撤单慢半拍”</strong>——主所暴跌时若撤单延迟 <strong>&gt; 30 ms</strong>，旧挂单易被毒流砸穿，转身去主所对冲时价格已跌，产生逆向选择滑点。',
        minCapital: '• <strong>单笔硬下限</strong>：<strong>≥ $50</strong>（防止挂单部分成交后，去对冲所补货金额低于交易所 $10 最小门槛）。<br/>• <strong>建议启动总资金</strong>：<strong>≥ $1,500</strong>（双所各 $750 等值资产）；舒适运行规模 <strong>$5,000 ~ $50,000</strong>。',
        defaultCfg: '• <strong>系统默认参数</strong>：默认处于<strong>「模拟试跑（不真下单）」</strong> ｜ 币对 <code>ARB / SOL</code> ｜ 深度 <strong>20 档 (L2Top20)</strong> ｜ 最低净利 <strong>2.5 bps</strong> ｜ 单笔 <strong>$800</strong> ｜ 挂单超时重挂 <strong>2200 ms</strong>。<br/>• <strong>调参建议</strong>：先在观测端确认 <strong>50ms 信号存活率 ≥ 85%</strong> 再切实盘；单笔不宜超过盘口前 3 档挂单量的 30%。'
    },
    derivatives_funding_lifecycle: {
        badge: '新手首选 · 大资金稳健吃息',
        prereq: '• <strong>账户强烈建议</strong>：优先开启欧易（OKX）或 Bybit 的<strong>「统一交易账户 (UTA)」</strong>——买进的现货可直接折算 85%~98% 共享保证金给永续空单兜底，抗暴涨插针能力翻倍。<br/>• <strong>底仓要求</strong>：<strong>极简！只需在单家交易所放纯 USDT</strong>，无需提前买币，无需跨所转钱。',
        latency: '• <strong>推荐延迟</strong>：<strong>≤ 100~150 ms 即可稳定运行</strong>（对延迟最不敏感的模型，普通云服务器均可跑，默认绑<strong>香港节点</strong>）。<br/>• <strong>高延迟后果</strong>：持仓周期为 8 小时至数周，建仓慢几十毫秒几乎不影响吃息收益；仅需保持连接稳定以确保极端暴涨 <strong>&lt;15% 强平距离自动减仓保护</strong>及时触发。',
        minCapital: '• <strong>单笔硬下限</strong>：<strong>≥ $100</strong>（即 $50 买现货 + $50 开 1x 空单，满足主流合约最小张数）。<br/>• <strong>建议启动总资金</strong>：<strong>≥ $1,000 纯 USDT</strong> 即可跑通；<strong>资金容量上限最高（$10,000 ~ $500,000+）</strong>，大资金自动走 TWAP 分批建仓。',
        defaultCfg: '• <strong>系统默认参数</strong>：币对 <code>ETH / SOL</code> ｜ 深度 <strong>5 档 (L2Top5)</strong> ｜ 建仓门槛 <strong>≥ 2.5 bps/8h（年化 ≥ 25% APR）</strong> ｜ 自动退场线 <strong>&lt; 5.0% APR</strong> ｜ 最长回本周期 <strong>2.5 天</strong> ｜ 单笔 <strong>$2,000</strong>（TWAP 切片 $1,000）。<br/>• <strong>调参建议</strong>：合约有效杠杆务必保持在 <strong>1x ~ 2x</strong>，切勿贪高杠杆导致牛市频繁触发保护减仓。'
    },
    auto_graph_triangular: {
        badge: '单所纯 U 闭环 · 极度拼同机房速度',
        prereq: '• <strong>交易所与币对</strong>：必须选交叉计价盘（如 <code>ETH/BTC</code>、<code>SOL/BTC</code>）深度最好的交易所——<strong>首选币安（Binance）</strong>。<br/>• <strong>费率生命线</strong>：转一圈连交 <strong>3 次手续费</strong>！<strong>必须开启 BNB 手续费 75 折抵扣（账户常备 $20~$50 BNB 别断粮）</strong>或具备 VIP 低费率，否则三腿手续费高达 30 bps 极难成交。',
        latency: '• <strong>推荐延迟</strong>：<strong>极度严苛，强烈要求 ≤ 2~5 ms</strong>（必须部署在币安同区机房 <strong>东京 ap-northeast-1</strong>）。<br/>• <strong>高延迟后果</strong>：第 2 腿交叉盘挂单薄，若延迟 <strong>&gt; 15~20 ms</strong>，往往第 1 腿刚买完 BTC，第 2 腿折扣价已被抢光，系统被迫市价卖回 USDT 退出，频繁产生几美分滑点磨损。',
        minCapital: '• <strong>单笔硬下限</strong>：<strong>≥ $80 ~ $100</strong>（确保连乘 3 次步长取整后每条腿均高于交易所 $10 最小下单额）。<br/>• <strong>建议启动总资金</strong>：<strong>≥ $800 纯 USDT</strong>；注意<strong>单笔有上限（建议 ≤ $2,000）</strong>，交叉盘较薄，单笔太大自身滑点会吃光利润。',
        defaultCfg: '• <strong>系统默认参数</strong>：自动发现 <code>USDT-BTC-ETH / SOL</code> 等闭环 ｜ 深度 <strong>5 档 (L2Top5)</strong> ｜ 扣完 3 腿费后最低净利 <strong>3.5 bps</strong> ｜ 单笔 <strong>$1,200</strong>。<br/>• <strong>调参建议</strong>：若服务器延迟 &gt; 10 ms，请把最低净利调高至 <strong>6 ~ 8 bps</strong> 宁缺毋滥，并定期用「碎币归集」清理尾数。'
    },
    vip_volume_rebalance_assist: {
        badge: '运维辅助工具 · 默认按需开启',
        prereq: '• <strong>开启前提</strong>：当你跑跨所搬砖导致<strong>一边币卖空、另一边 U 花光（库存偏斜 &gt; 65%）</strong>，或距离交易所下一档 VIP 30 天交易量只差临门一脚时临时开启。<br/>• <strong>账户要求</strong>：两家交易所均已有现货底仓与 USDT，且建议开启平台币手续费抵扣。',
        latency: '• <strong>推荐延迟</strong>：<strong>≤ 15 ~ 25 ms</strong>（中等要求，东京/香港/新加坡节点均可）。<br/>• <strong>高延迟后果</strong>：若延迟 <strong>&gt; 50 ms</strong>，原本算好“刚好覆盖双边手续费打平”的搬仓单，第 2 腿可能滑点 1~2 bps 变成微亏几美分（虽通常仍比链上提币费便宜）。',
        minCapital: '• <strong>单笔硬下限</strong>：<strong>≥ $100</strong>。<br/>• <strong>建议适用总资金</strong>：跨所总资产 <strong>≥ $3,000</strong> 时价值明显（小资金偶发直接走 Arbitrum / Solana 链上提币仅几美分，无需开此策略）。',
        defaultCfg: '• <strong>系统默认参数</strong>：默认状态<strong>「已暂停」</strong> ｜ 最低净利要求 <strong>0.2 ~ 0.5 bps（严格保本红线，绝不亏手续费硬刷）</strong> ｜ 单笔切片 <strong>$500 ~ $1,500</strong> ｜ 深度 <strong>5 档</strong>。<br/>• <strong>调参建议</strong>：两边仓位恢复 45%~55% 平衡后建议手动暂停，将 API 下单限频配额留给主力赚钱策略。'
    },
    dislocation_wick_sniper: {
        badge: '黑天鹅捕手 · 单笔高暴利低频狙击',
        prereq: '• <strong>三所联动硬前提（缺一不可）</strong>：<br/>1) <strong>双大所铁锚在线</strong>：必须同时接入<strong>币安 + 欧易</strong>实时行情作公允价标尺（两所分歧 ≤ 25 bps 才放行）；<br/>2) <strong>目标所抄底弹药</strong>：在易插针的薄盘交易所备好 <strong>USDT</strong>，且该币种<strong>充提状态必须正常开放</strong>；<br/>3) <strong>主所对冲保证金</strong>：在<strong>币安永续合约账户</strong>备足 USDT 保证金，用于同毫秒开 1x 空单锁死下跌风险。',
        latency: '• <strong>推荐延迟</strong>：到目标狙击所 <strong>≤ 5~15 ms</strong>（如狙击 Bybit 绑<strong>新加坡节点</strong>），到币安合约网关 <strong>≤ 25 ms</strong>。<br/>• <strong>高延迟后果</strong>：爆仓大针在针尖停留仅 <strong>100 ~ 800 ms</strong>。延迟 <strong>&gt; 50 ms</strong> 会导致 IOC 抄底单到达时针尖已被吃光（安静撤单不亏钱，但抢不到肉）；对冲腿也必须低延迟秒锁空单。',
        minCapital: '• <strong>单笔硬下限</strong>：<strong>≥ $50</strong>。<br/>• <strong>建议启动总资金</strong>：<strong>≥ $2,000</strong>（如目标所放 $1,000 U 接针 + 币安合约放 $1,000 U 保证金）；单笔建议控制在 <strong>$500 ~ $1,500</strong>，针尖挂单薄，单笔适中才能一口吃满不滑点。',
        defaultCfg: '• <strong>系统默认参数</strong>：币对 <code>SOL / ETH / ARB</code> ｜ 深度 <strong>必须 20 档 (L2Top20)</strong> ｜ 脱锚触发带 <strong>160 ~ 1200 bps（偏离 1.6% ~ 12% 才出手，&gt;12% 防暴雷自动熔断）</strong> ｜ 单笔 <strong>$800</strong> ｜ 强制开启<strong>币安 1x 永续对冲锁仓</strong>。<br/>• <strong>调参建议</strong>：严禁把触发线调低到 80 bps 以下，也<strong>绝不要关闭大所合约对冲开关</strong>裸接飞刀！'
    },
    perp_spatial_taker: {
        badge: '高频免囤币 · 手续费立省 60%',
        prereq: '• <strong>账户准备</strong>：2~5 家交易所开通永续合约交易，仅需备好 <strong>纯 USDT 保证金</strong>，无需购买任何山寨币现货库存。',
        latency: '• <strong>推荐延迟</strong>：到各交易所合约网关 <strong>≤ 15~25 ms</strong>（新加坡或东京节点最佳）。',
        minCapital: '• <strong>建议启动总资金</strong>：<strong>≥ $1,000 纯 USDT</strong>（每所 $300~$500 U 即可多币种并发扫描）。',
        defaultCfg: '• <strong>推荐参数</strong>：24+ 活跃多所币对 ｜ 深度 <strong>5 档 (L2Top5)</strong> ｜ 最低净利 <strong>1.8 ~ 2.5 bps</strong> ｜ 单笔 <strong>$800</strong>。'
    },
    perp_basis_mean_reversion: {
        badge: '量化统计套利 · Z-Score 脉冲捕捉',
        prereq: '• <strong>账户准备</strong>：2~5 家交易所合约账户备好 <strong>纯 USDT</strong>，自动采样 48 点滚动基线。',
        latency: '• <strong>推荐延迟</strong>：<strong>≤ 25~40 ms</strong>（统计回归窗口通常持续数秒至数分钟）。',
        minCapital: '• <strong>建议启动总资金</strong>：<strong>≥ $1,000 纯 USDT</strong>。',
        defaultCfg: '• <strong>推荐参数</strong>：触发阈值 <strong>Z-Score ≥ 2.2</strong> ｜ 最低回归净利 <strong>2.0 bps</strong> ｜ 深度 <strong>5 档</strong>。'
    },
    cross_perp_funding_arb: {
        badge: '全天候吃息王牌 · 熊市震荡市通吃',
        prereq: '• <strong>账户准备</strong>：2~5 家交易所合约账户备好 <strong>纯 USDT</strong>（一线所与二线所混搭费率劈叉最多）。',
        latency: '• <strong>推荐延迟</strong>：<strong>≤ 100 ms 即可</strong>，8 小时结算周期对毫秒延迟不敏感。',
        minCapital: '• <strong>建议启动总资金</strong>：<strong>≥ $1,000 纯 USDT</strong>，资金容量极高。',
        defaultCfg: '• <strong>推荐参数</strong>：费率差门槛 <strong>≥ 1.5~2.0 bps/8h（年化 ≥ 16%~22% APR）</strong> ｜ 回本周期 <strong>≤ 2.0 天</strong>。'
    },
    stablecoin_bridge_fx: {
        badge: '低摩擦单所闭环 · 稳定币免佣红利',
        prereq: '• <strong>账户准备</strong>：币安 / OKX / Bybit 单所现货账户备好 <strong>纯 USDT</strong>，确保同时订阅 <code>USDC/USDT</code>、<code>FDUSD/USDT</code> 与对应计价盘。',
        latency: '• <strong>推荐延迟</strong>：<strong>≤ 5~15 ms</strong>（同机房捕捉稳定币计价盘滞后）。',
        minCapital: '• <strong>建议启动总资金</strong>：<strong>≥ $800 纯 USDT</strong>。',
        defaultCfg: '• <strong>推荐参数</strong>：深度 <strong>5 档 (L2Top5)</strong> ｜ 最低净利 <strong>1.0 ~ 1.5 bps</strong> ｜ 单笔 <strong>$1,000</strong>。'
    },
    quant_xs_momentum: {
        badge: '市场中性量化 · 无视 VIP0 手续费',
        prereq: '• <strong>账户准备</strong>：主流交易所永续合约账户放 <strong>纯 USDT</strong>，自动跨 24+ 币种截面打分并同步采集 Parquet 训练样本。',
        latency: '• <strong>推荐延迟</strong>：<strong>≤ 50~100 ms 即可</strong>（15 分钟截面轮动周期）。',
        minCapital: '• <strong>建议启动总资金</strong>：<strong>≥ $1,000 纯 USDT</strong>（多空双腿各 $500）。',
        defaultCfg: '• <strong>推荐参数</strong>：深度 <strong>20 档 (L2Top20)</strong> ｜ 最低净利 <strong>8.0 bps</strong>（已扣开平双程手续费）。'
    },
    quant_obi_reversal: {
        badge: '微观盘口量化 · 5分钟超调回归',
        prereq: '• <strong>账户准备</strong>：永续合约账户放 <strong>纯 USDT</strong>，依赖实时 20 档 L2 订单簿厚度与微价格计算。',
        latency: '• <strong>推荐延迟</strong>：<strong>≤ 15~35 ms</strong>。',
        minCapital: '• <strong>建议启动总资金</strong>：<strong>≥ $800 纯 USDT</strong>。',
        defaultCfg: '• <strong>推荐参数</strong>：Z-Score <strong>≥ 2.15</strong> + OBI10 <strong>≥ 0.24</strong> ｜ 最低扣费净利 <strong>6.0 bps</strong>。'
    },
    quant_vol_breakout: {
        badge: '趋势突破 CTA · 高盈亏比大波段',
        prereq: '• <strong>账户准备</strong>：永续合约账户放 <strong>纯 USDT</strong>，无需任何 VIP 费率优惠即可覆盖成本。',
        latency: '• <strong>推荐延迟</strong>：<strong>≤ 30~60 ms</strong>。',
        minCapital: '• <strong>建议启动总资金</strong>：<strong>≥ $800 纯 USDT</strong>。',
        defaultCfg: '• <strong>推荐参数</strong>：15m 通道突破 + 2x 波动率扩张 ｜ 最低扣费净利 <strong>8.0 bps</strong>。'
    },
    quant_ml_gbdt: {
        badge: '纯 Rust 自进化 ML · 样本外正收益门禁',
        prereq: '• <strong>零人工干预</strong>：后台自动采样、训练、样本外盲测并热加载，无需手工下载训练。',
        latency: '• <strong>推荐延迟</strong>：<strong>≤ 30~60 ms</strong>（微秒级扁平树内存推理）。',
        minCapital: '• <strong>建议启动总资金</strong>：<strong>≥ $800 纯 USDT</strong>。',
        defaultCfg: '• <strong>默认门禁</strong>：最低 1,200 条对齐样本首训 ｜ 15m 隔离带 ｜ 样本外扣费净利 <strong>≥ +0.50 bps</strong> 自动热替换。'
    },
    quant_hl_cascade: {
        badge: '链上透明 OI · 强平瀑布捕手',
        prereq: '• <strong>账户与签名</strong>：Hyperliquid 账户配置 <code>0x</code> 主钱包地址与 <strong>EIP-712 Agent 交易子私钥</strong>（零提币风险，Maker 仅 1.5 bps / Taker 4.5 bps）。',
        latency: '• <strong>推荐延迟</strong>：<strong>≤ 15~35 ms</strong>（推荐东京 ap-northeast-1 节点直连 Hyperliquid API 边缘）。',
        minCapital: '• <strong>建议启动总资金</strong>：<strong>≥ $800 USDC</strong>（可与 CEX USDT 永续联动套利，系统自动按实时 USDC/USDT 汇率折算）。',
        defaultCfg: '• <strong>推荐参数</strong>：1m 链上 OI 骤降 <strong>≥ 0.60%</strong> + L2 吸收确认 ｜ 最低扣费净利 <strong>6.0 bps</strong> ｜ 深度 <strong>20 档</strong>。'
    }
};

const STRATEGY_DEPLOY_SPECS_EN = {
    spatial_taker_taker: {
        badge: 'Ultra-Low-Latency · Dual IOC Taker',
        prereq: '• <strong>Accounts & Inventory</strong>: Spot trading API keys on ≥2 exchanges (<strong>NEVER enable withdrawal permission</strong>), pre-funded with <strong>50% USDT + 50% Base Coin on BOTH venues</strong> (use [Spot Inventory Hedge] 1x short to neutralize coin price drops).<br/>• <strong>Fee Prerequisite</strong>: Pays 2 Taker fees. Retail 10+10=20 bps fees erase most edges — <strong>enable BNB/OKB fee discount (≤7.5 bps/leg) or VIP1+ / zero-fee pairs</strong>.',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 5 ms</strong> to primary exchange, <strong>≤ 20 ms</strong> to secondary (colocate on <strong>Tokyo ap-northeast-1</strong> near Binance).<br/>• <strong>High-Latency Impact</strong>: At <strong>&gt; 30~50 ms</strong>, quotes get picked off in-flight, causing Leg-2 IOC misses and frequent <strong>single-leg auto-rollbacks</strong> (eroding fees). <strong>Do NOT run live over home broadband (&gt;80 ms)</strong>.',
        minCapital: '• <strong>Per-Order Hard Floor</strong>: Exchange minNotional is ~$10; keep <strong>≥ $50/order</strong> so lot-step rounding and emergency unwinds never hit min-notional rejections.<br/>• <strong>Recommended Total Capital</strong>: <strong>≥ $2,000</strong> ($500 USDT + $500 Coin per venue); optimal scale <strong>$10,000 ~ $100,000</strong>.',
        defaultCfg: '• <strong>System Defaults</strong>: Pairs <code>BTC / ETH / SOL</code> ｜ Depth <strong>1-Level BBO</strong> ｜ Min Net Edge <strong>4.2 bps</strong> (post-fee) ｜ Order Size <strong>$1,500</strong> ｜ Slippage Buffer <strong>1.0 bps</strong>.<br/>• <strong>Tuning Tip</strong>: Start in <code>CanaryLive ($250 cap)</code>; for thinner altcoins switch depth to <strong>L2 Top-20</strong> and raise min net edge to <strong>6 ~ 8 bps</strong>.'
    },
    spatial_maker_taker: {
        badge: 'Best Fee Efficiency · Cuts Taker Fees by 50%+',
        prereq: '• <strong>Venue Pairing</strong>: Place the passive <strong>Maker leg</strong> on your lowest-fee / rebate exchange (Bybit / OKX UTA, 0~2 bps Maker) and the <strong>Taker hedge leg</strong> on the deepest price-discovery exchange (Binance).<br/>• <strong>Inventory</strong>: Spot mode requires <strong>USDT + Coin</strong> on both venues; Perp Cross-Basis mode only needs <strong>USDT margin</strong>.',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 3~8 ms</strong> to the Maker venue (bind <strong>Singapore node</strong> for Bybit, <strong>Hong Kong node</strong> for OKX) and ≤ 25 ms to the Taker hedge venue.<br/>• <strong>High-Latency Impact</strong>: Slow cancels (<strong>&gt; 30 ms</strong>) suffer <strong>adverse selection</strong> — toxic sweeps fill your stale quote during sudden BTC jumps before cancel arrives.',
        minCapital: '• <strong>Per-Order Hard Floor</strong>: <strong>≥ $50</strong> (ensures partial Maker fills still exceed the hedge venue $10 minimum notional).<br/>• <strong>Recommended Total Capital</strong>: <strong>≥ $1,500</strong> ($750 per venue); sweet spot <strong>$5,000 ~ $50,000</strong>.',
        defaultCfg: '• <strong>System Defaults</strong>: Stage <strong>ShadowPaper (zero real orders)</strong> ｜ Pairs <code>ARB / SOL</code> ｜ Depth <strong>L2 Top-20</strong> ｜ Min Net Edge <strong>2.5 bps</strong> ｜ Order Size <strong>$800</strong> ｜ Quote Refresh <strong>2,200 ms</strong>.<br/>• <strong>Tuning Tip</strong>: Verify <strong>50ms Alpha Survival ≥ 85%</strong> in Shadow mode before promoting to CanaryLive -> ProductionLive.'
    },
    derivatives_funding_lifecycle: {
        badge: 'Beginner-Friendly · Highest Capital Capacity',
        prereq: '• <strong>Account Mode (Crucial)</strong>: Use OKX or Bybit <strong>Unified Trading Account (UTA / Portfolio Margin)</strong> so purchased Spot collateral backs your 1x Perp Short with 85%~98% margin weight, doubling rally resilience.<br/>• <strong>Inventory</strong>: <strong>Pure USDT on a SINGLE exchange</strong> — zero pre-bought coins and zero cross-exchange transfers.',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 100~150 ms is plenty</strong> (least latency-sensitive strategy; runs reliably on standard cloud VMs, defaulting to <strong>Hong Kong node</strong>).<br/>• <strong>High-Latency Impact</strong>: Holding periods span 8h to weeks, so 50ms entry lag is negligible; just maintain stable connectivity for the <strong>&lt;15% liquidation auto-deleverage shield</strong>.',
        minCapital: '• <strong>Per-Order Hard Floor</strong>: <strong>≥ $100</strong> ($50 Spot + $50 1x Perp Short to satisfy minimum contract multipliers).<br/>• <strong>Recommended Total Capital</strong>: <strong>≥ $1,000 pure USDT</strong>; scales cleanly to <strong>$10,000 ~ $500,000+</strong> via automated TWAP entry slicing.',
        defaultCfg: '• <strong>System Defaults</strong>: Pairs <code>ETH / SOL</code> ｜ Depth <strong>L2 Top-5</strong> ｜ Entry Floor <strong>≥ 2.5 bps/8h (≥ 25% APR)</strong> ｜ Auto-Exit <strong>&lt; 5.0% APR</strong> ｜ Max Breakeven <strong>2.5 days</strong> ｜ Tranche <strong>$2,000</strong> ($1,000 TWAP slice).<br/>• <strong>Tuning Tip</strong>: Keep effective Perp leverage at <strong>1x ~ 2x</strong> to survive sharp bull-market squeezes without premature deleveraging.'
    },
    auto_graph_triangular: {
        badge: 'Single-Venue Pure USDT · Extreme Colocation Speed',
        prereq: '• <strong>Exchange Choice</strong>: Requires deep cross-quote orderbooks (<code>ETH/BTC</code>, <code>SOL/BTC</code>, <code>SOL/ETH</code>) — <strong>Binance is strongly recommended</strong>.<br/>• <strong>Fee Lifeline</strong>: Pays <strong>3 Taker fees per cycle</strong>! <strong>Must enable 25% BNB fee discount (keep $20~$50 BNB buffer)</strong> or hold VIP tiers; otherwise 30 bps triple-leg fees block 90% of cycles.',
        latency: '• <strong>Target RTT</strong>: <strong>Strictly ≤ 2~5 ms</strong> (must run on <strong>Tokyo AWS ap-northeast-1</strong> adjacent to Binance matching engines).<br/>• <strong>High-Latency Impact</strong>: Cross-pair books (Leg 2) are thin; at <strong>&gt; 15~20 ms</strong>, Leg 2 often vanishes after Leg 1 fills, forcing an immediate scratch exit back to USDT with minor slippage.',
        minCapital: '• <strong>Per-Order Hard Floor</strong>: <strong>≥ $80 ~ $100</strong> (guarantees all 3 quantized legs clear the ~$10 exchange minNotional).<br/>• <strong>Recommended Total Capital</strong>: <strong>≥ $800 pure USDT</strong>; <strong>cap single orders at ≤ $2,000</strong> because cross-pair books slip quickly on oversized clips.',
        defaultCfg: '• <strong>System Defaults</strong>: Auto-discovers <code>USDT-BTC-ETH / SOL</code> cycles ｜ Depth <strong>L2 Top-5</strong> ｜ Min Net Profit <strong>3.5 bps</strong> (after all 3 fees) ｜ Order Size <strong>$1,200</strong>.<br/>• <strong>Tuning Tip</strong>: If RTT &gt; 10 ms, raise min net profit to <strong>6 ~ 8 bps</strong> and periodically click [Sweep Dust to USDT].'
    },
    vip_volume_rebalance_assist: {
        badge: 'Operational Utility · Enable On-Demand Only',
        prereq: '• <strong>When to Enable</strong>: Turn on temporarily when spatial trading leaves <strong>one venue out of Coin and the other out of USDT (skew &gt; 65%)</strong>, or when pushing 30-day volume toward the next VIP fee tier.<br/>• <strong>Accounts</strong>: Spot accounts on ≥2 venues with platform-token fee discounts enabled.',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 15 ~ 25 ms</strong> (moderate; Tokyo, HK, or SG worker nodes all perform well).<br/>• <strong>High-Latency Impact</strong>: At <strong>&gt; 50 ms</strong>, a break-even (+0.2 bps) rebalance clip may slip 1~2 bps on Leg 2 (costing a few cents, though still cheaper than L1 withdrawal gas).',
        minCapital: '• <strong>Per-Order Hard Floor</strong>: <strong>≥ $100</strong>.<br/>• <strong>Recommended Portfolio Size</strong>: <strong>≥ $3,000</strong> total cross-venue inventory (smaller accounts can simply withdraw via Arbitrum/Solana for pennies).',
        defaultCfg: '• <strong>System Defaults</strong>: Default state <strong>Paused</strong> ｜ Min Net Edge <strong>0.2 ~ 0.5 bps (strict zero-loss floor)</strong> ｜ Clip Size <strong>$500 ~ $1,500</strong> ｜ Depth <strong>L2 Top-5</strong>.<br/>• <strong>Tuning Tip</strong>: Pause again once inventory returns to 45%~55% balance so API rate-limit quotas stay reserved for high-edge strategies.'
    },
    dislocation_wick_sniper: {
        badge: 'Flash-Wick Predator · High-Edge Event Sniper',
        prereq: '• <strong>3-Venue Triangle Prerequisite (All Mandatory)</strong>:<br/>1) <strong>Dual Primary Anchors Live</strong>: <strong>Binance + OKX</strong> feeds must both be online and agreeing within <strong>≤ 25 bps</strong>;<br/>2) <strong>Target Venue Ammo</strong>: Pre-fund <strong>USDT</strong> on thinner target exchanges, with <strong>deposits/withdrawals verified OPEN</strong>;<br/>3) <strong>Primary Perp Margin</strong>: Hold <strong>USDT Perp collateral on Binance</strong> to open the 1x short hedge on millisecond zero.',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 5~15 ms</strong> to target thin exchange (e.g. <strong>Singapore node</strong> for Bybit) and <strong>≤ 25 ms</strong> to Binance Futures.<br/>• <strong>High-Latency Impact</strong>: Liquidation wicks last <strong>100 ~ 800 ms</strong>. Above <strong>50 ms</strong>, your IOC buy simply arrives late and cancels harmlessly (missed profit), while fast hedge latency is vital to lock Beta immediately.',
        minCapital: '• <strong>Per-Order Hard Floor</strong>: <strong>≥ $50</strong>.<br/>• <strong>Recommended Total Capital</strong>: <strong>≥ $2,000</strong> ($1,000 USDT on target venue + $1,000 USDT Perp margin on Binance); keep single snipes at <strong>$500 ~ $1,500</strong> to sweep thin wick tips cleanly.',
        defaultCfg: '• <strong>System Defaults</strong>: Pairs <code>SOL / ETH / ARB</code> ｜ Depth <strong>Mandatory L2 Top-20</strong> ｜ Trigger Band <strong>160 ~ 1,200 bps (1.6% ~ 12.0%; &gt;12% auto-vetoed as exploit/insolvency)</strong> ｜ Order Size <strong>$800</strong> ｜ <strong>1x Anchor Perp Hedge = ON</strong>.<br/>• <strong>Tuning Tip</strong>: Never lower trigger below 80 bps and <strong>never disable 1x Anchor Perp Hedging</strong>!'
    },
    perp_spatial_taker: {
        badge: 'Zero Coin Inventory · 60% Lower Fees',
        prereq: '• Pure <strong>USDT Perp margin</strong> across ≥2 exchanges; zero Spot inventory needed.',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 15~25 ms</strong> to Perp gateways.',
        minCapital: '• <strong>Recommended Capital</strong>: <strong>≥ $1,000 USDT</strong> across venues.',
        defaultCfg: '• <strong>Defaults</strong>: 24+ active multi-venue pairs ｜ Depth <strong>L2 Top-5</strong> ｜ Min Net Edge <strong>1.8 ~ 2.5 bps</strong>.'
    },
    perp_basis_mean_reversion: {
        badge: 'Statistical Arb · Z-Score >= 2.2',
        prereq: '• Pure <strong>USDT Perp margin</strong> across ≥2 exchanges.',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 25~40 ms</strong>.',
        minCapital: '• <strong>Recommended Capital</strong>: <strong>≥ $1,000 USDT</strong>.',
        defaultCfg: '• <strong>Defaults</strong>: Rolling 48-sample baseline ｜ Z-Score <strong>≥ 2.2</strong> ｜ Min Net Edge <strong>2.0 bps</strong>.'
    },
    cross_perp_funding_arb: {
        badge: 'All-Weather Yield · Dual-Leg Carry',
        prereq: '• Pure <strong>USDT Perp margin</strong> across Tier-1 + Tier-2 venues.',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 100 ms</strong> (8h funding horizon).',
        minCapital: '• <strong>Recommended Capital</strong>: <strong>≥ $1,000 USDT</strong>.',
        defaultCfg: '• <strong>Defaults</strong>: Net Diff <strong>≥ 1.5~2.0 bps/8h (≥ 16%~22% APR)</strong> ｜ Breakeven <strong>≤ 2.0 days</strong>.'
    },
    stablecoin_bridge_fx: {
        badge: 'Low-Friction Single-Venue · 0~1 bps FX Leg',
        prereq: '• Pure <strong>USDT Spot</strong> on Binance / OKX / Bybit with USDC & FDUSD pairs subscribed.',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 5~15 ms</strong>.',
        minCapital: '• <strong>Recommended Capital</strong>: <strong>≥ $800 USDT</strong>.',
        defaultCfg: '• <strong>Defaults</strong>: Depth <strong>L2 Top-5</strong> ｜ Min Net Profit <strong>1.0 ~ 1.5 bps</strong>.'
    },
    quant_xs_momentum: {
        badge: 'Market-Neutral Quant · VIP0 Friendly',
        prereq: '• Pure <strong>USDT Perp margin</strong>; auto-scores 24+ Perp pairs and logs Snappy Parquet ML samples.',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 50~100 ms</strong> (15m holding horizon).',
        minCapital: '• <strong>Recommended Capital</strong>: <strong>≥ $1,000 USDT</strong> ($500 Long + $500 Short).',
        defaultCfg: '• <strong>Defaults</strong>: Depth <strong>L2 Top-20</strong> ｜ Min Net Edge <strong>8.0 bps</strong> (post round-trip fees).'
    },
    quant_obi_reversal: {
        badge: 'Microstructure Quant · OBI + Z-Score',
        prereq: '• Pure <strong>USDT Perp margin</strong> with live L2 Top-20 depth streams.',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 15~35 ms</strong>.',
        minCapital: '• <strong>Recommended Capital</strong>: <strong>≥ $800 USDT</strong>.',
        defaultCfg: '• <strong>Defaults</strong>: Z-Score <strong>≥ 2.15</strong> + OBI10 <strong>≥ 0.24</strong> ｜ Min Net Edge <strong>6.0 bps</strong>.'
    },
    quant_vol_breakout: {
        badge: 'Directional CTA · High Reward/Risk',
        prereq: '• Pure <strong>USDT Perp margin</strong>; large target moves easily clear VIP0 fees.',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 30~60 ms</strong>.',
        minCapital: '• <strong>Recommended Capital</strong>: <strong>≥ $800 USDT</strong>.',
        defaultCfg: '• <strong>Defaults</strong>: 15m Channel Breakout + 2x Vol Thrust ｜ Min Net Edge <strong>8.0 bps</strong>.'
    },
    quant_ml_gbdt: {
        badge: 'Self-Evolving GBDT · Purged OOS Gate',
        prereq: '• Zero manual training: streams local Snappy Parquet chunks in pure Rust (&lt;15 MB RAM).',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 30~60 ms</strong>.',
        minCapital: '• <strong>Recommended Capital</strong>: <strong>≥ $800 USDT</strong>.',
        defaultCfg: '• <strong>Defaults</strong>: Auto-trains at ≥1,200 rows &amp; every 6h ｜ 15m Embargo ｜ OOS Net Edge <strong>≥ +0.50 bps</strong>.'
    },
    quant_hl_cascade: {
        badge: 'Transparent L1 OI · Cascade Reversal',
        prereq: '• Hyperliquid <code>0x</code> wallet + <strong>EIP-712 Agent Sub-Key</strong> (1.5 bps Maker / 4.5 bps Taker; live USDC/USDT FX normalized).',
        latency: '• <strong>Target RTT</strong>: <strong>≤ 15~35 ms</strong> (Tokyo ap-northeast-1 recommended).',
        minCapital: '• <strong>Recommended Capital</strong>: <strong>≥ $800 USDC</strong>.',
        defaultCfg: '• <strong>Defaults</strong>: 1m OI Flush <strong>≥ 0.60%</strong> + OBI5 Absorption ｜ Min Net Edge <strong>6.0 bps</strong> ｜ Depth <strong>L2 Top-20</strong>.'
    }
};

function buildStrategyGuideHtml(archKey) {
    const dict = isEn() ? STRATEGY_GUIDES_EN : STRATEGY_GUIDES;
    const specDict = isEn() ? STRATEGY_DEPLOY_SPECS_EN : STRATEGY_DEPLOY_SPECS;
    const g = dict[archKey] || dict.spatial_taker_taker;
    const s = specDict[archKey] || specDict.spatial_taker_taker;
    return `
        <div class="guide-hero">
            <div class="guide-hero-top">
                <div class="guide-hero-title">${g.title}</div>
                <span class="guide-spec-badge">${s.badge}</span>
            </div>
            <div class="guide-hero-summary"><strong>${t('说明：', 'Summary: ')}</strong>${g.oneLiner}</div>
        </div>
        <div class="guide-specs-panel">
            <div class="guide-specs-header">${t('🧭 实盘落地标准与建议（开跑前必看）', '🧭 Production Deployment Standards & Recommendations')}</div>
            <div class="guide-grid">
                <div class="guide-card guide-spec-item">
                    <div class="guide-card-title">${t('🔑 先决条件（账户 · 费率 · 底仓）', '🔑 Prerequisites (Accounts · Fees · Inventory)')}</div>
                    <div class="guide-card-body">${s.prereq}</div>
                </div>
                <div class="guide-card guide-spec-item">
                    <div class="guide-card-title">${t('⚡ 网络延迟要求与超时影响', '⚡ Latency Requirement & High-RTT Impact')}</div>
                    <div class="guide-card-body">${s.latency}</div>
                </div>
                <div class="guide-card guide-spec-item">
                    <div class="guide-card-title">${t('💵 建议最低资金与单笔门槛', '💵 Minimum Capital & Order Size Floor')}</div>
                    <div class="guide-card-body">${s.minCapital}</div>
                </div>
                <div class="guide-card guide-spec-item">
                    <div class="guide-card-title">${t('⚙️ 系统默认配置与调参建议', '⚙️ System Defaults & Tuning Advice')}</div>
                    <div class="guide-card-body">${s.defaultCfg}</div>
                </div>
            </div>
        </div>
        <div class="guide-card">
            <div class="guide-card-title">${t('💡 举个真实例子：钱到底是怎么赚到手的？', '💡 Real-World Example: How Does It Make Money?')}</div>
            <div class="guide-card-body">${g.example}</div>
        </div>
        <div class="guide-grid">
            <div class="guide-card">
                <div class="guide-card-title">${t('💰 资金摆放细节 & 常用参数速查', '💰 Capital Layout & Quick Parameter Tips')}</div>
                <div class="guide-card-body">${g.prepAndParams}</div>
            </div>
            <div class="guide-card">
                <div class="guide-card-title">${t('⚠️ 会亏钱吗？内置了哪些保命护盾？', '⚠️ Key Risks & Built-in Safety Shields')}</div>
                <div class="guide-card-body">${g.pitfalls}</div>
            </div>
        </div>
    `;
}

/**
 * 策略原理弹窗两级分组 Tab 配置（每组严格控制在 2~4 个胶囊，兼顾一键点选速度与不折行整洁度）。
 */
const GUIDE_CATEGORY_GROUPS = {
    spread: {
        zh: '跨所价差 (4)',
        en: 'Cross-Venue Spread (4)',
        items: [
            { key: 'spatial_taker_taker', zh: '跨所现货双吃', en: 'Spot Taker-Taker' },
            { key: 'spatial_maker_taker', zh: '主从挂单对冲', en: 'Maker-Taker' },
            { key: 'perp_spatial_taker', zh: '双永续价差', en: 'Dual-Perp Spatial' },
            { key: 'perp_basis_mean_reversion', zh: '永续基差回归', en: 'Perp Z-Score MR' }
        ]
    },
    funding: {
        zh: '资金费率 (2)',
        en: 'Funding Carry (2)',
        items: [
            { key: 'derivatives_funding_lifecycle', zh: '同所期现吃息', en: 'Spot-Perp Carry' },
            { key: 'cross_perp_funding_arb', zh: '双永续费率差', en: 'Cross-Perp Funding' }
        ]
    },
    cycle: {
        zh: '单所与插针 (4)',
        en: 'Cycle & Sniper (4)',
        items: [
            { key: 'auto_graph_triangular', zh: '单所三角套利', en: 'Triangular' },
            { key: 'stablecoin_bridge_fx', zh: '稳定币桥梁', en: 'Stablecoin FX' },
            { key: 'dislocation_wick_sniper', zh: '插针脱钩狙击', en: 'Wick Sniper' },
            { key: 'vip_volume_rebalance_assist', zh: '平衡仓位与VIP', en: 'VIP Rebalance' }
        ]
    },
    quant: {
        zh: '量化与 AI (5)',
        en: 'Quant & AI (5)',
        items: [
            { key: 'quant_xs_momentum', zh: '量化截面多空', en: 'XS Momentum' },
            { key: 'quant_obi_reversal', zh: '量化盘口反转', en: 'OBI Reversal' },
            { key: 'quant_vol_breakout', zh: '量化突破 CTA', en: 'Vol Breakout' },
            { key: 'quant_ml_gbdt', zh: '机器学习 GBDT', en: 'Auto-ML GBDT' },
            { key: 'quant_hl_cascade', zh: '链上强平瀑布', en: 'On-Chain Cascade' }
        ]
    }
};

/**
 * 反查指定策略模型归属的弹窗大类键名。
 * @param {string} archKey 策略模型键名
 * @returns {string}
 */
function resolveGuideCategoryKey(archKey) {
    for (const [catKey, cfg] of Object.entries(GUIDE_CATEGORY_GROUPS)) {
        if (cfg.items.some(item => item.key === archKey)) {
            return catKey;
        }
    }
    return 'spread';
}

/**
 * 一键切换策略原理弹窗的大类分段 Tab，并默认展示该大类下的首个策略说明。
 * @param {string} catKey 大类键名
 */
function selectGuideCategoryTab(catKey) {
    const cfg = GUIDE_CATEGORY_GROUPS[catKey] || GUIDE_CATEGORY_GROUPS.spread;
    if (cfg.items.length > 0) {
        renderModalStrategyGuide(cfg.items[0].key);
    }
}

/**
 * 渲染策略原理弹窗内容及双层一键分段 Tab（4 大类 Tab + 类内 2~4 个策略 Tab）。
 * @param {string} archKey 策略模型键名
 */
function renderModalStrategyGuide(archKey) {
    activeGuideArch = archKey;
    const activeCat = resolveGuideCategoryKey(archKey);
    const catBar = document.getElementById('modal-guide-cat-tabs');
    if (catBar) {
        catBar.innerHTML = Object.entries(GUIDE_CATEGORY_GROUPS).map(([catKey, cfg]) => {
            const active = catKey === activeCat;
            const label = escapeHtml(isEn() ? cfg.en : cfg.zh);
            return `<button type="button" role="tab" class="inline-seg-btn${active ? ' active' : ''}" aria-selected="${active}" onclick="selectGuideCategoryTab('${catKey}')">${label}</button>`;
        }).join('');
    }
    const subBar = document.getElementById('modal-seg-strategy-guide');
    const activeCfg = GUIDE_CATEGORY_GROUPS[activeCat] || GUIDE_CATEGORY_GROUPS.spread;
    if (subBar) {
        subBar.innerHTML = activeCfg.items.map(item => {
            const active = item.key === archKey;
            const label = escapeHtml(isEn() ? item.en : item.zh);
            return `<button type="button" role="tab" class="inline-seg-btn${active ? ' active' : ''}" aria-selected="${active}" onclick="renderModalStrategyGuide('${item.key}')">${label}</button>`;
        }).join('');
    }
    const el = document.getElementById('modal-strategy-guide-content');
    if (el) el.innerHTML = buildStrategyGuideHtml(archKey);
}

/**
 * 更新策略原理弹窗标题栏文案。
 */
function updateGuideModalHeaderTitle() {
    const titleEl = document.getElementById('modal-guide-title');
    if (!titleEl) return;
    if (activeGuideCustomTitle) {
        titleEl.textContent = t(`策略详解：${activeGuideCustomTitle}`, `Strategy Guide: ${activeGuideCustomTitle}`);
    } else {
        titleEl.textContent = t('策略原理与实盘部署门槛详解', 'Strategy Principles & Production Deployment Guide');
    }
}

function openStrategyGuideModal(archKey, customTitle) {
    const key = STRATEGY_GUIDES[archKey] ? archKey : 'spatial_taker_taker';
    activeGuideArch = key;
    activeGuideCustomTitle = customTitle || null;
    updateGuideModalHeaderTitle();
    renderModalStrategyGuide(key);
    openModal('modal-strategy-guide');
}

let _toastHideTimer = null;

/**
 * 将后端接口返回的英文提示与错误消息按当前界面语言本地化为中文，避免中文界面弹出英文提示。
 * @param {string} raw 原始提示文本
 * @returns {string}
 */
function localizeToastMessage(raw) {
    const text = String(raw || '').trim();
    if (!text || isEn()) return text;

    const exactMap = {
        'Signed out': '已安全退出登录',
        'Password updated successfully': '登录密码修改成功',
        'Cluster automated trading paused': '集群自动交易已暂停',
        'Cluster automated trading resumed': '集群自动交易已恢复',
        'Circuit breaker tripped across cluster': '已触发全集群紧急风控停机',
        'Circuit breaker reset': '已解除紧急停机状态，恢复正常运行',
        'All alerts marked as acknowledged': '所有告警通知已标为已读',
        'Test alert emitted & dispatched to configured webhooks': '测试告警已发送至已配置的通知机器人',
        'Factory default configuration restored': '已恢复出厂默认配置',
        'Strategy engine parameters hot-applied and persisted': '策略引擎参数已热更新并持久化',
        'Risk & drawdown thresholds hot-applied and persisted': '风控与回撤阈值已热更新并持久化',
        'Alert & Webhook settings saved': '告警与通知渠道设置已保存',
        'Preset template not found': '未找到对应的策略模板',
        'Balance amount cannot be negative': '账户余额不能为负数'
    };
    if (exactMap[text]) return exactMap[text];

    const patterns = [
        [/^Account '([^']+)' saved \(AES-256-GCM vault\) & subscriptions reconciled$/i, "交易所账户 '$1' 已保存（AES-256-GCM 加密入库）并已同步行情订阅"],
        [/^Removed exchange account '([^']+)'$/i, "已删除交易所账户 '$1'"],
        [/^Password reset for '([^']+)'$/i, "已重置账号 '$1' 的登录密码"],
        [/^Synced (\d+) live tick\/lot specs.*$/i, '已从交易所官网同步 $1 项最新下单精度规则'],
        [/^8h funding cycle settled across open hedges \(\+\$([0-9.]+) USDT\)$/i, '已完成期现持仓 8 小时资金费结算（+$$$1 USDT）'],
        [/^Dual-leg unwind completed \(Net PnL: \$([-0-9.]+)\)$/i, '双边对冲平仓已完成（净盈亏：$$$1）'],
        [/^Dispatched (.+) drill to (.+)$/i, '已向执行集群下发模拟演练：$1'],
        [/^Fault drill executed: '([^']+)' panic caught & quarantined.*$/i, "故障隔离演练完成：'$1' 崩溃已被沙箱拦截隔离，未影响其他分片"],
        [/^RBAC Denied: only SuperAdmin may (.+)$/i, '权限不足：当前操作仅限「超级管理员」执行'],
        [/^RBAC Denied: only RiskOfficer or SuperAdmin may (.+)$/i, '权限不足：当前操作仅限「风控总监」或「超级管理员」执行'],
        [/^RBAC Denied: (.+)$/i, '权限不足：$1'],
        [/^Safety guard: cannot switch execution_mode to 'live' before configuring at least one exchange API key & secret$/i, '安全拦截：请先配置至少一个交易所实盘 API Key 与 Secret 后再切换实盘模式']
    ];
    for (const [regex, replacement] of patterns) {
        if (regex.test(text)) return text.replace(regex, replacement);
    }
    return text;
}

/**
 * 在右下角显示悬浮提示胶囊，自动清理前序定时器防止连续操作时提前闪烁消失。
 * @param {string} msg 提示文本
 * @param {boolean} [isError=false] 是否为错误状态
 */
function showToast(msg, isError = false) {
    const el = document.getElementById('toast');
    if (!el) return;
    if (_toastHideTimer) {
        clearTimeout(_toastHideTimer);
        _toastHideTimer = null;
    }
    el.textContent = localizeToastMessage(msg);
    el.className = isError ? 'toast glass show error' : 'toast glass show';
    _toastHideTimer = setTimeout(() => {
        el.className = 'toast glass';
        _toastHideTimer = null;
    }, 3500);
}

function roleDisplayLabel(role) {
    const map = isEn() ? {
        super_admin: 'SuperAdmin',
        risk_officer: 'RiskOfficer',
        quant_operator: 'QuantOperator',
        viewer: 'Viewer (Desk Only)'
    } : {
        super_admin: '超级管理员',
        risk_officer: '风控总监',
        quant_operator: '交易操作员',
        viewer: '只读观察员'
    };
    return map[role] || role;
}

let pendingTotpChallenge = null;

function showLoginGate(errorMsg = '') {
    if (currentView === 'adm-strategy-records') closeStrategyRecords();
    resetMenuSearch();
    if (strategyPage) leaveStrategyPage();
    wsPausedByVisibility = false;
    if (wsVisibilityHibernateTimer) {
        clearTimeout(wsVisibilityHibernateTimer);
        wsVisibilityHibernateTimer = null;
    }
    if (wsReconnectTimer) {
        clearTimeout(wsReconnectTimer);
        wsReconnectTimer = null;
    }
    if (activeWs) {
        try { activeWs.onclose = null; activeWs.close(); } catch (_) {}
        activeWs = null;
    }
    resetLoginToStep1();
    document.getElementById('app-shell')?.classList.add('hidden');
    document.getElementById('auth-login-screen')?.classList.remove('hidden');
    const errBox = document.getElementById('login-error');
    if (errBox) {
        if (errorMsg) {
            errBox.textContent = errorMsg;
            errBox.classList.remove('hidden');
        } else {
            errBox.textContent = '';
            errBox.classList.add('hidden');
        }
    }
}

function enterAuthenticatedShell(userObj, permsObj) {
    currentUser = userObj;
    currentPermissions = Object.assign({
        can_access_admin: true,
        can_manage_accounts_and_users: userObj.role === 'super_admin',
        can_edit_risk_ceilings: userObj.role === 'super_admin' || userObj.role === 'risk_officer',
        can_trade_or_edit_strategies: userObj.role !== 'viewer',
        can_mutate_anything: userObj.role !== 'viewer'
    }, permsObj || {});

    document.getElementById('auth-login-screen')?.classList.add('hidden');
    document.getElementById('app-shell')?.classList.remove('hidden');
    if (currentView === 'adm-strategy-records') openStrategyRecords();
    updateAuthProfileChrome();
    applyRbacUiLocks();
}

function updateAuthProfileChrome() {
    if (!currentUser) return;
    const pill = document.getElementById('auth-user-pill');
    if (pill) {
        pill.textContent = `${currentUser.username} · ${roleDisplayLabel(currentUser.role)}`;
        setText('menu-account-name', pill.textContent);
    }
    const hint = document.getElementById('rbac-hint');
    if (hint) {
        const desc = isEn() ? {
            super_admin: 'Authenticated: SuperAdmin (Full Cluster, AES-256 Vault & RBAC User Control)',
            risk_officer: 'Authenticated: RiskOfficer (Master Risk Ceilings & Strategy Controls; Vault Locked)',
            quant_operator: 'Authenticated: QuantOperator (Pairs, Strategies & Fleet Scheduling; Bounded by Ceilings)'
        } : {
            super_admin: '已登录身份：超级管理员（拥有全部配置、密钥金库与系统账号管理权限）',
            risk_officer: '已登录身份：风控总监（可管控最高风控红线与策略；密钥与账号管理已锁定）',
            quant_operator: '已登录身份：交易操作员（可配置币对、策略与节点调度；最高风控红线与密钥已锁定）'
        };
        hint.textContent = desc[currentUser.role] || `${currentUser.username} (${currentUser.role})`;
    }
}

function applyRbacUiLocks() {
    document.querySelectorAll('[data-perm]').forEach(el => {
        const reqPerm = el.getAttribute('data-perm');
        let allowed = true;
        if (reqPerm === 'super_admin') {
            allowed = Boolean(currentPermissions.can_manage_accounts_and_users);
        } else if (reqPerm === 'risk_ceiling') {
            allowed = Boolean(currentPermissions.can_edit_risk_ceilings);
        } else if (reqPerm === 'strategy_edit') {
            allowed = Boolean(currentPermissions.can_trade_or_edit_strategies);
        }
        el.classList.toggle('rbac-locked', !allowed);
        if ('disabled' in el) {
            el.disabled = !allowed;
        }
    });
    ['ceil-order', 'ceil-exp', 'ceil-dd', 'ceil-spread', 'ceil-depeg', 'ceil-vol'].forEach(id => {
        const input = document.getElementById(id);
        if (input) input.disabled = !currentPermissions.can_edit_risk_ceilings;
    });
}

async function apiFetch(url, options = {}) {
    const headers = Object.assign({
        'Content-Type': 'application/json'
    }, options.headers || {});
    if (sessionToken) {
        headers['Authorization'] = `Bearer ${sessionToken}`;
    }

    const targetUrl = /^https?:\/\//i.test(url) ? url : `${adminApiOrigin}${url}`;
    const res = await fetch(targetUrl, Object.assign({}, options, { headers }));
    const data = await res.json().catch(() => ({}));

    if (res.status === 401 && !url.endsWith('/api/auth/login') && !url.endsWith('/api/auth/totp/verify') && !url.includes('/api/auth/passkey/login/')) {
        sessionToken = '';
        currentUser = null;
        localStorage.removeItem(SESSION_STORAGE_KEY);
        showLoginGate(data.error || t('会话已过期或已被管理员强制下线，请重新登录', 'Session expired or revoked. Please sign in again.'));
        throw new Error(data.error || 'Unauthorized');
    }

    if (!res.ok || data.ok === false) {
        throw new Error(data.error || data.message || `HTTP Error (${res.status})`);
    }
    return data;
}

/**
 * 纯本地浏览器端 ISO/IEC 18004 (Byte 模式, ECC-L, Version 1..10) SVG 二维码生成器。
 * 全程零外部网络请求，严防 TOTP 种子泄露给任何第三方二维码图片接口。
 * @param {string} text 待编码的 `otpauth://` URI
 * @returns {string} 内联 `<svg>` 字符串
 */
function renderLocalQrSvg(text) {
    const QR_L_SPECS = [
        [1, 19, 7, 1, []],
        [2, 34, 10, 1, [6, 18]],
        [3, 55, 15, 1, [6, 22]],
        [4, 80, 20, 1, [6, 26]],
        [5, 108, 26, 1, [6, 30]],
        [6, 136, 18, 2, [6, 34]],
        [7, 156, 20, 2, [6, 22, 38]],
        [8, 194, 24, 2, [6, 24, 42]],
        [9, 232, 30, 2, [6, 26, 46]],
        [10, 274, 18, 4, [6, 28, 50]]
    ];
    const payload = new TextEncoder().encode(String(text || ''));
    const spec = QR_L_SPECS.find(([ver, dataCw]) => (4 + (ver < 10 ? 8 : 16) + payload.length * 8) <= dataCw * 8);
    if (!spec) throw new Error('QR payload exceeds Version 10 capacity');
    const [ver, totalDataCw, eccCw, numBlocks, alignCenters] = spec;
    const ccBits = ver < 10 ? 8 : 16;

    const bits = [];
    const pushBits = (val, len) => {
        for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    pushBits(0b0100, 4);
    pushBits(payload.length, ccBits);
    for (const b of payload) pushBits(b, 8);
    const maxDataBits = totalDataCw * 8;
    pushBits(0, Math.min(4, maxDataBits - bits.length));
    while (bits.length % 8 !== 0) bits.push(0);

    const dataBytes = [];
    for (let i = 0; i < bits.length; i += 8) {
        let byte = 0;
        for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
        dataBytes.push(byte);
    }
    let padToggle = 0;
    while (dataBytes.length < totalDataCw) {
        dataBytes.push(padToggle % 2 === 0 ? 0xec : 0x11);
        padToggle++;
    }

    const gfExp = new Uint8Array(512);
    const gfLog = new Uint8Array(256);
    let x = 1;
    for (let i = 0; i < 255; i++) {
        gfExp[i] = x;
        gfLog[x] = i;
        x = (x << 1) ^ ((x & 0x80) ? 0x11d : 0);
    }
    for (let i = 255; i < 512; i++) gfExp[i] = gfExp[i - 255];
    const gfMul = (a, b) => (a === 0 || b === 0) ? 0 : gfExp[gfLog[a] + gfLog[b]];

    let gen = [1];
    for (let i = 0; i < eccCw; i++) {
        const next = new Array(gen.length + 1).fill(0);
        for (let j = 0; j < gen.length; j++) {
            next[j] ^= gen[j];
            next[j + 1] ^= gfMul(gen[j], gfExp[i]);
        }
        gen = next;
    }

    const shortBlocks = numBlocks - (totalDataCw % numBlocks);
    const shortLen = Math.floor(totalDataCw / numBlocks);
    const dataBlocks = [];
    const eccBlocks = [];
    let offset = 0;
    for (let b = 0; b < numBlocks; b++) {
        const bLen = shortLen + (b < shortBlocks ? 0 : 1);
        const block = dataBytes.slice(offset, offset + bLen);
        offset += bLen;
        dataBlocks.push(block);
        const rem = new Uint8Array(eccCw);
        for (const d of block) {
            const factor = d ^ rem[0];
            rem.copyWithin(0, 1);
            rem[eccCw - 1] = 0;
            for (let j = 0; j < eccCw; j++) rem[j] ^= gfMul(gen[j + 1], factor);
        }
        eccBlocks.push(Array.from(rem));
    }

    const finalCodewords = [];
    for (let col = 0; col <= shortLen; col++) {
        for (let b = 0; b < numBlocks; b++) {
            if (col < dataBlocks[b].length) finalCodewords.push(dataBlocks[b][col]);
        }
    }
    for (let col = 0; col < eccCw; col++) {
        for (let b = 0; b < numBlocks; b++) finalCodewords.push(eccBlocks[b][col]);
    }

    const size = 17 + ver * 4;
    const modules = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
    const setFunc = (r, c, dark) => {
        if (r < 0 || c < 0 || r >= size || c >= size) return;
        modules[r][c] = dark ? 1 : 0;
        isFunc[r][c] = 1;
    };
    const drawSquare = (top, left, half, ringFn) => {
        for (let dr = -half; dr <= half; dr++) {
            for (let dc = -half; dc <= half; dc++) {
                setFunc(top + dr, left + dc, ringFn(Math.max(Math.abs(dr), Math.abs(dc))));
            }
        }
    };

    for (const [fr, fc] of [[3, 3], [3, size - 4], [size - 4, 3]]) {
        drawSquare(fr, fc, 4, dist => dist !== 2 && dist !== 4);
    }
    for (let i = 8; i < size - 8; i++) {
        if (!isFunc[6][i]) setFunc(6, i, i % 2 === 0);
        if (!isFunc[i][6]) setFunc(i, 6, i % 2 === 0);
    }
    for (const ar of alignCenters) {
        for (const ac of alignCenters) {
            const overlapsFinder = (ar <= 8 && ac <= 8) || (ar <= 8 && ac >= size - 8) || (ar >= size - 8 && ac <= 8);
            if (!overlapsFinder) drawSquare(ar, ac, 2, dist => dist !== 1);
        }
    }

    for (let i = 0; i < 9; i++) {
        if (i !== 6) {
            isFunc[8][i] = 1;
            isFunc[i][8] = 1;
        }
    }
    for (let i = 0; i < 8; i++) {
        isFunc[8][size - 1 - i] = 1;
        isFunc[size - 1 - i][8] = 1;
    }
    setFunc(size - 8, 8, true);

    if (ver >= 7) {
        let vRem = ver << 12;
        for (let i = 17; i >= 12; i--) {
            if ((vRem >>> i) & 1) vRem ^= (0x1f25 << (i - 12));
        }
        const verBits = (ver << 12) | vRem;
        for (let i = 0; i < 18; i++) {
            const bit = ((verBits >>> i) & 1) === 1;
            const a = Math.floor(i / 3);
            const b = size - 11 + (i % 3);
            setFunc(a, b, bit);
            setFunc(b, a, bit);
        }
    }

    let bitIdx = 0;
    const totalBits = finalCodewords.length * 8;
    let upward = true;
    for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        for (let step = 0; step < size; step++) {
            const r = upward ? (size - 1 - step) : step;
            for (let dx = 0; dx < 2; dx++) {
                const c = right - dx;
                if (isFunc[r][c]) continue;
                let dark = false;
                if (bitIdx < totalBits) {
                    dark = (((finalCodewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1);
                    bitIdx++;
                }
                if ((r + c) % 2 === 0) dark = !dark;
                modules[r][c] = dark ? 1 : 0;
            }
        }
        upward = !upward;
    }

    const fmtData = 0b01000; // ECC Level L (01) + Mask 0 (000)
    let fRem = fmtData << 10;
    for (let i = 14; i >= 10; i--) {
        if ((fRem >>> i) & 1) fRem ^= (0x537 << (i - 10));
    }
    const fmtBits = ((fmtData << 10) | fRem) ^ 0x5412;
    for (let i = 0; i <= 5; i++) modules[i][8] = (fmtBits >>> i) & 1;
    modules[7][8] = (fmtBits >>> 6) & 1;
    modules[8][8] = (fmtBits >>> 7) & 1;
    modules[8][7] = (fmtBits >>> 8) & 1;
    for (let i = 9; i < 15; i++) modules[8][14 - i] = (fmtBits >>> i) & 1;
    for (let i = 0; i < 8; i++) modules[8][size - 1 - i] = (fmtBits >>> i) & 1;
    for (let i = 8; i < 15; i++) modules[size - 15 + i][8] = (fmtBits >>> i) & 1;

    const quiet = 2;
    const viewSize = size + quiet * 2;
    let pathD = '';
    for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
            if (modules[r][c]) pathD += `M${c + quiet},${r + quiet}h1v1h-1z`;
        }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges" role="img" aria-label="TOTP QR Code"><rect width="100%" height="100%" fill="#ffffff"/><path d="${pathD}" fill="#000000"/></svg>`;
}

/**
 * 退出二步验证步骤并恢复管理台首步账号密码输入表单。
 */
function resetLoginToStep1() {
    pendingTotpChallenge = null;
    document.getElementById('login-totp-panel')?.classList.add('hidden');
    document.getElementById('totp-setup-box')?.classList.add('hidden');
    document.getElementById('login-step1-form')?.classList.remove('hidden');
    const codeInput = document.getElementById('login-totp-code');
    if (codeInput) codeInput.value = '';
    const qrWrap = document.getElementById('totp-qr-svg-wrap');
    if (qrWrap) qrWrap.innerHTML = '';
    const secText = document.getElementById('totp-secret-text');
    if (secText) secText.textContent = '--';
    const errBox = document.getElementById('login-error');
    if (errBox) errBox.classList.add('hidden');
}

/**
 * 渲染管理台登录第二步（首次强制扫码绑定 Google Authenticator 或日常 6 位动态口令验证）。
 * @param {object} data 首步登录接口返回的挑战数据
 */
function enterLoginTotpStep(data) {
    pendingTotpChallenge = {
        challengeToken: data.challenge_token,
        setupRequired: Boolean(data.setup_required),
        username: data.username || '',
        displayName: data.display_name || data.username || '',
        secretBase32: data.secret_base32 || ''
    };
    document.getElementById('login-step1-form')?.classList.add('hidden');
    document.getElementById('login-totp-panel')?.classList.remove('hidden');

    const setupBox = document.getElementById('totp-setup-box');
    const badgeEl = document.getElementById('totp-step-badge');
    const titleEl = document.getElementById('totp-step-title');
    const descEl = document.getElementById('totp-step-desc');
    const submitBtn = document.getElementById('btn-totp-submit');
    const backBtn = document.getElementById('btn-totp-back');
    const lblCode = document.getElementById('lbl-totp-code');

    if (lblCode) lblCode.textContent = t('6 位 Google Authenticator 动态验证码', '6-Digit Google Authenticator Code');
    if (backBtn) backBtn.textContent = t('返回重输账号密码', 'Back to Username & Password');

    if (pendingTotpChallenge.setupRequired) {
        if (badgeEl) badgeEl.textContent = t('首次登录安全绑定', 'Mandatory First-Login 2FA');
        if (titleEl) titleEl.textContent = t('绑定 Google Authenticator', 'Bind Google Authenticator');
        if (descEl) {
            descEl.textContent = t(
                `除只读观测员外，管理台账号 (${pendingTotpChallenge.username}) 必须绑定 Google Authenticator。请用手机验证器扫描下方二维码并输入 6 位动态码完成激活。`,
                `All non-Observer Admin accounts (${pendingTotpChallenge.username}) must bind Google Authenticator. Scan the QR code below and enter the 6-digit code to activate.`
            );
        }
        if (submitBtn) submitBtn.textContent = t('验证并完成绑定登录', 'Verify & Complete 2FA Setup');
        if (setupBox) setupBox.classList.remove('hidden');
        const qrWrap = document.getElementById('totp-qr-svg-wrap');
        if (qrWrap && data.otpauth_uri) {
            qrWrap.innerHTML = renderLocalQrSvg(data.otpauth_uri);
        }
        const secText = document.getElementById('totp-secret-text');
        if (secText) secText.textContent = data.secret_base32 || '--';
        const secCap = document.getElementById('totp-secret-caption');
        if (secCap) secCap.textContent = t('无法扫码？可在验证器内手动输入密钥：', 'Cannot scan? Enter setup key manually:');
        const copyBtn = document.getElementById('btn-copy-totp-secret');
        if (copyBtn) copyBtn.textContent = t('复制密钥', 'Copy Key');
    } else {
        if (badgeEl) badgeEl.textContent = t('2FA 双重认证', '2FA Verification');
        if (titleEl) titleEl.textContent = t('Google Authenticator 验证', 'Google Authenticator Check');
        if (descEl) {
            descEl.textContent = t(
                `账号 ${pendingTotpChallenge.username} 已启用双重认证，请输入手机 Google Authenticator 上的 6 位动态验证码。`,
                `Enter the 6-digit code from Google Authenticator for '${pendingTotpChallenge.username}'.`
            );
        }
        if (submitBtn) submitBtn.textContent = t('验证并登录', 'Verify & Sign In');
        if (setupBox) setupBox.classList.add('hidden');
    }

    const codeInput = document.getElementById('login-totp-code');
    if (codeInput) {
        codeInput.value = '';
        setTimeout(() => codeInput.focus(), 40);
    }
}

/**
 * 复制首次绑定 Google Authenticator 的 Base32 密钥至剪贴板。
 */
async function copyTotpSetupSecret() {
    const secret = pendingTotpChallenge?.secretBase32 || '';
    if (!secret) return;
    try {
        await navigator.clipboard.writeText(secret);
        showToast(t('GA 绑定密钥已复制到剪贴板', 'Copied GA setup key to clipboard'));
    } catch (_) {
        showToast(secret);
    }
}

/**
 * 完成管理台会话持久化、进入主界面并拉取初始快照。
 * @param {object} data 认证成功响应体
 */
async function completeAuthenticatedAdminLogin(data) {
    sessionToken = data.session.token;
    localStorage.setItem(SESSION_STORAGE_KEY, sessionToken);
    const pwdEl = document.getElementById('login-password');
    if (pwdEl) pwdEl.value = '';
    resetLoginToStep1();
    enterAuthenticatedShell(data.session, data.permissions);
    await loadInitialAdminState();
    showToast(t(
        `欢迎回来，${data.session.display_name}（${roleDisplayLabel(data.session.role)}）`,
        `Welcome back, ${data.session.display_name} (${roleDisplayLabel(data.session.role)})`
    ));
}

/**
 * 在登录卡片顶部统一展示经过网络与混合内容诊断的错误信息。
 * @param {unknown} err 捕获的异常对象
 */
function renderLoginGateError(err) {
    const errBox = document.getElementById('login-error');
    if (!errBox) return;
    const rawMsg = String(err?.message || err || '');
    const isNetErr = /failed to fetch|networkerror|load failed/i.test(rawMsg);
    const isMixedContent = window.location.protocol === 'https:' && /^http:\/\//i.test(adminApiOrigin);
    let friendlyMsg = rawMsg;
    if (isNetErr && isMixedContent) {
        friendlyMsg = t(
            `浏览器安全策略拦截：当前前端为 HTTPS（如 Vercel），无法直连明文 HTTP 后端 (${adminApiOrigin})，请将后端地址配置为 https:// 域名`,
            `Mixed Content blocked: HTTPS frontend cannot call plain HTTP backend (${adminApiOrigin}); please configure an https:// backend URL`
        );
    } else if (isNetErr) {
        friendlyMsg = t(
            `无法连接管控网关 ${formatHostShort(adminApiOrigin)}（后端可能正在初始化远程数据库连接或尚未启动，请稍候 3~5 秒再点登录）`,
            `Cannot reach Admin-API ${formatHostShort(adminApiOrigin)} (backend may still be bootstrapping cloud DB or is offline; retry in a few seconds)`
        );
    }
    errBox.textContent = friendlyMsg;
    errBox.classList.remove('hidden');
}

/**
 * Base64URL 字符串解码为 Uint8Array（供 WebAuthn API 使用）。
 * @param {string} b64url Base64URL 编码文本
 * @returns {Uint8Array}
 */
function b64urlToBytes(b64url) {
    const pad = '='.repeat((4 - (b64url.length % 4)) % 4);
    const std = (b64url + pad).replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(std);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
}

/**
 * ArrayBuffer 或 Uint8Array 编码为无填充 Base64URL 字符串。
 * @param {ArrayBuffer|Uint8Array} buf 二进制数据
 * @returns {string}
 */
function bytesToB64url(buf) {
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * 使用设备 Passkey（Touch ID / Face ID / 浏览器通行密钥）免输密码发起首步登录；
 * 验证通过后沿用原有 Google Authenticator 二步认证流程。
 */
async function submitAdminPasskeyLogin() {
    const errBox = document.getElementById('login-error');
    const btn = document.getElementById('btn-passkey-login');
    if (errBox) errBox.classList.add('hidden');
    if (!window.PublicKeyCredential || !navigator.credentials) {
        renderLoginGateError(new Error(t('当前浏览器或环境不支持 Passkey（需 HTTPS 或 localhost）', 'Passkey is not supported in this browser or context')));
        return;
    }
    const username = (document.getElementById('login-username')?.value || '').trim();
    if (btn) btn.disabled = true;

    try {
        const optRes = await fetch(`${adminApiOrigin}/api/auth/passkey/login/options`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: username || null, rp_id: window.location.hostname })
        });
        const optData = await optRes.json().catch(() => ({}));
        if (!optRes.ok || !optData.ok || !optData.publicKey) {
            throw new Error(optData.error || `Passkey challenge failed (HTTP ${optRes.status})`);
        }
        const pk = optData.publicKey;
        const assertion = await navigator.credentials.get({
            publicKey: {
                challenge: b64urlToBytes(pk.challenge),
                rpId: pk.rpId,
                timeout: pk.timeout || 120000,
                userVerification: pk.userVerification || 'required',
                allowCredentials: (pk.allowCredentials || []).map(c => ({
                    type: c.type || 'public-key',
                    id: b64urlToBytes(c.id)
                }))
            }
        });
        if (!assertion || !assertion.response) {
            throw new Error(t('已取消 Passkey 验证', 'Passkey verification cancelled'));
        }
        const verifyRes = await fetch(`${adminApiOrigin}/api/auth/passkey/login/verify`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                challenge_id: optData.challenge_id,
                credential_id: bytesToB64url(assertion.rawId),
                client_data_json: bytesToB64url(assertion.response.clientDataJSON),
                authenticator_data: bytesToB64url(assertion.response.authenticatorData),
                signature: bytesToB64url(assertion.response.signature)
            })
        });
        const data = await verifyRes.json().catch(() => ({}));
        if (!verifyRes.ok || !data.ok) {
            throw new Error(data.error || `Passkey authentication failed (HTTP ${verifyRes.status})`);
        }
        if (data.totp_required && data.challenge_token) {
            enterLoginTotpStep(data);
            return;
        }
        if (!data.session?.token) {
            throw new Error(data.error || 'Missing session token');
        }
        await completeAuthenticatedAdminLogin(data);
    } catch (err) {
        if (err?.name === 'NotAllowedError') {
            renderLoginGateError(new Error(t('Passkey 验证已取消或超时，请重试', 'Passkey prompt was cancelled or timed out')));
        } else {
            renderLoginGateError(err);
        }
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function submitAdminLogin(ev) {
    ev.preventDefault();
    const username = (document.getElementById('login-username')?.value || '').trim();
    const password = document.getElementById('login-password')?.value || '';
    const btn = document.getElementById('btn-login-submit');
    const errBox = document.getElementById('login-error');
    if (errBox) errBox.classList.add('hidden');
    if (btn) btn.disabled = true;

    try {
        const res = await fetch(`${adminApiOrigin}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
            throw new Error(data.error || `Authentication failed (HTTP ${res.status})`);
        }
        if (data.totp_required && data.challenge_token) {
            document.getElementById('login-password').value = '';
            enterLoginTotpStep(data);
            return;
        }
        if (!data.session?.token) {
            throw new Error(data.error || 'Missing session token');
        }
        await completeAuthenticatedAdminLogin(data);
    } catch (err) {
        renderLoginGateError(err);
    } finally {
        if (btn) btn.disabled = false;
    }
}

/**
 * 提交第二步 6 位 Google Authenticator 动态验证码完成首次绑定或二次校验登录。
 * @param {Event} ev 表单提交事件
 */
async function submitAdminTotpVerify(ev) {
    ev.preventDefault();
    if (!pendingTotpChallenge?.challengeToken) {
        resetLoginToStep1();
        return;
    }
    const totpCode = (document.getElementById('login-totp-code')?.value || '').replace(/\s+/g, '');
    const btn = document.getElementById('btn-totp-submit');
    const errBox = document.getElementById('login-error');
    if (errBox) errBox.classList.add('hidden');
    if (!/^\d{6}$/.test(totpCode)) {
        renderLoginGateError(new Error(t('请输入完整的 6 位数字 Google Authenticator 验证码', 'Please enter a valid 6-digit numeric Google Authenticator code')));
        return;
    }
    if (btn) btn.disabled = true;

    try {
        const res = await fetch(`${adminApiOrigin}/api/auth/totp/verify`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                challenge_token: pendingTotpChallenge.challengeToken,
                totp_code: totpCode
            })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok || !data.session?.token) {
            if (/expired|invalid.*sign in again|client IP changed/i.test(String(data.error || ''))) {
                resetLoginToStep1();
            }
            throw new Error(data.error || `2FA verification failed (HTTP ${res.status})`);
        }
        await completeAuthenticatedAdminLogin(data);
    } catch (err) {
        renderLoginGateError(err);
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function logoutAdmin() {
    try {
        if (sessionToken) {
            await fetch(`${adminApiOrigin}/api/auth/logout`, {
                method: 'POST',
                headers: { 'Authorization': `Bearer ${sessionToken}` }
            });
        }
    } catch (_) {}
    sessionToken = '';
    currentUser = null;
    latestState = null;
    localStorage.removeItem(SESSION_STORAGE_KEY);
    showLoginGate();
    showToast(t('已安全退出系统管理后台', 'Signed out of Admin Console'));
}

function openChangePasswordModal() {
    document.getElementById('chg-old-pwd').value = '';
    document.getElementById('chg-new-pwd').value = '';
    openModal('modal-change-pwd');
}

/**
 * 打开当前账号的 Passkey 通行密钥管理弹窗并加载已绑定设备列表。
 */
async function openPasskeyModal() {
    const labelEl = document.getElementById('passkey-device-label');
    if (labelEl) labelEl.value = '';
    openModal('modal-passkeys');
    await refreshPasskeyList();
}

/**
 * 拉取并渲染当前登录用户已绑定的 Passkey 设备列表。
 */
async function refreshPasskeyList() {
    const wrap = document.getElementById('passkey-list-wrap');
    if (!wrap) return;
    wrap.innerHTML = `<div class="muted" style="font-size:var(--text-footnote);">${t('加载中...', 'Loading...')}</div>`;
    try {
        const r = await apiFetch('/api/auth/passkey/list');
        const list = Array.isArray(r.passkeys) ? r.passkeys : [];
        if (!list.length) {
            wrap.innerHTML = `<div class="muted" style="font-size:var(--text-footnote);">${t('暂未绑定 Passkey 设备，点击上方按钮即可绑定当前设备。', 'No Passkeys bound yet.')}</div>`;
            return;
        }
        wrap.innerHTML = list.map(pk => {
            const created = pk.created_at_ms ? new Date(pk.created_at_ms).toLocaleString() : '--';
            const lastUsed = pk.last_used_ms ? new Date(pk.last_used_ms).toLocaleString() : t('尚未使用', 'Never used');
            const safeId = escapeHtml(pk.credential_id || '');
            return `<div class="passkey-row">
                <div class="passkey-meta">
                    <span class="passkey-label">${escapeHtml(pk.label || 'Passkey')}</span>
                    <span class="passkey-sub mono">${escapeHtml(pk.rp_id || '')} · ${t('绑定', 'Bound')}: ${escapeHtml(created)} · ${t('最近使用', 'Last used')}: ${escapeHtml(lastUsed)}</span>
                </div>
                <button type="button" class="btn btn-xs btn-danger" onclick="deletePasskey('${safeId}')">${t('解绑', 'Remove')}</button>
            </div>`;
        }).join('');
    } catch (e) {
        wrap.innerHTML = `<div class="muted" style="color:var(--signal-neg-text);font-size:var(--text-footnote);">${escapeHtml(e.message || 'Load failed')}</div>`;
    }
}

/**
 * 为当前登录账号绑定当前设备的 Passkey（WebAuthn ES256），持久化至服务端。
 */
async function registerNewPasskey() {
    if (!window.PublicKeyCredential || !navigator.credentials) {
        showToast(t('当前浏览器或非 HTTPS 环境不支持 Passkey', 'Passkey requires HTTPS and a WebAuthn-capable browser'), true);
        return;
    }
    const btn = document.getElementById('btn-passkey-register');
    const label = (document.getElementById('passkey-device-label')?.value || '').trim() || (navigator.platform || 'Passkey 设备');
    if (btn) btn.disabled = true;
    try {
        const opt = await apiFetch('/api/auth/passkey/register/options', {
            method: 'POST',
            body: JSON.stringify({ rp_id: window.location.hostname })
        });
        const pk = opt.publicKey;
        const cred = await navigator.credentials.create({
            publicKey: {
                challenge: b64urlToBytes(pk.challenge),
                rp: pk.rp,
                user: {
                    id: b64urlToBytes(pk.user.id),
                    name: pk.user.name,
                    displayName: pk.user.displayName
                },
                pubKeyCredParams: pk.pubKeyCredParams,
                timeout: pk.timeout || 120000,
                attestation: pk.attestation || 'none',
                authenticatorSelection: pk.authenticatorSelection,
                excludeCredentials: (pk.excludeCredentials || []).map(c => ({
                    type: c.type || 'public-key',
                    id: b64urlToBytes(c.id)
                }))
            }
        });
        if (!cred || !cred.response || typeof cred.response.getPublicKey !== 'function') {
            throw new Error(t('当前浏览器未返回标准 SPKI 公钥，请升级浏览器后重试', 'Browser did not expose standard SPKI public key'));
        }
        const spki = cred.response.getPublicKey();
        const authData = cred.response.getAuthenticatorData();
        if (!spki || !authData) {
            throw new Error(t('未能提取 Passkey 公钥数据', 'Failed to extract Passkey public key'));
        }
        await apiFetch('/api/auth/passkey/register/verify', {
            method: 'POST',
            body: JSON.stringify({
                challenge_id: opt.challenge_id,
                label,
                credential_id: bytesToB64url(cred.rawId),
                public_key_spki: bytesToB64url(spki),
                client_data_json: bytesToB64url(cred.response.clientDataJSON),
                authenticator_data: bytesToB64url(authData)
            })
        });
        const labelEl = document.getElementById('passkey-device-label');
        if (labelEl) labelEl.value = '';
        showToast(t('Passkey 绑定成功！下次登录可直接一键验证', 'Passkey bound successfully'));
        await refreshPasskeyList();
    } catch (e) {
        if (e?.name === 'NotAllowedError') {
            showToast(t('已取消 Passkey 绑定', 'Passkey registration cancelled'), true);
        } else {
            showToast(e.message || 'Passkey registration failed', true);
        }
    } finally {
        if (btn) btn.disabled = false;
    }
}

/**
 * 解绑当前账号的指定 Passkey 凭据。
 * @param {string} credentialId Base64URL 编码的凭据 ID
 */
async function deletePasskey(credentialId) {
    if (!credentialId || !confirm(t('确认解绑该 Passkey 设备吗？', 'Remove this Passkey device?'))) return;
    try {
        await apiFetch(`/api/auth/passkey/${encodeURIComponent(credentialId)}`, { method: 'DELETE' });
        showToast(t('Passkey 已解绑', 'Passkey removed'));
        await refreshPasskeyList();
    } catch (e) {
        showToast(e.message, true);
    }
}

async function submitOwnPasswordChange() {
    try {
        const current_password = document.getElementById('chg-old-pwd').value;
        const new_password = document.getElementById('chg-new-pwd').value;
        const r = await apiFetch('/api/auth/change-password', {
            method: 'POST',
            body: JSON.stringify({ current_password, new_password })
        });
        closeModal('modal-change-pwd');
        showToast(r.message || t('密码修改成功', 'Password updated successfully'));
    } catch (e) {
        showToast(e.message, true);
    }
}

function openUserModal(usernameOrNull) {
    const existing = usernameOrNull ? usersDirectoryCache.find(u => u.username === usernameOrNull) : null;
    document.getElementById('usr-edit-mode').value = existing ? 'edit' : 'create';
    document.getElementById('modal-user-title').textContent = existing
        ? t(`编辑系统账号：${existing.username}`, `Edit Operator Account: ${existing.username}`)
        : t('新增系统账号', 'Create System Account');
    const uInput = document.getElementById('usr-username');
    uInput.value = existing ? existing.username : '';
    uInput.disabled = Boolean(existing);
    document.getElementById('usr-display').value = existing ? existing.display_name : '';
    document.getElementById('usr-role').value = existing ? existing.role : 'quant_operator';
    document.getElementById('usr-password').value = '';
    document.getElementById('usr-pwd-label').textContent = existing
        ? t('重置密码（留空则保持原密码不变）', 'New Password (leave blank to keep existing)')
        : t('初始登录密码（必填，至少 6 位）', 'Initial Password (required, min 6 chars)');
    document.getElementById('usr-enabled').checked = existing ? Boolean(existing.enabled) : true;
    openModal('modal-user');
}

async function saveUserModal() {
    try {
        const mode = document.getElementById('usr-edit-mode').value;
        const username = document.getElementById('usr-username').value.trim();
        const display_name = document.getElementById('usr-display').value.trim();
        const role = document.getElementById('usr-role').value;
        const pwdRaw = document.getElementById('usr-password').value;
        const enabled = document.getElementById('usr-enabled').checked;

        if (!username) throw new Error(t('请填写登录账号名', 'Username is required'));
        if (mode === 'create' && (!pwdRaw || pwdRaw.length < 6)) {
            throw new Error(t('新建账号密码至少需要 6 位字符', 'Initial password must be at least 6 characters'));
        }

        const payload = {
            username,
            display_name: display_name || username,
            role,
            password: pwdRaw ? pwdRaw : null,
            enabled
        };
        const r = await apiFetch('/api/admin/users', {
            method: 'POST',
            body: JSON.stringify(payload)
        });
        closeModal('modal-user');
        renderUsersAndSessions(r.users || [], r.sessions || []);
        showToast(t(`系统账号 ${username} 已保存生效`, `Account '${username}' saved`));
    } catch (e) {
        showToast(e.message, true);
    }
}

async function toggleUserEnabledQuick(username, nextEnabled) {
    const existing = usersDirectoryCache.find(u => u.username === username);
    if (!existing) return;
    try {
        const r = await apiFetch('/api/admin/users', {
            method: 'POST',
            body: JSON.stringify({
                username: existing.username,
                display_name: existing.display_name,
                role: existing.role,
                password: null,
                enabled: nextEnabled
            })
        });
        renderUsersAndSessions(r.users || [], r.sessions || []);
        showToast(nextEnabled
            ? t(`已恢复启用账号 ${username}`, `Re-enabled account '${username}'`)
            : t(`已禁用账号 ${username} 并吊销其所有在线会话`, `Disabled '${username}' and revoked active sessions`));
    } catch (e) {
        showToast(e.message, true);
    }
}

function openResetPasswordModal(username) {
    document.getElementById('rst-username').value = username;
    document.getElementById('rst-new-pwd').value = '';
    document.getElementById('modal-reset-pwd-title').textContent = t(
        `重置密码：${username}`,
        `Reset Password: ${username}`
    );
    openModal('modal-reset-pwd');
}

async function submitAdminResetPassword() {
    try {
        const username = document.getElementById('rst-username').value;
        const new_password = document.getElementById('rst-new-pwd').value;
        const r = await apiFetch(`/api/admin/users/${encodeURIComponent(username)}/reset-password`, {
            method: 'POST',
            body: JSON.stringify({ new_password })
        });
        closeModal('modal-reset-pwd');
        await refreshAdminExtras();
        showToast(r.message || t('密码已重置', 'Password reset complete'));
    } catch (e) {
        showToast(e.message, true);
    }
}

async function deleteUserAccount(username) {
    if (!window.confirm(t(`确定要永久删除账号 ${username} 吗？`, `Permanently delete account '${username}'?`))) {
        return;
    }
    try {
        const r = await apiFetch(`/api/admin/users/${encodeURIComponent(username)}`, {
            method: 'DELETE'
        });
        renderUsersAndSessions(r.users || [], r.sessions || []);
        showToast(t(`已删除账号 ${username}`, `Deleted account '${username}'`));
    } catch (e) {
        showToast(e.message, true);
    }
}

async function forceRevokeSession(sessionId) {
    try {
        const r = await apiFetch(`/api/admin/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'DELETE'
        });
        renderUsersAndSessions(usersDirectoryCache, r.sessions || []);
        showToast(t(`会话 ${sessionId} 已被强制下线`, `Revoked session ${sessionId}`));
    } catch (e) {
        showToast(e.message, true);
    }
}

/**
 * 超级管理员重置指定账号的 Google Authenticator 绑定状态并强制下线其活跃会话，使其下次登录重新扫码绑定。
 * @param {string} username 目标登录账号
 */
async function resetUserTotpBinding(username) {
    const confirmMsg = t(
        `确定要重置账号 ${username} 的 Google Authenticator 绑定并强制下线其当前会话吗？\n重置后该账号下次登录管理台须重新扫描二维码绑定。`,
        `Reset Google Authenticator 2FA binding for '${username}' and revoke active sessions?\nThey will be required to scan a new QR code on next sign-in.`
    );
    if (!window.confirm(confirmMsg)) return;
    try {
        const isSelf = Boolean(currentUser && currentUser.username === username);
        const r = await apiFetch(`/api/admin/users/${encodeURIComponent(username)}/reset-totp`, {
            method: 'POST'
        });
        if (isSelf) {
            sessionToken = '';
            currentUser = null;
            localStorage.removeItem(SESSION_STORAGE_KEY);
            showLoginGate(t('您的 Google Authenticator 已重置，请重新登录并扫描新二维码完成绑定', 'Your Google Authenticator was reset. Please sign in again to bind a new QR code.'));
            return;
        }
        renderUsersAndSessions(r.users || [], r.sessions || []);
        showToast(t(`已重置账号 ${username} 的 Google Authenticator 绑定`, `Reset Google Authenticator for '${username}'`));
    } catch (e) {
        showToast(e.message, true);
    }
}

function renderUsersAndSessions(users, sessions) {
    usersDirectoryCache = users || [];
    const canManage = Boolean(currentPermissions.can_manage_accounts_and_users);

    setHtml('users-tbody', usersDirectoryCache.map(u => {
        const safeUser = escapeHtml(u.username);
        const safeDisplay = escapeHtml(u.display_name);
        const scopeBadge = u.role === 'viewer'
            ? `<span class="tag tag-warning">${t('仅独立观测台 (:3001)', 'Desk-Web (:3001) Only')}</span>`
            : `<span class="tag tag-positive">${t('管理后台 (:3000) + 观测台 (:3001)', 'Admin (:3000) + Desk (:3001)')}</span>`;
        const totpRequired = u.totp_required !== undefined ? Boolean(u.totp_required) : (u.role !== 'viewer');
        const totpBadge = !totpRequired
            ? `<span class="tag">${t('免 GA（仅观测台）', 'Exempt (Desk Only)')}</span>`
            : (u.totp_enabled
                ? `<span class="tag tag-positive">${t('✓ 已绑定 GA', '✓ GA Bound')}</span>`
                : `<span class="tag tag-warning">${t('待首次登录绑定', 'Pending Setup')}</span>`);
        const lastLoginTxt = u.last_login_ms ? fmtTime(u.last_login_ms) : t('尚未登录', 'Never');
        const isSelf = currentUser && currentUser.username === u.username;
        const ops = canManage ? `
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button class="btn btn-xs" onclick="openUserModal('${safeUser}')">${t('编辑', 'Edit')}</button>
                <button class="btn btn-xs" onclick="openResetPasswordModal('${safeUser}')">${t('重置密码', 'Reset Pwd')}</button>
                ${(totpRequired && u.totp_enabled) ? `<button class="btn btn-xs btn-tinted" onclick="resetUserTotpBinding('${safeUser}')">${t('重置 GA', 'Reset GA')}</button>` : ''}
                ${!isSelf ? `<button class="btn btn-xs ${u.enabled ? 'btn-danger' : 'btn-admin'}" onclick="toggleUserEnabledQuick('${safeUser}', ${!u.enabled})">${u.enabled ? t('禁用', 'Disable') : t('启用', 'Enable')}</button>` : ''}
                ${!isSelf ? `<button class="btn btn-xs btn-danger" onclick="deleteUserAccount('${safeUser}')">${t('删除', 'Delete')}</button>` : ''}
            </div>
        ` : `<span class="muted">${t('需超级管理员权限', 'SuperAdmin Only')}</span>`;

        return `<tr>
            <td class="mono"><strong>${safeUser}</strong> ${isSelf ? `<span class="tag tag-cyan">${t('当前登录', 'You')}</span>` : ''}</td>
            <td>${safeDisplay}</td>
            <td><span class="tag tag-cyan">${escapeHtml(roleDisplayLabel(u.role))}</span></td>
            <td>${scopeBadge}</td>
            <td>${totpBadge}</td>
            <td class="mono muted">${escapeHtml(lastLoginTxt)}</td>
            <td><span class="tag ${u.enabled ? 'tag-positive' : 'tag-negative'}">${u.enabled ? t('正常启用', 'Active') : t('已停用封禁', 'Disabled')}</span></td>
            <td>${ops}</td>
        </tr>`;
    }).join(''));

    setHtml('sessions-tbody', (sessions || []).map(s => {
        const safeSid = escapeHtml(s.session_id);
        const safeUser = escapeHtml(s.username);
        const safeDisplay = escapeHtml(s.display_name);
        const safePortal = escapeHtml(String(s.portal || 'admin').toUpperCase());
        const isCurrent = currentUser && currentUser.session_id === s.session_id;
        const kickBtn = canManage
            ? (isCurrent
                ? `<span class="muted">${t('当前本机会话', 'Current Session')}</span>`
                : `<button class="btn btn-xs btn-danger" onclick="forceRevokeSession('${safeSid}')">${t('强制踢下线', 'Force Sign-Out')}</button>`)
            : `<span class="muted">--</span>`;
        return `<tr>
            <td class="mono cyan-text">${safeSid}</td>
            <td class="mono"><strong>${safeUser}</strong> (${safeDisplay})</td>
            <td><span class="tag">${escapeHtml(roleDisplayLabel(s.role))}</span></td>
            <td><span class="tag tag-cyan">${safePortal}</span></td>
            <td class="mono muted">${fmtTime(s.created_at_ms)}</td>
            <td class="mono muted">${fmtTime(s.expires_at_ms)}</td>
            <td>${kickBtn}</td>
        </tr>`;
    }).join('') || `<tr><td colspan="7" class="muted">${t('暂无活跃会话', 'No active sessions')}</td></tr>`);
}

/**
 * 在窄屏 (<900px) 下展开抽屉式完整管理侧边栏导航。
 */
function openMobileSidebar() {
    const sb = document.getElementById('app-sidebar');
    const scrim = document.getElementById('sidebar-scrim');
    if (sb) sb.classList.add('mobile-open');
    if (scrim) scrim.classList.add('open');
}

/**
 * 在窄屏 (<900px) 下收起抽屉式管理侧边栏导航。
 */
function closeMobileSidebar() {
    resetMenuSearch();
    const sb = document.getElementById('app-sidebar');
    const scrim = document.getElementById('sidebar-scrim');
    if (sb) sb.classList.remove('mobile-open');
    if (scrim) scrim.classList.remove('open');
}

/**
 * 响应式切换侧边栏显示状态：宽屏 (>=900px) 折叠/展开双栏侧边栏，窄屏 (<900px) 滑出/关闭抽屉。
 */
function toggleSidebarNav() {
    if (window.matchMedia('(min-width: 900px)').matches) {
        const shell = document.getElementById('app-shell');
        const toggleBtn = document.getElementById('btn-sidebar-toggle');
        if (shell) {
            const collapsed = shell.classList.toggle('sidebar-collapsed');
            if (toggleBtn) toggleBtn.setAttribute('aria-expanded', String(!collapsed));
        }
    } else {
        const sb = document.getElementById('app-sidebar');
        if (sb && sb.classList.contains('mobile-open')) {
            closeMobileSidebar();
        } else {
            openMobileSidebar();
        }
    }
}

const BUILTIN_ZH_NAMES = {
    'Majors High-Freq Spatial (IOC)': '主流币跨所极速搬砖策略',
    'Altcoin Lead-Lag Maker-Taker': '山寨币一挂一吃返佣策略',
    'UTA Delta-Neutral Funding Carry (TWAP)': '统一账户期现吃资金费率策略',
    'Binance Auto-Graph Triangular': '币安单所三角循环套利策略',
    'Anchor-Target Wick & Dislocation Sniper': '主从盘插针脱钩回归狙击策略',
    'Anchor-Target Dislocation & Wick Sniper': '主从盘插针脱钩回归狙击策略',
    'Anchor-Target Flash-Wick & Dislocation Sniper': '主从盘极端插针与价格脱钩狙击策略',
    'Conservative UTA Cash & Carry Yield': '稳健期现吃资金费率策略',
    'Majors BBO Ultra-Low-Latency Spatial': '主流币一档极速跨所吃单策略',
    'VIP Volume Farming & Zero-Fee Rebalancer': 'VIP 晋升刷量与零费率搬仓策略',
    'Binance Master (Classic)': '币安主账户 (普通分仓)',
    'OKX Institutional UTA': '欧易统一保证金账户 (UTA)',
    'Bybit Prop Sub-01 (UTA)': 'Bybit 做市子账户 (UTA)',
    'AstralX Prop Master (Cross)': 'AstralX 机构主账户 (全仓)',
    'Hotcoin Global Master': 'Hotcoin 全球主账户',
    'Hyperliquid L1 Perp DEX': 'Hyperliquid L1 链上永续主账户',
    'Quant Hyperliquid On-Chain Liquidation Cascade': '观测-链上强平瀑布与拥挤反转 (Hyperliquid)'
};

function localizeName(raw) {
    if (currentLang === 'zh' && BUILTIN_ZH_NAMES[raw]) {
        return BUILTIN_ZH_NAMES[raw];
    }
    return raw;
}

function localizeStrategyLabel(raw) {
    if (!raw) return '--';
    const key = String(raw).toLowerCase();
    if (isEn()) {
        if (key.includes('dislocation') || key.includes('wick')) return 'Wick Dislocation';
        if (key.includes('maker')) return 'Maker-Taker Rebate';
        if (key.includes('spatial')) return 'Cross-CEX Spatial';
        if (key.includes('funding')) return 'Funding Carry';
        if (key.includes('triangular')) return 'Triangular Cycle';
        return raw;
    }
    if (key.includes('dislocation') || key.includes('wick')) return '插针脱钩狙击';
    if (key.includes('spatial')) return '跨所现货搬砖';
    if (key.includes('funding')) return '期现吃资金费';
    if (key.includes('triangular')) return '单所三角循环';
    if (key.includes('maker')) return '一挂一吃返佣';
    return localizeName(raw);
}

function strategyTagClass(raw) {
    const key = String(raw || '').toLowerCase();
    if (key.includes('dislocation') || key.includes('wick')) return 'tag-negative';
    if (key.includes('funding')) return 'tag-positive';
    if (key.includes('triangular')) return 'tag-warning';
    return 'tag-cyan';
}

function localizeTradeSummary(raw) {
    if (!raw || isEn()) return raw || '';
    return String(raw)
        .replace(/Dislocation Wick Snipe/gi, '插针脱钩狙击')
        .replace(/Dislocation Spike Sell/gi, '暴拉脱钩高抛')
        .replace(/Cash & Carry/gi, '期现对冲吃息')
        .replace(/Spot Buy/gi, '现货买入')
        .replace(/Perp Short/gi, '永续做空')
        .replace(/\bBuy\b/gi, '买入')
        .replace(/\bSell\b/gi, '卖出')
        .replace(/\bon Binance\b/gi, '于币安')
        .replace(/\bon OKX\b/gi, '于欧易')
        .replace(/\bon Bybit\b/gi, '于Bybit')
        .replace(/\bon AstralX\b/gi, '于AstralX')
        .replace(/\bon Hotcoin\b/gi, '于Hotcoin')
        .replace(/\bon Hyperliquid\b/gi, '于Hyperliquid')
        .replace(/\bAPR\b/g, '年化')
        .replace(/\bCycle\b/gi, '三角闭环');
}

function localizeSeverity(sev) {
    const s = String(sev || '').toLowerCase();
    if (isEn()) {
        if (s === 'critical') return 'Critical';
        if (s === 'warning') return 'Warning';
        return 'Info';
    }
    if (s === 'critical') return '严重告警';
    if (s === 'warning') return '风险提醒';
    return '系统通知';
}

// Reversible static DOM translation dictionary for static labels, headers, buttons, options & callouts
const CALLOUT_EN_MAP = [
    ['商业级分布式管控与执行分离架构', '<strong>Commercial Distributed Control-Plane &amp; Autonomous Worker Architecture (v3.0):</strong> Standalone Frontend Web apps (Admin <code>:3000</code> &amp; Desk <code>:3001</code>) connect independently to <strong><code>Admin-API (:8080)</code></strong> and physically read-only <strong><code>Desk-API (:8081)</code></strong>, while pure headless <strong><code>arb-worker</code></strong> execution nodes auto-register heartbeats and measured exchange RTTs across regions. Built with 5 proactive safeguards: <strong>Monotonic Fencing Lease Epochs (Zero Split-Brain) + Exchange RTT Affinity Scheduling + Dynamic Risk Quota Slicing + Graceful Maintenance Drain + Automatic Dead-Node Failover</strong>, while keeping <code>0.1 &micro;s</code> lock-free multi-shard execution inside every worker!'],
    ['期现对冲稳健收息说明', '<strong>Delta-Neutral Cash &amp; Carry Guide:</strong> The engine buys Spot and shorts an equal notional of 1x Perpetual futures so price swings cancel out to zero, capturing 8h/4h funding payouts. If Liquidation Distance drops below <strong>15%</strong>, both legs automatically deleverage to prevent liquidation.'],
    ['欢迎使用套利系统管理后台', '<strong>Welcome to ArbitrageOS Admin Console!</strong> Complete just 3 steps to start automated multi-exchange arbitrage: ① Configure accounts &amp; fees in <strong>[Exchange Accounts]</strong> &rarr; ② Select active pairs, accounts &amp; depth in <strong>[Trading Pairs Rules]</strong> &rarr; ③ Enable or stage strategies in <strong>[Strategy Management]</strong>.'],
    ['银行级加密', '<strong>Security &amp; Gross-Up Note:</strong> You may bind multiple master or sub-accounts per exchange. API secrets are encrypted with <strong>AES-256-GCM</strong> at rest and never returned in plaintext. When BNB/OKB fee discount is unchecked, Spot Buy orders automatically gross up base quantity so net received coins match the short/sell leg.'],
    ['为什么要设置行情深度', '<strong>Why Configure Market Depth?</strong> Exchanges enforce strict WebSocket rate limits and VIP tiers (full L2 books consume high bandwidth, and Bybit caps each SUBSCRIBE frame to 10 topics). Select your default tier below — the governor automatically batches subscriptions, opens new WS shards above capacity, and <strong>unsubscribes idle pairs</strong>.'],
    ['不同交易所对同一个币', '<strong>Precision &amp; Per-Coin Wallet Health Note:</strong> Exchanges define different lot steps and Perp contract multipliers (e.g., 1 OKX BTC Perp contract = 0.01 BTC). <strong>Important: Deposit &amp; Withdrawal status belongs to each Single Coin (e.g. BTC or USDT), NOT to a trading pair</strong> — toggle Deposit and Withdrawal independently per coin in <strong>[1. Per-Coin Exchange Wallet Matrix]</strong> below. Spot pairs (such as <code>BTC/USDT</code> or <code>ETH/BTC</code>) automatically validate <strong>both Base + Quote coins</strong>, while Perp contracts have no chain transfer and validate only <code>USDT</code> margin.'],
    ['核心配置页', '<strong>Layer 1 — Pair Whitelist &amp; Global Guardrails:</strong> Works hand-in-hand with <strong>[Strategy Management]</strong> below (<em>Layer 1 builds the highway &amp; speed limits &rarr; Layer 2 dispatches specific strategy bots onto it</em>). Govern which trading pairs are active (and subscribed over WebSocket), which accounts may touch each pair, hard per-pair order USD caps, and directional blocks (e.g., temporarily blocking buys/sells on an inventory-depleted venue). Disabling a pair here immediately halts all strategies on that pair and unsubscribes its market stream.'],
    ['策略机器人编排页', '<strong>Layer 2 — Strategy Bot Orchestration (6 Quant Archetypes):</strong> Once a pair is enabled in <strong>[Trading Pairs Rules]</strong>, create and stage concrete strategy instances here — supporting multiple isolated strategies on the same coin (e.g., <code>Binance BTC</code> running Triangular while <code>OKX BTC</code> runs Funding Carry), independent <strong>Shadow Paper &rarr; Canary Live ($250) &rarr; Production Live</strong> promotion, and distributed <code>arb-worker</code> lease placement. Overlapping limits enforce the <strong>stricter intersection</strong> (order USD &le; pair cap, net spread &ge; pair floor).'],
    ['为什么要用系统的跨所划转登记', '<strong>Why Use Protected Cross-Exchange Transfers?</strong> Spatial arbitrage eventually shifts USDT to Venue A and Coins to Venue B. Initiating transfers below: 1) Auto-selects the cheapest open blockchain on both venues (e.g., Arbitrum at $0.10 fee); 2) <strong>In-Flight NAV Protection:</strong> funds confirming on-chain remain counted in Protected Total NAV so withdrawals never false-trigger the Daily Drawdown Kill-Switch.'],
    ['什么是现货底仓保值对冲', '<strong>What Is Macro Spot Working-Inventory Hedging?</strong> Cross-exchange spatial arbitrage requires holding working BTC/ETH/SOL spot inventory ready to sell. Click <strong>[Sync 100% Base-Inventory Hedge]</strong> below to open matching 1x Perp shorts against your aggregate spot holdings — locking in USD principal value even if the crypto market drops 20%.'],
    ['为什么跑 500 个币对', '<strong>How ArbitrageOS Scales to 500+ Pairs &times; 100+ Strategies Inside Each Worker Node:</strong> Every <code>arb-worker</code> runs a decoupled <strong>Multi-Crate Rust Runtime</strong> with <strong>4 Isolated Planes + O(1) FNV-1a Inverted Symbol Index + Consistent-Hash Partitioned Shards + Latest-Tick Conflation Mailboxes + Per-Strategy <code>catch_unwind</code> Fault Sandboxes + Async Write-Behind WAL Batching</strong>.'],
    ['存储引擎由环境变量自动驱动', '<strong>Environment-Driven Persistence Engine:</strong> Database storage is determined exclusively by startup environment variables (supporting discrete <code>ARB_DB_DRIVER</code>, <code>ARB_DB_HOST</code>, <code>ARB_DB_PORT</code>, <code>ARB_DB_USER</code>, <code>ARB_DB_PASSWORD</code>, <code>ARB_DB_NAME</code> or full <code>ARB_DATABASE_URL</code>). When no database variables are set, it automatically degrades to local embedded <code>SQLite</code> (<code>data/arbitrage.db</code> WAL mode) with zero UI configuration needed.']
];

const STATIC_ATTR_EN = {
    '当前登录角色权限': 'Active RBAC Role',
    '点击配置独立后端 Control-API / Desk-API 地址': 'Click to configure separated Control-API / Desk-API endpoint',
    '按币种搜索 (如 BTC、ETH、SOL)...': 'Filter by pair (e.g. BTC, ETH, SOL)...',
    '搜索币对或交易所 (如 ETH、OKX)...': 'Search pair or exchange (e.g. ETH, OKX)...',
    '搜索单一币种或交易所，如 USDT、BTC、BINANCE...': 'Search single coin or exchange (e.g. USDT, BTC, BINANCE)...',
    '搜索币对或交易所，例如 BTC/USDT、ETH/BTC...': 'Search pair or exchange (e.g. BTC/USDT, ETH/BTC)...',
    '搜索币对或币种': 'Search pairs or assets',
    '搜索币对，例如 BTC 或 ARB...': 'Search pair (e.g. BTC or ARB)...',
    '搜索币对 (如 BTC、ARB、XRP)...': 'Search pair (e.g. BTC, ARB, XRP)...',
    '模拟盘无需填写': 'Leave blank in Paper mode',
    '仅欧易 OKX 需填写': 'Required for OKX only'
};

const STATIC_TEXT_EN = {
    '配置版本:': 'Config Ver:',
    '行情省流:': 'WS Saved:',
    '运行时间:': 'Uptime:',
    '实时连接正常': 'WS Connected',
    '当前模式: 模拟盘': 'Mode: Paper Sim',
    '行情源: 自动混合': 'Feed: Hybrid Auto',
    '当前身份: 超级管理员 (全部权限)': 'Role: SuperAdmin (Full Control)',
    '当前身份: 风控总监 (管风控红线)': 'Role: RiskOfficer (Risk Ceilings)',
    '当前身份: 交易操作员 (管币对/策略)': 'Role: QuantOperator (Pairs & Strategies)',
    '当前身份: 只读观察员 (仅可查看)': 'Role: Viewer (Read-Only)',
    '深色外观': 'Dark Mode',
    '浅色外观': 'Light Mode',
    '暂停自动下单': 'Pause Auto-Exec',
    '恢复自动下单': 'Resume Auto-Exec',
    '紧急停机': 'Kill Switch',
    '模拟演练工具 ▾': 'Sim Drills ▾',
    '收起演练工具 ▴': 'Hide Drills ▴',
    '去后台配币对与策略 →': 'Configure Pairs & Strategies →',
    '全局紧急风控停机已开启，系统已停止一切自动下单。': 'Emergency Circuit Breaker Active — All automated order submission halted.',
    '解除停机恢复运行': 'Reset Breaker & Resume',
    '模拟盘场景演练工具': 'Paper Mode Scenario Drills',
    '（仅在模拟盘下生效：一键触发套利机会、单边失败应急平仓或假差价风控拦截）': '(Paper Mode only: inject live arbitrage spreads, single-leg rollback drills, or fake-spread traps)',
    '模拟跨所搬砖 (ETH)': 'Inject Spatial Spread (ETH)',
    '模拟高费率吃息 (SOL)': 'Inject High Funding (SOL)',
    '模拟三角循环 (ETH/BTC)': 'Inject Triangular Cycle (ETH/BTC)',
    '模拟小所插针狙击 (SOL)': 'Inject Wick Snipe (SOL)',
    '测试单边失败自动平仓': 'Drill Single-Leg Rollback',
    '测试假差价陷阱拦截': 'Drill Fake-Spread Trap',
    '总资产净值（含跨所提币在途）': 'Total Protected NAV (Incl. In-Flight)',
    '在途保护': 'NAV Protected',
    '累计落袋净利润（已扣全部费用）': 'Cumulative Net Realized PnL (After Fees)',
    '实收净利': 'Net Realized',
    '交易胜率与盈亏比': 'Win Rate & Profit Factor',
    '成交质量': 'Fill Quality',
    '信号 50 毫秒存活率': '50ms Alpha Survival Rate',
    '手速优势': 'Latency Edge',
    '双边成功成交 / 异常自动平仓': 'Dual-Leg Fills / Auto-Unwinds',
    '执行可靠性': 'Execution SLA',
    '今日最大回撤 / 停机安全水位': 'Daily Max Drawdown / Kill-Switch Buffer',
    '水位安全': 'Buffer Safe',
    '累计净利润增长曲线 (USD)': 'Cumulative Net Realized PnL Curve (USD)',
    '运行中的套利策略看板': 'Active Arbitrage Strategy Instances',
    '管理策略 →': 'Manage Strategies →',
    '策略名称与覆盖币对': 'Strategy Instance & Symbols',
    '运行阶段': 'Lifecycle Stage',
    '成交 / 试跑': 'Fills / Shadow',
    '累计净盈亏': 'Net Realized PnL',
    '最新捕捉到的净赚钱套利信号': 'Latest Executable Net-Positive Arbitrage Signals',
    '查看全部机会与分类筛选 →': 'View All Signals & Filters →',
    '发现时间': 'Time',
    '套利类型': 'Archetype',
    '买卖执行路径': 'Execution Route',
    '买卖执行路径说明': 'Execution Route Summary',
    '毛差价': 'Gross Edge',
    '盘口毛差价': 'Gross Spread',
    '双边手续费': 'Est. Fees',
    '净赚比例': 'Net Edge',
    '扣费净赚比例': 'Net Edge (After Fees)',
    '建议本金': 'Notional',
    '投入本金': 'Notional',
    '预计净赚': 'Est. Net Profit',
    '预计落袋净赚': 'Expected Net Profit',
    '全部机会': 'All Signals',
    '跨所现货搬砖': 'Cross-CEX Spatial',
    '期现吃资金费': 'Funding Carry',
    '单所三角循环': 'Triangular Cycle',
    '插针脱钩狙击': 'Wick Dislocation',
    '6. 插针脱钩狙击': '6. Wick Sniper',
    '策略详解：这 6 种策略到底是怎么赚钱的？': 'Strategy Guide: How Each of the 6 Arbitrage Strategies Works',
    '一致性哈希策略分片数': 'Consistent-Hash Strategy Shards',
    'O(1) 倒排索引冗余扫描裁剪率': 'O(1) Inverted Index Scan Pruning',
    '拒绝全量轮询': 'Zero Full-Scan',
    '仅唤醒发生盘口变动的币对所属分片与策略': 'Wakes strictly the owning shard & bound strategies per dirty tick',
    '洪峰背压自动合并旧行情数': 'Burst Backpressure Conflated Ticks',
    '零队列积压': 'Zero Queue Lag',
    'ArbitrageOS v2.0 四大解耦运行平面健康监控': 'ArbitrageOS v2.0 4-Plane Decoupled Runtime Topology',
    '去后台扩缩分片与 500 币对压测 →': 'Resize Shards & Run 500-Pair Stress Benchmark →',
    '各一致性哈希 Worker 分片实时吞吐与合并监控': 'Partitioned Shard Worker Throughput & Conflation Telemetry',
    '分片编号': 'Shard ID',
    '分配币对': 'Assigned Pairs',
    '当前待扫脏币对': 'Pending Dirty',
    '已处理批次': 'Batches',
    '自动合并旧Tick': 'Conflated Ticks',
    '单批耗时 (当前/峰值)': 'Batch Latency (Last/Max)',
    '单策略故障隔离沙箱 (catch_unwind) 与微秒耗时看门狗': 'Per-Strategy Fault Sandbox (catch_unwind) & Microsecond Watchdog',
    '策略引擎沙箱': 'Strategy Sandbox',
    '健康状态': 'Sandbox Status',
    '累计计算': 'Evals',
    '拦截崩溃': 'Panics Caught',
    '耗时 (当前 / 峰值)': 'Eval Time (Last / Max)',
    '一、在线弹性调整策略计算分片数（零停机热重分片）': '1. Online Hot-Resize Strategy Worker Shards (Zero-Downtime Repartition)',
    '策略 Worker 一致性哈希分片核数 (1 ~ 32)': 'Consistent-Hash Worker Shard Count (1 ~ 32)',
    '2 个分片（轻量双核云服务器）': '2 Shards (2-vCPU Light Cloud VM)',
    '4 个分片（标准 4~8 核推荐）': '4 Shards (Recommended 4-8 Core Standard)',
    '8 个分片（高频 150~300 币对）': '8 Shards (High-Freq 150-300 Pairs)',
    '12 个分片（重度 300~500 币对）': '12 Shards (Heavy 300-500 Pairs)',
    '16 个分片（机构级专用裸金属）': '16 Shards (Dedicated Bare-Metal Server)',
    '按基础币种哈希路由，保证同一币种与三角环路落入同一分片，无跨线程锁竞争。': 'FNV-1a base-asset hashing routes same-asset & triangular legs to one shard with zero cross-shard lock contention.',
    '异步落盘与前端零锁广播状态': 'Async Write-Behind WAL & RCU Zero-Lock UI Broadcast',
    '立即在线热重分片': 'Hot-Resize Shards Now',
    '二、高并发极限压测实验室（实测多币对 × 多策略洪峰吞吐）': '2. High-Concurrency Stress Lab (Benchmark Multi-Pair × Multi-Strategy Bursts)',
    '模拟同时监控币对数': 'Simulated Active Trading Pairs',
    '并发运行策略实例数': 'Concurrent Strategy Instances',
    '压测分片核数': 'Benchmark Worker Shards',
    '突发注入行情洪峰条数': 'Injected Burst Market Ticks',
    '一键运行 500 币对 × 60 策略洪峰压测': 'Run 500-Pair × 60-Strategy Burst Benchmark',
    '三、单策略故障隔离沙箱 (catch_unwind) 与微秒级 SLA 看门狗': '3. Per-Strategy Panic Sandbox (std::panic::catch_unwind) & Microsecond SLA Watchdog',
    '任一策略就算发生代码崩溃 (Panic) 或卡死，也会被瞬间单独隔离，绝不连累其他策略和主程序！': 'If any strategy panics or breaches its latency budget, it is instantly quarantined alone — zero crash impact on sibling strategies!',
    '策略沙箱 ID': 'Sandbox ID',
    '策略引擎名称': 'Strategy Engine',
    '运行状态': 'Health Status',
    '累计安全执行': 'Safe Evals',
    '捕获崩溃次数': 'Panics Caught',
    '超时告警': 'SLA Breaches',
    '单次耗时 (当前 / 峰值 / 预算)': 'Latency (Last / Max / SLA)',
    '最近异常信息': 'Last Caught Fault',
    '容灾演练与操作': 'Fault Drill & Recovery',
    '四、各一致性哈希 Worker 分片信箱负载与最新行情合并明细': '4. Partitioned Shard Conflation Mailboxes & Queue Backpressure',
    '分片 ID': 'Shard ID',
    '负责币对数': 'Owned Pairs',
    '当前待处理队列': 'Pending Dirty',
    '累计排空批次': 'Drained Batches',
    '累计评估行情': 'Evaluated Ticks',
    '自动合并丢弃过时旧行情': 'Coalesced Stale Ticks',
    '最近单批耗时': 'Last Batch µs',
    '历史峰值耗时': 'Peak Batch µs',
    '模拟触发一条差价信号': 'Inject Spatial Signal',
    '永续合约资金费率与年化收益排行': 'Perpetual Funding Rate & Annualized Yield Leaderboard',
    '年化 > 25% 自动高亮提示期现吃息机会': 'Auto-highlights Cash & Carry opportunities > 25% APR',
    '模拟高费率行情 (SOL)': 'Simulate High Funding (SOL)',
    '币对列表': 'Trading pairs',
    '同步状态': 'Sync status',
    '全部同步': 'Sync all',
    '全部计价币': 'All quotes',
    '全部上架币对': 'All listings',
    '至少 2 家上架': '2+ exchanges',
    '至少 3 家上架': '3+ exchanges',
    '可运行策略': 'Strategies',
    '现货币对': 'Spot',
    '永续币对': 'Perps',
    '币种数': 'Assets',
    '同步范围 / 数据源': 'Coverage / source',
    '最近同步': 'Last sync',
    '交易币对': 'Trading Pair',
    '交易所': 'Exchange',
    '单次资金费率': 'Funding Rate',
    '折合年化收益 (APR)': 'Implied Annual Yield (APR)',
    '合约标记价格': 'Mark Price',
    '数据源': 'Feed Source',
    '各交易所实时买卖盘口对比': 'Live Multi-Exchange Spot & Perp Orderbook Matrix',
    '全部市场': 'All Markets',
    '仅看现货': 'Spot Only',
    '仅看永续合约': 'Perp Only',
    '市场类型': 'Instrument',
    '买一价 (Bid)': 'Best Bid',
    '卖一价 (Ask)': 'Best Ask',
    '盘口内点差': 'Book Spread',
    '买盘前档挂单额': 'Top Bid Depth',
    '卖盘前档挂单额': 'Top Ask Depth',
    '当前活跃订阅行情流': 'Active Subscribed Streams',
    '按需订阅': 'On-Demand',
    '仅订阅已启用币对与策略所需的盘口': 'Subscribes strictly to enabled pairs & active strategies',
    '已自动退订闲置频道': 'Auto-Pruned Idle Topics',
    '零浪费': 'Zero Waste',
    '后台停用币对后立即自动释放连接': 'Immediately frees WS streams when a pair is disabled',
    '已为服务器节省流量带宽': 'Server Bandwidth Saved',
    '省流加速': 'Bandwidth Saved',
    'WebSocket 连接池分片负载明细': 'WebSocket Connection Shard Pool & Load Topology',
    '去后台调整盘口深度档位 →': 'Configure Depth Tiers →',
    '连接分片编号': 'Shard ID',
    '所属交易所': 'Exchange',
    '连接负载占比': 'Shard Load',
    '已承载频道 / 单连接上限': 'Streams / Shard Cap',
    '预估实时带宽': 'Est. Bandwidth',
    '当前承载频道示例': 'Sample Active Channels',
    '当前持仓中的期现对冲仓位': 'Open Delta-Neutral Cash & Carry Positions',
    '模拟新建一笔期现仓位': 'Open Demo Carry Position',
    '模拟结算一次资金费利息': 'Settle 8h Funding Cycle',
    '交易所 / 币对': 'Venue / Pair',
    '状态': 'Status',
    '持仓规模': 'Position Size',
    '杠杆 / 保证金率': 'Lev / Margin',
    '距强平安全距离': 'Dist. to Liq',
    'ADL 队列灯': 'ADL Queue',
    '回本天数': 'Breakeven',
    '当前年化': 'Current APR',
    '已收利息': 'Accrued Funding',
    '总净利': 'Net PnL',
    '操作': 'Actions',
    '历史成交与异常自动平仓对账单': 'Historical Execution & Auto-Rollback Blotter',
    '全部记录': 'All Trades',
    '双边成功成交': 'Dual-Leg Filled',
    '单边失败已自动平仓': 'Auto-Unwound',
    '导出 Excel / CSV 对账单': 'Export CSV Blotter',
    '成交时间': 'Timestamp',
    '策略类型': 'Archetype',
    '执行结果': 'Status',
    '交易路径详情': 'Execution Summary',
    '成交本金': 'Notional',
    '实际落袋净盈亏': 'Realized Net PnL',
    '执行耗时': 'Latency',
    '零散碎币余额归集（满 $5 可一键换回 USDT）': 'Residual Coin Dust Sweeper (>= $5 Sweepable to USDT)',
    '一键把碎币换成 USDT': 'Sweep Dust to USDT',
    '币种': 'Asset',
    '碎币数量': 'Dust Qty',
    '折合美元': 'Est. USD',
    '归集状态': 'Sweep Status',
    '自动识别的单所三角套利闭环': 'Auto-Discovered Single-Venue Triangular Cycles',
    '闭环编号': 'Cycle ID',
    '计价本金': 'Quote Asset',
    '第 1 步换币': 'Leg 1',
    '第 2 步过渡': 'Leg 2 (Cross)',
    '第 3 步回本金': 'Leg 3 (Exit)',
    '收益与成本构成账单（每一分钱怎么赚、怎么扣的一目了然）': 'PnL Waterfall Attribution (Gross Alpha vs. Execution Costs)',
    '多维净利润贡献榜': 'Multi-Dimensional Net PnL Attribution',
    '全部维度': 'All Dimensions',
    '按策略': 'By Strategy',
    '按币对': 'By Pair',
    '按交易所': 'By Exchange',
    '统计维度': 'Dimension',
    '名称': 'Name',
    '累计净盈亏 (USD)': 'Net Realized PnL (USD)',
    '信号 50 毫秒 / 150 毫秒后差价存活率实测': '50ms / 150ms Post-Signal Spread Decay Benchmarks',
    '套利路径': 'Route Key',
    '发现时净利': 'Initial Edge',
    '50ms 后残余': 'After 50ms',
    '150ms 后残余': 'After 150ms',
    '实测评估': 'Verdict',
    '极端行情三大自动保护盾（全天候防假差价陷阱、稳定币脱锚与单所故障）': 'Active Black-Swan Defense Shields (24/7 Fake-Spread, Depeg & Venue Fault Guards)',
    '风控自动拦截拒单记录': 'Automated Pre-Trade Risk Rejections',
    '测试触发一次假差价拦截': 'Test Fake-Spread Rejection',
    '拦截时间': 'Timestamp',
    '涉及路径': 'Route Key',
    '拦截原因说明': 'Rejection Reason',
    '系统安全通知与告警历史': 'Security & Risk Alert Feed',
    '全部标为已读': 'Acknowledge All',
    '时间': 'Time',
    '级别': 'Severity',
    '事件标题': 'Alert Title',
    '详细说明': 'Details',
    '第 1 步': 'Step 1',
    '连接交易所': 'Connect an exchange',
    '配置账户和 API 密钥，核对访问结果和手续费。': 'Set up an account and API keys, then check access and fees.',
    '交易所账户与密钥 →': 'Exchange accounts & keys →',
    '第 2 步': 'Step 2',
    '选择币对': 'Choose trading pairs',
    '指定每个币对可用的交易所账户、交易方向和单笔上限。': 'Select the accounts, trade directions and order limit for each pair.',
    '币对白名单 →': 'Pair permissions →',
    '第 3 步': 'Step 3',
    '配置策略': 'Set up a strategy',
    '选择策略和运行模式，核对参数后再启动。': 'Choose a strategy and mode, then review the settings before starting.',
    '策略列表 →': 'Strategy list →',
    '全部交易所': 'All Exchanges',
    '仅看 Binance (币安)': 'Binance Only',
    '仅看 OKX (欧易)': 'OKX Only',
    '仅看 Bybit': 'Bybit Only',
    '仅看 AstralX': 'AstralX Only',
    '仅看 Hotcoin (热币)': 'Hotcoin Only',
    '+ 新增账户': '+ Add account',
    '账户与密钥': 'Accounts & keys',
    '账户名称': 'Account',
    '手续费率': 'Fees',
    '网络测速': 'Network',
    '服务器时区': 'Server time zone',
    '行情状态': 'Feeds',
    '筛选交易所': 'Filter exchanges',
    '账户标识': 'Account ID',
    '账户名称 / 交易所': 'Label / Exchange',
    '当前环境': 'Environment',
    '密钥配置': 'Key setup',
    '密钥访问': 'Key access',
    '账户模式': 'Margin Mode',
    '手续费优惠说明': 'Fee Tier & Token Discount',
    '现货手续费 (挂单/吃单)': 'Spot Fee (Maker/Taker)',
    '合约吃单费': 'Perp Taker Fee',
    '推荐地区': 'Recommended Region',
    '网络与时间同步': 'Health & Clock Sync',
    '第一步：选择全局默认盘口行情深度（点击卡片选择）': 'Step 1: Select Global Default Orderbook Depth Tier (Click Card to Select)',
    '1. 一档买一卖一极速行情 (BBO)': '1. Top-of-Book Best Bid/Offer (BBO)',
    '延迟最低 · 最省流量': 'Lowest Latency · Ultra-Light',
    '只接收最优买一价和卖一价。无需任何交易所高阶 L2 权限，适合 BTC、ETH 等盘口极厚的主流币小额快速套利。': 'Streams best bid & ask only. Requires zero VIP L2 permissions; ideal for ultra-fast BTC & ETH execution.',
    '2. 5 档买卖盘口深度 (L2-5档)': '2. 5-Level Orderbook Depth (L2 Top-5)',
    '日常默认推荐': 'Recommended Default',
    '所有交易所均免费开放。系统会综合前 5 档挂单数量计算真实成交均价，防止买一量不够导致滑点亏钱。': 'Free across all venues. Sweeps 5 book levels to compute true VWAP fill prices and prevent top-level slippage.',
    '3. 20 档买卖盘口深度 (L2-20档)': '3. 20-Level Orderbook Depth (L2 Top-20)',
    '山寨币 / 中大额推荐': 'Best for Altcoins & Larger Size',
    '适合挂单较薄的山寨币（如 ARB、XRP、DOGE）或单笔金额较大的订单，精准测算吃单深度。': 'Ideal for thinner altcoin books (ARB, XRP, DOGE) or larger ticket sizes requiring deep VWAP sweep protection.',
    '4. 50 档本地增量订单簿 (L2-50档)': '4. 50-Level Incremental Orderbook (L2-50)',
    '大资金专线模式': 'Institutional Colocation Mode',
    '在本地内存实时拼接 50 档深度并校验丢包序号（丢包自动重连校准），带宽消耗较高，适合云服务器专线环境。': 'Maintains local 50-level delta orderbooks with sequence gap validation & auto-resync; suited for dedicated cloud servers.',
    '行情推送速度': 'WebSocket Push Frequency',
    '实时极速推送 (有变动立即推送)': 'Real-Time Tick-by-Tick (Immediate)',
    '每 100 毫秒推送一次 (标准推荐)': 'Every 100ms (Balanced Default)',
    '每 1 秒推送一次 (低配服务器省流模式)': 'Every 1000ms (Low-Bandwidth Mode)',
    '100毫秒兼顾低延迟与 CPU 占用，适合绝大多数套利场景。': '100ms balances sub-frame responsiveness with low CPU overhead across multi-pair feeds.',
    '单条连接最多订阅频道数': 'Max Channels per WS Shard',
    '超过此数量时，系统会自动新建第 2、第 3 条连接分摊压力，防止被交易所断开。': 'Automatically spawns additional WS connection shards above this cap to avoid exchange disconnects.',
    '每次发送订阅指令包含几个币对': 'Topics per SUBSCRIBE Batch Frame',
    '建议保持 10（Bybit 官方规定单次订阅请求不能超过 10 个）。': 'Keep at 10 (enforces Bybit V5 max 10 args per subscription control frame).',
    '保存行情订阅设置': 'Save Subscription Settings',
    '当前系统实际正在订阅的交易所频道清单（未启用的币对已自动退订）': 'Active Native Exchange Subscription Channels (Disabled Pairs Auto-Unsubscribed)',
    '币对': 'Trading Pair',
    '现货/合约': 'Instrument',
    '采用的深度档位': 'Active Depth Tier',
    '实际发送给交易所的频道名': 'Native Exchange WS Channel',
    '一、各交易所单币种钱包充提状态管理（按单一币种独立控制「充币」与「提币」）': '1. Per-Coin Exchange Wallet Matrix (Independent Deposit & Withdrawal Control per Single Coin)',
    '二、交易币对下单精度与合约面值规则表（现货联动 Base + Quote 双币状态 · 永续合约免链上充提）': '2. Trading Pair Order Precision & Multiplier Specs (Spot Links Base + Quote Coins · Perp Exempt from Chain Transfer)',
    '全部充提状态': 'All Wallet States',
    '仅看充币或提币暂停': 'Suspended Deposit/Withdraw Only',
    '重置筛选': 'Reset Filter',
    '单一币种': 'Single Coin',
    '币种用途角色': 'Coin Role',
    '当前开放公链网络': 'Open Chain Networks',
    '充币状态 (Deposit)': 'Deposit Status',
    '提币状态 (Withdraw)': 'Withdrawal Status',
    '整币快捷操作': 'Quick Action',
    '全部市场类型': 'All Instruments',
    '仅看现货 (Spot)': 'Spot Only',
    '仅看永续合约 (Perp)': 'Perp Futures Only',
    '交易币对 (基础币 / 计价币)': 'Trading Pair (Base / Quote)',
    '关联币种充提状态（双币明细）': 'Linked Coin Wallet Status (Base + Quote)',
    '从交易所官网同步最新精度规则': 'Sync Live Exchange Precision Specs',
    '最小价格变动': 'Price Tick',
    '最小数量单位': 'Lot Step',
    '每张合约面值': 'Contract Multiplier',
    '最低下单金额': 'Min Notional',
    '资金费结算间隔': 'Funding Interval',
    '充币/提币状态': 'Wallet Status',
    '全部状态': 'All Statuses',
    '仅看已启用': 'Enabled Only',
    '仅看已停用': 'Disabled Only',
    '+ 新增套利币对': '+ Add Pair Rule',
    '启用开关': 'Active Toggle',
    '分类': 'Category',
    '允许套利的现货账户': 'Allowed Spot Accounts',
    '允许套利的合约账户': 'Allowed Perp Accounts',
    '采用行情深度': 'Depth Tier',
    '最低净利要求': 'Min Net Edge',
    '单笔金额上限': 'Max Order USD',
    '禁止交易方向': 'Blocked Directions',
    '当前已配置的策略列表': 'Configured Strategy Instances',
    '新策略建议先「模拟试跑」，确认赚钱后再切「正式运行」': 'Start new strategies in Shadow Paper mode before promoting to Production Live',
    'ⓘ 策略详解说明': 'ⓘ Strategy Guide',
    '+ 从模板添加策略': '+ Add from Preset',
    '策略名称': 'Strategy Instance',
    '当前运行阶段': 'Lifecycle Stage',
    '监控套利币对': 'Assigned Pairs',
    '单笔下单额': 'Order Size',
    '信号存活率': '50ms Survival',
    '策略模拟回测（测算在您的网络延迟和手续费下能否赚钱）': 'Latency-Aware Event Backtester (Simulate RTT Decay & Fee Schedule)',
    '测试交易币对': 'Target Trading Pair',
    '选择策略交易方式': 'Strategy Execution Mode',
    '跨所双边同时吃单 (速度快，付双边吃单手续费)': 'Cross-CEX Taker-Taker (Fastest IOC, Dual Taker Fees)',
    '一所先挂单、成交后另一所对冲 (省手续费/享返佣)': 'Cross-CEX Maker-Taker (Passive Maker Rebate + IOC Hedge)',
    '服务器到交易所网络延迟 (毫秒)': 'Server-to-Exchange RTT Latency (ms)',
    '东京/香港/新加坡云服务器一般为 5~25 毫秒。': 'Tokyo / HK / Singapore cloud instances typically measure 5~25 ms.',
    '最低净利润门槛 (bps，万分之几)': 'Min Net Profit Threshold (bps)',
    '4 bps = 万分之 4 (0.04%) 净利润。': '4 bps = 0.04% net edge after all fees.',
    '单边交易手续费 (bps)': 'Single-Leg Fee Rate (bps)',
    '7.5 bps = 0.075%（如币安使用 BNB 抵扣后的现货吃单费率）。': '7.5 bps = 0.075% (e.g., Binance Spot Taker with BNB discount).',
    '模拟回放行情次数': 'Replay Tick Sample Count',
    '开始运行回测': 'Run Simulation Backtest',
    '点击上方【开始运行回测】查看成交笔数、因网络延迟错失的订单数、胜率与预计净收益。': 'Click [Run Simulation Backtest] above to inspect executed trades, latency-missed signals, win rate, and net PnL.',
    '发起跨交易所资金调拨': 'Initiate Protected Cross-Exchange Capital Transfer',
    '从哪个交易所转出': 'Source Exchange',
    '转入到哪个交易所': 'Destination Exchange',
    '划转币种': 'Transfer Asset',
    '划转数量': 'Amount',
    '系统将自动匹配双端开放且手续费最低的转账网络。': 'Automatically routes via the lowest-fee open blockchain across both exchanges.',
    '提交跨所资金划转': 'Submit Protected Transfer',
    '跨所划转在途记录与账户余额核对': 'In-Flight Cross-Chain Transfers & Ledger Reconciliation',
    '核对本地账本与交易所余额是否一致': 'Reconcile Exchange Balances',
    '单号': 'Tx ID',
    '币种与区块链网络': 'Asset & Chain',
    '划转方向': 'Direction',
    '转出数量': 'Gross Amount',
    '链上提币费': 'Chain Fee',
    '实际到账数量': 'Net Arrival',
    '当前状态': 'Status',
    '各币种现货库存与合约保值空单覆盖表': 'Aggregate Spot Working Inventory & 1x Perp Short Hedge Coverage',
    '一键开启 100% 底仓保值对冲': 'Sync 100% Base-Inventory Hedge',
    '关闭底仓对冲': 'Close Macro Hedge',
    '全部交易所现货总库存': 'Total Spot Inventory',
    '已开立保值合约空单': 'Macro Perp Short Qty',
    '未对冲风险敞口 ($)': 'Unhedged Beta ($)',
    '保值覆盖率': 'Hedge Coverage',
    '一、日常交易风控限额（交易员可在最高红线范围内调整）': '1. Operational Risk Limits (Adjustable by QuantOperator within Master Ceilings)',
    '单笔订单最大金额 (USD)': 'Max Single-Order Notional (USD)',
    '超过此金额的套利单会被自动拦截。': 'Orders exceeding this notional are blocked pre-trade.',
    '合约总持仓金额上限 (USD)': 'Max Total Exposure Notional (USD)',
    '所有期现对冲仓位加起来不能超过此金额。': 'Aggregate hedged derivatives exposure cap.',
    '每日最大亏损自动停机线 (USD)': 'Daily Max Drawdown Kill-Switch (USD)',
    '当日累计回撤达到该金额时，系统立即自动熔断停机保护本金。': 'Automatically trips global circuit breaker if intraday drawdown hits this threshold.',
    '行情过期超时限制 (毫秒)': 'Max Orderbook Staleness (ms)',
    '若某交易所超过 8 秒没推新价格，禁止在该所下单。': 'Blocks execution on any venue whose WebSocket book is older than this threshold.',
    '连续下单失败自动停机次数': 'Max Consecutive Leg Failures',
    '连续出现单边拒单达到此次数立即停机排查。': 'Trips circuit breaker after N consecutive rejected legs.',
    '同一路径重复下单间隔 (毫秒)': 'Per-Route Cooldown (ms)',
    '防止在同一毫秒对同一盘口重复发单。': 'Prevents duplicate firing on the same orderbook snapshot.',
    '保存日常风控设置': 'Save Operational Risk Limits',
    '二、风控总监最高安全红线与黑天鹅保护（仅「风控总监 / 超级管理员」可修改）': '2. RiskOfficer Master Ceilings & Black-Swan Guards (RiskOfficer / SuperAdmin Only)',
    '临时隔离/恢复 Bybit 交易所': 'Toggle Bybit Fault Isolation',
    '临时隔离/恢复 AstralX 交易所': 'Toggle AstralX Fault Isolation',
    '临时隔离/恢复 Hotcoin 交易所': 'Toggle Hotcoin Fault Isolation',
    '禁止 Binance买 → AstralX卖': 'Block Buy Binance → Sell AstralX',
    '禁止 AstralX买 → Binance卖': 'Block Buy AstralX → Sell Binance',
    '禁止 OKX买 → AstralX卖': 'Block Buy OKX → Sell AstralX',
    '禁止 AstralX买 → OKX卖': 'Block Buy AstralX → Sell OKX',
    '禁止 Bybit买 → AstralX卖': 'Block Buy Bybit → Sell AstralX',
    '禁止 AstralX买 → Bybit卖': 'Block Buy AstralX → Sell Bybit',
    '禁止 Binance买 → Hotcoin卖': 'Block Buy Binance → Sell Hotcoin',
    '禁止 Hotcoin买 → Binance卖': 'Block Buy Hotcoin → Sell Binance',
    '禁止 OKX买 → Hotcoin卖': 'Block Buy OKX → Sell Hotcoin',
    '禁止 Hotcoin买 → OKX卖': 'Block Buy Hotcoin → Sell OKX',
    '禁止 Bybit买 → Hotcoin卖': 'Block Buy Bybit → Sell Hotcoin',
    '禁止 Hotcoin买 → Bybit卖': 'Block Buy Hotcoin → Sell Bybit',
    '禁止 Binance买 → Hyperliquid卖': 'Block Buy Binance → Sell Hyperliquid',
    '禁止 Hyperliquid买 → Binance卖': 'Block Buy Hyperliquid → Sell Binance',
    '禁止 OKX买 → Hyperliquid卖': 'Block Buy OKX → Sell Hyperliquid',
    '禁止 Hyperliquid买 → OKX卖': 'Block Buy Hyperliquid → Sell OKX',
    '禁止 Bybit买 → Hyperliquid卖': 'Block Buy Bybit → Sell Hyperliquid',
    '禁止 Hyperliquid买 → Bybit卖': 'Block Buy Hyperliquid → Sell Bybit',
    '临时隔离/恢复 Hyperliquid': 'Toggle Hyperliquid Fault Isolation',
    '账户英文标识 ID (如 bn-main, hotcoin-main)': 'Account Identifier (e.g., bn-main, hotcoin-main)',
    '账户英文标识 ID (如 bn-main, astralx-main)': 'Account Identifier (e.g., bn-main, astralx-main)',
    '单笔金额绝对上限红线 ($)': 'Hard Order Notional Ceiling ($)',
    '交易操作员在上方填写的单笔金额绝不能超过此红线。': 'QuantOperators receive HTTP 403 if operational limits exceed this hard ceiling.',
    '总持仓绝对上限红线 ($)': 'Hard Total Exposure Ceiling ($)',
    '单日亏损绝对红线 ($)': 'Hard Daily Drawdown Ceiling ($)',
    '异常假差价拦截上限 (bps)': 'Fake-Spread Trap Ceiling (bps)',
    '150 bps = 1.5%。跨所现货差价超过 1.5% 通常是某所暂停充提导致的假差价，自动拒单防被套。': '150 bps = 1.50%. Rejects suspicious cross-venue spreads caused by suspended wallets.',
    '稳定币脱锚停机线 (bps)': 'Stablecoin Depeg Breaker (bps)',
    'USDC/FDUSD 偏离 1 美元超过 0.35% 时立即停止交易。': 'Halts trading immediately if USDC/USDT or FDUSD/USDT deviates > 0.35% from $1.00.',
    '极端插针波动保护阈值 (bps/秒)': 'Flash-Volatility Toxicity Guard (bps/s)',
    '行情每秒剧烈跳动超限时自动暂停挂单。': 'Pauses entry during extreme flash-crash tick velocity.',
    '保存最高安全红线': 'Save Master Risk Ceilings',
    '飞书 / Telegram / Slack 机器人告警通知配置': 'Feishu / Telegram / Slack Webhook Alert Channels',
    '发送一条测试通知': 'Send Test Webhook',
    '飞书 (Feishu / Lark) 群机器人 Webhook 地址': 'Feishu / Lark Bot Webhook URL',
    'Slack 频道 Webhook 地址': 'Slack Incoming Webhook URL',
    'Telegram 机器人 Token': 'Telegram Bot Token',
    'Telegram 接收消息 Chat ID': 'Telegram Target Chat ID',
    '发生单边失败自动回滚时通知我': 'Notify on single-leg failure & emergency rollback',
    '触发风控熔断停机时紧急通知我': 'Notify on global risk circuit breaker trip',
    '跨所余额严重失衡需要划转时提醒我': 'Notify when cross-exchange inventory skew requires rebalancing',
    '保存通知设置': 'Save Alert Settings',
    '四级岗位权限对照说明表': '4-Tier Enterprise RBAC Permission Matrix',
    '角色名称': 'RBAC Role',
    '适用人员': 'Target Persona',
    '查看实时行情与报表': 'View Desk & Analytics',
    '配置套利币对与策略参数': 'Configure Pairs & Strategies',
    '修改最高风控红线': 'Modify Master Risk Ceilings',
    '添加/修改交易所 API 私钥': 'Manage AES-256 API Keys',
    '系统负责人 / 老板': 'Desk Principal / System Owner',
    '独立风控专员': 'Independent Risk Manager',
    '日常盯盘交易员': 'Execution Quant / Trader',
    '财务对账 / 股东查看': 'Finance / External Auditor',
    '✓ 允许': '✓ Allowed',
    '✓ 允许 (受红线约束)': '✓ Allowed (Ceiling-Bounded)',
    '✕ 禁止': '✕ Denied',
    '✕ 禁止突破红线': '✕ Denied (HTTP 403)',
    '✕ 禁止任何修改': '✕ Read-Only',
    '系统内置后台账号列表': 'Provisioned Operator Accounts',
    '登录账号': 'Username',
    '姓名 / 岗位': 'Display Name',
    '所属角色': 'Assigned Role',
    '账号状态': 'Status',
    '配置修改历史备份（改错参数可随时点「恢复此版本」一键还原）': 'Configuration Version Snapshots (1-Click Point-in-Time Rollback)',
    '恢复出厂默认配置': 'Reset Factory Defaults',
    '版本号': 'Version',
    '保存时间': 'Timestamp',
    '修改人': 'Actor',
    '修改内容说明': 'Change Summary',
    '后台操作审计日志（记录每一次后台操作行为）': 'Immutable Admin Audit Trail',
    '操作人': 'Actor',
    '配置版本': 'Config Ver',
    '所属菜单': 'Category',
    '操作动作': 'Action',
    '详细变更记录': 'Audit Summary',
    '编辑套利币对规则': 'Edit Trading Pair Routing Rule',
    '✕ 关闭': '✕ Close',
    '取消': 'Cancel',
    '保存币对规则': 'Save Pair Rule',
    '配置交易所账户': 'Configure Exchange Account',
    '保存账户设置': 'Save Account',
    '编辑套利策略参数': 'Edit Strategy Instance Parameters',
    '新建自定义套利策略': 'Create Custom Arbitrage Strategy',
    '支持「A交易所BTC跑A策略、B交易所BTC跑B策略」三维账户级隔离；新策略建议先「模拟试跑」': 'Supports 3D (Exchange Account × Pair × Strategy) isolation (e.g. Binance BTC -> Strategy A, OKX BTC -> Strategy B)',
    '从模板添加': 'From Presets',
    '+ 新建自定义策略': '+ New Custom Strategy',
    '绑定交易所账户': 'Bound Accounts',
    '策略模型类型 (6 大量化套利模型)': 'Strategy Archetype (6 Quant Models)',
    '1. 跨所现货极速搬砖 (双边吃单 IOC)': '1. Cross-CEX Spatial Taker-Taker (Dual IOC)',
    '2. 跨所主从挂单搬砖 (Maker-Taker 省手续费)': '2. Cross-CEX Lead-Lag Maker-Taker',
    '3. 期现套利吃资金费率 (单所现货+永续对冲)': '3. Derivatives Funding Carry (Single-CEX Spot+Perp)',
    '4. 单所三币种循环套利 (单所内闭环换币)': '4. Single-Exchange Triangular Cycle',
    '5. 平衡跨所仓位与刷 VIP 等级': '5. VIP Volume Farming & Inventory Rebalancer',
    '6. 主从盘异常插针与价格脱钩狙击': '6. Dual-Anchor Flash-Wick & Dislocation Sniper',
    '分配策略资金上限 (USD)': 'Allocated Capital Limit (USD)',
    '该策略绑定的交易所账户（直接勾选 — 只在勾选的账户上执行，可实现 A所BTC跑A策略、B所BTC跑B策略）：': 'Bound Exchange Accounts (executes ONLY on checked accounts — e.g. Exchange A BTC -> Strategy A, Exchange B BTC -> Strategy B):',
    '单所策略（期现吃息、单所三角）可只勾选 1 个交易所账户；跨所搬砖与插针狙击请勾选至少 2 个不同交易所账户。': 'Single-venue strategies (Funding Carry, Triangular) allow 1+ account; Cross-CEX strategies require 2+ accounts across different exchanges.',
    'ⓘ 查看该策略说明': 'ⓘ View Strategy Guide',
    '保存策略配置': 'Save Strategy',
    '策略详解：这 5 种策略到底是怎么赚钱的？': 'Strategy Guide: How Each of the 5 Arbitrage Strategies Works',
    '1. 跨所现货搬砖': '1. Cross-CEX Taker',
    '2. 跨所挂单搬砖': '2. Maker-Taker Rebate',
    '3. 期现套利吃利息': '3. Funding Carry',
    '4. 单所三角套利': '4. Triangular Cycle',
    '5. 平衡仓位与刷VIP': '5. Rebalance & VIP',
    '看明白了，关闭': 'Got It, Close',
    // v3.0 Distributed Worker Fleet & Strategy Scheduler static strings
    '在线 arb-worker 交易节点': 'Online arb-worker Execution Nodes',
    '自动心跳上报': 'Auto Heartbeat',
    '防脑裂租约锁与自动漂移': 'Split-Brain Fencing Lease & Auto-Failover',
    '自动故障转移已开启': 'Auto-Failover Enabled',
    '自动故障转移已关闭': 'Auto-Failover Disabled',
    '单调递增 Lease Epoch 杜绝断网双节点重复发单': 'Monotonic Lease Epoch mathematically prevents duplicate orders during partitions',
    '跨节点全局敞口配额使用': 'Cluster-Wide Sliced Exposure Quota Usage',
    '额度动态切分': 'Dynamic Quota Slicing',
    '各机房 arb-worker 执行节点实时心跳、交易所网络延迟与承载策略': 'Multi-Region arb-worker Nodes: Heartbeats, Exchange RTTs & Leased Strategies',
    '去管理后台分配策略到节点 →': 'Schedule Strategies onto Workers →',
    '执行节点 ID / 机房': 'Worker Node ID / Region',
    '状态': 'Status',
    '防脑裂租约代次': 'Fencing Epoch',
    '各交易所实测 RTT 延迟': 'Measured Exchange RTTs',
    'CPU / 分片核': 'CPU / Shards',
    '分摊敞口配额': 'Sliced Exposure Cap',
    '当前承载策略实例': 'Leased Strategy Instances',
    '成交 / 净盈亏': 'Fills / Net PnL',
    '最近节点故障自动漂移与策略热迁移记录': 'Recent Dead-Node Auto-Failover & Live Strategy Migration Trail',
    '发生时间': 'Timestamp',
    '原执行节点 → 新接管节点': 'Source Worker → Target Worker',
    '新租约代次': 'New Fencing Epoch',
    '迁移触发原因': 'Trigger Reason',
    '一、已注册在线 arb-worker 交易执行节点集群': '1. Registered Autonomous arb-worker Execution Fleet',
    '开启节点宕机自动故障漂移 (Auto-Failover · 10s 租约锁)': 'Enable Dead-Node Auto-Failover (10s Fencing Lease TTL)',
    '节点 ID / 所在机房': 'Worker ID / Region & Zone',
    '监听地址': 'Endpoint',
    '节点状态': 'Node Status',
    '租约代次': 'Lease Epoch',
    '交易所实测 RTT 延迟': 'Measured Exchange RTT Probes',
    'CPU / 内存 / 分片': 'CPU / RAM / Shards',
    '动态切分敞口上限': 'Sliced Exposure Quota',
    '已分配策略数': 'Leased Strategies',
    '节点运维与容灾演练': 'Maintenance Drain & Failover Drill',
    '二、策略 → 执行节点可视化分配与热迁移调度表': '2. Strategy → Worker Placement & Live Migration Matrix',
    '可指定任意策略固定跑在某台机器上，或交由系统按「离目标交易所延迟最低 / 负载最轻」自动分配': 'Pin any strategy to a specific host or auto-schedule via Lowest Exchange RTT Affinity / Least-Loaded balancing',
    '主亲和交易所': 'Primary Venue Affinity',
    '当前运行节点': 'Active Leased Worker',
    '防脑裂租约 Epoch': 'Fencing Lease Epoch',
    '选择分配调度策略': 'Placement Policy',
    '指定目标执行节点': 'Target Execution Worker',
    '三、节点宕机自动漂移与在线热迁移审计流水': '3. Immutable Auto-Failover & Live Lease Migration Audit Log',
    '策略实例': 'Strategy Instance',
    '迁出节点 → 接管节点': 'Evicted / Drained → New Owner',
    '新 Fencing Epoch': 'New Fencing Epoch',
    '触发原因': 'Migration Trigger'
};

function applyStaticDomTranslation() {
    document.documentElement.lang = isEn() ? 'en' : 'zh-CN';
    document.title = isEn()
        ? 'ArbitrageOS v4.0 — Enterprise Multi-CEX Governance & Distributed Fleet Admin Console'
        : 'ArbitrageOS v4.0 — 企业级多所量化管理与分布式节点调度后台';

    // 1. Translate callout banners cleanly while preserving HTML formatting
    document.querySelectorAll('.help-callout').forEach(el => {
        if (el._origZhHtml === undefined) {
            el._origZhHtml = el.innerHTML;
        }
        if (!isEn()) {
            if (el.innerHTML !== el._origZhHtml) el.innerHTML = el._origZhHtml;
            return;
        }
        for (const [zhKey, enHtml] of CALLOUT_EN_MAP) {
            if (el._origZhHtml.includes(zhKey)) {
                if (el.innerHTML !== enHtml) el.innerHTML = enHtml;
                break;
            }
        }
    });

    // 2. Translate placeholder & title attributes
    document.querySelectorAll('[placeholder],[title]').forEach(el => {
        if (el.hasAttribute('placeholder')) {
            if (el._origPh === undefined) el._origPh = el.getAttribute('placeholder');
            const target = isEn() ? (STATIC_ATTR_EN[el._origPh] || el._origPh) : el._origPh;
            if (el.getAttribute('placeholder') !== target) el.setAttribute('placeholder', target);
        }
        if (el.hasAttribute('title')) {
            if (el._origTitle === undefined) el._origTitle = el.getAttribute('title');
            const target = isEn() ? (STATIC_ATTR_EN[el._origTitle] || el._origTitle) : el._origTitle;
            if (el.getAttribute('title') !== target) el.setAttribute('title', target);
        }
    });

    // 3. Walk static text nodes without disturbing dynamic element IDs or event listeners
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
    let node;
    while ((node = walker.nextNode())) {
        const pTag = node.parentElement?.tagName;
        if (pTag === 'SCRIPT' || pTag === 'STYLE') continue;
        if (node.parentElement?.closest('.help-callout')) continue;

        if (node._origZhText === undefined) {
            const normInit = node.nodeValue.trim().replace(/\s+/g, ' ');
            if (STATIC_TEXT_EN[normInit]) {
                node._origZhText = node.nodeValue;
                node._normZhKey = normInit;
            } else {
                node._origZhText = null;
            }
        }

        if (node._origZhText) {
            if (isEn()) {
                const lead = (node._origZhText.match(/^\s*/) || [''])[0];
                const trail = (node._origZhText.match(/\s*$/) || [''])[0];
                const translated = lead + STATIC_TEXT_EN[node._normZhKey] + trail;
                if (node.nodeValue !== translated) node.nodeValue = translated;
            } else if (node.nodeValue !== node._origZhText) {
                node.nodeValue = node._origZhText;
            }
        }
    }
}

/**
 * 应用外观主题：默认严格跟随操作系统 prefers-color-scheme，仅在 URL 显式传入 ?theme=light|dark 预览参数时覆盖。
 */
function applyAppearance() {
    const previewTheme = _searchParams.get('theme');
    if (previewTheme === 'dark' || previewTheme === 'light') {
        document.documentElement.dataset.theme = previewTheme;
    } else {
        delete document.documentElement.dataset.theme;
    }
}

function toggleAdminTheme() {
    applyAppearance();
}

// v4.0 Enterprise Auth & Separated Services Static Translation Patch
Object.assign(STATIC_TEXT_EN, {
    '实盘运行看板 →': 'Live monitor →',
    '资金限额': 'Exposure limits',
    '下单保护': 'Execution safeguards',
    '资金红线': 'Hard limits',
    '异常行情保护': 'Market safeguards',
    '回测条件': 'Backtest parameters',
    '收益与成本': 'Returns and costs',
    '基本信息': 'Strategy settings',
    '交易费率': 'Trading fees',
    '下单与资金': 'Orders and capital',
    '亏损保护': 'Loss protection',
    '交易条件': 'Execution settings',
    'API 凭据': 'API credentials',
    '交易所与币对': 'Exchanges and pairs',
    '单向禁止交易路径': 'Blocked trading directions',
    '集群概况': 'Cluster overview',
    '模拟演练': 'Simulations',
    '模拟演练与模板': 'Paper trading & templates',
    '策略模板': 'Strategy templates',
    '配置引导': 'Setup guide',
    '资金与持仓操作': 'Funds & positions',
    '资金划转': 'Transfer',
    '划转记录': 'Transfer history',
    'HLP 金库': 'HLP vault',
    '持仓与结算': 'Positions & settlement',
    '资金费与碎币': 'Funding and dust',
    '结算一次资金费': 'Settle one funding cycle',
    '一键归集碎币': 'Sweep dust',
    '全部永续仓位平仓': 'Close all perpetual positions',
    '实盘模式会按市价平掉 Binance 和 Hyperliquid 的全部永续仓位。所有模式都会归档本地持仓。':
        'Live mode submits market orders to close all perpetual positions on Binance and Hyperliquid. All modes archive local positions.',
    '一键全部平仓': 'Close all positions',
    '系统状态': 'System status',
    '策略管理与集群调度': 'Strategy and cluster management',
    '全部模块': 'All',
    '实时仓位': 'Positions',
    '委托订单': 'Orders',
    '成交记录': 'Fills',
    '全部订单状态': 'All order statuses',
    '仅当前挂单': 'Open orders',
    '已撤单 / 拒单': 'Canceled / rejected',
    '交易所实时合约仓位': 'Open contracts',
    '未实现浮动净盈亏': 'Unrealized PnL',
    '当前挂单 / 历史委托': 'Open / total orders',
    '实盘策略': 'Live strategies',
    '成交 / 回滚 / 持仓': 'Fills / rollbacks / positions',
    '累计净盈亏（扣费后）': 'Net realized PnL',
    '实盘账户可用资金': 'Live account balance',
    '对冲持仓': 'Hedged positions',
    '成交与回滚': 'Fills and rollbacks',
    '节点分配': 'Assignments',
    '迁移记录': 'Migrations',
    '分片与压测': 'Settings & tests',
    '策略沙箱': 'Sandboxes',
    '分片队列': 'Shard queues',
    '系统账号': 'Users',
    '在线会话': 'Sessions',
    '配置快照': 'Snapshots',
    '审计日志': 'Audit log',
    '全部策略明细': 'All strategy records',
    '全部策略明细 →': 'All strategy records →',
    '刷新': 'Refresh',
    '上一页': 'Previous',
    '下一页': 'Next',
    '持仓币对 / 交易所': 'Pair / Exchange',
    '交易所账本 →': 'Exchange ledger →',
    '策略监控': 'Strategy monitor',
    '独立系统管理与调度后台': 'Standalone Admin & Fleet Console',
    '独立只读实时观测终端': 'Standalone Read-Only Observation Desk',
    '登录企业管理后台': 'Sign In to Admin Console',
    '登录实时观测台': 'Sign In to Observation Desk',
    '管理员 / 交易员登录账号': 'Operator Username',
    '观测员 / 审计员登录账号': 'Observer Username',
    '登录密码': 'Password',
    '修改密码': 'Change Password',
    '退出登录': 'Sign Out',
    '+ 新增系统账号': '+ New Operator Account',
    '刷新会话': 'Refresh Sessions',
    '系统账号管理（SQLite 持久化 · PBKDF2-HMAC-SHA256 盐值加密）': 'Operator Directory (SQLite Persisted · PBKDF2-HMAC-SHA256)',
    '当前在线登录会话监控（支持一键强制踢下线）': 'Active Login Sessions (Real-Time Revocation)',
    '允许访问的服务端': 'Permitted Services',
    '最近登录时间': 'Last Login',
    '会话 ID': 'Session ID',
    '登录门户': 'Portal',
    '登录时间': 'Signed In At',
    '过期时间': 'Expires At',
    '只读观测隔离实例': 'Isolated Read-Only Instance',
    'ⓘ 6大策略原理说明': 'ⓘ 6-Strategy Encyclopedia',
    '导出 Excel / CSV 对账单': 'Export Excel / CSV Blotter',
    '完成': 'Done',
    '取消': 'Cancel',
    '向导': 'Guide',
    '账户': 'Accounts',
    '策略': 'Strategies',
    '节点': 'Fleet',
    '目录': 'More',
    '运行中的策略实例': 'Active Strategy Instances',
    '支持主从交易所三维绑定 · 新策略建议先「模拟试跑」': 'Primary/Target exchange binding · Start new strategies in Shadow Paper',
    'ⓘ 策略原理': 'ⓘ Strategy Guide',
    '部署 14 套影子策略': 'Deploy 14 shadow strategies',
    '+ 新建策略': '+ New Strategy',
    '12 算法机会捕获对比榜': '12-Algorithm Opportunity Leaderboard',
    '按真实盘口扣费后净赚钱信号次数降序排名': 'Ranked by post-fee profitable signal count',
    '规则量化到期验真 & 列式 Parquet 训练样本库': 'Quant Markout Verification & Columnar Parquet Feature Store',
    '内存对齐 15m 扣费净收益后落盘 Snappy Parquet': 'In-memory 15m post-fee return alignment flushed to Snappy Parquet',
    '交易币对下单精度与合约面值明细表': 'Trading Pair Tick/Lot Precision & Contract Multiplier Specs',
    '集群运行实况与模拟盘演练台（无需切出管理后台即可执行演练与日常运维）': 'Live Cluster Health & Paper-Mode Operations Drill Bar'
});

/**
 * 关闭顶栏展开的账号与更多操作下拉菜单。
 */
function closeTopbarMenus() {
    document.querySelectorAll('.topbar-menu[open]').forEach(el => el.removeAttribute('open'));
}

/**
 * 切换侧边栏一级菜单分组的展开与折叠（手风琴模式：展开目标分组时自动收起其他分组，保持侧边栏清爽）。
 * @param {string} groupId 一级菜单分组 DOM ID
 */
function toggleSidebarGroup(groupId) {
    const target = document.getElementById(groupId);
    if (!target) return;
    const willOpen = !target.classList.contains('open');
    document.querySelectorAll('#nav-admin-menu .nav-group').forEach(grp => {
        const openNow = grp.id === groupId ? willOpen : false;
        grp.classList.toggle('open', openNow);
        const btn = grp.querySelector('.nav-group-btn');
        if (btn) btn.setAttribute('aria-expanded', String(openNow));
    });
}


/** 统一更新分组、页面名称和搜索说明，保留当前展开状态和数字角标。 */
function localizeNavigation() {
    const language = isEn() ? 'en' : 'zh';
    for (const [id, group] of Object.entries(ADMIN_MENU_GROUPS)) {
        const element = document.getElementById(id);
        const [label, hint] = group[language];
        setText(element.querySelector('.nav-group-btn .nav-title'), label);
        element.querySelector('.nav-group-btn').title = hint;
        for (const button of element.querySelectorAll('.nav-sub-btn')) {
            const page = group.pages[button.dataset.view];
            setText(button.querySelector('.nav-title'), page[language][0]);
        }
    }
    const field = document.getElementById('nav-query');
    field.placeholder = t('搜索页面，如密钥、回滚', 'Search pages, e.g. API keys');
    field.setAttribute('aria-label', t('搜索页面和标签', 'Search pages and tabs'));
    renderMenuMatches();
}

/** 优先展示名称和标签命中的入口，再按原名称、分组与页面用途补充结果。 */
function findMenuMatches(query) {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const direct = [];
    const related = [];
    const matches = labels => {
        const text = labels.join(' ').toLowerCase();
        return words.every(word => text.includes(word));
    };
    for (const [view, page] of menuPages) {
        const titles = [page.zh[0], page.en[0]];
        const group = ADMIN_MENU_GROUPS[page.groupId];
        const item = { view, tab: '', ...getMenuPage(view) };
        const tabs = Object.entries(page.tabs || {});
        const sectionMatch = tabs.some(([, labels]) => matches(labels));
        const titleMatch = matches(titles);
        if (titleMatch && !sectionMatch) {
            direct.push(item);
            continue;
        }
        let tabFound = false;
        for (const [tab, labels] of tabs) {
            // 页名也含检索词时，只列出自身命中的标签，确保回车能直达对应明细。
            const subject = titleMatch ? labels : [...titles, ...labels];
            if (!matches(subject)) continue;
            const title = t(labels[0], labels[1]);
            direct.push({ view, tab, title, description: item.category + ' / ' + item.title });
            tabFound = true;
        }
        if (tabFound) continue;
        if (matches([...titles, page.terms, page.zh[1], page.en[1], group.zh[0], group.en[0]])) related.push(item);
    }
    return direct.concat(related);
}

/** 在侧栏原位显示匹配项。检索文本只在本地用于筛选页面。 */
function renderMenuMatches() {
    const query = document.getElementById('nav-query').value.trim();
    const results = document.getElementById('nav-matches');
    document.getElementById('nav-admin-menu').hidden = Boolean(query);
    results.hidden = !query;
    if (!query) {
        setHtml(results, '');
        setText('nav-query-status', '');
        return;
    }
    const items = findMenuMatches(query);
    setText('nav-query-status', t(`找到 ${items.length} 个入口`, `${items.length} matches`));
    const html = items.map(item => `
        <button type="button" class="nav-result" data-target="${item.view}" data-tab="${item.tab}" onclick="openMenuMatch(this)">
            <strong>${escapeHtml(item.title)}</strong>
            <span>${escapeHtml(item.description)}</span>
        </button>`).join('');
    const empty = t('没找到对应页面，试试更短的关键词。', 'No matches. Try a shorter keyword.');
    setHtml(results, html || `<p class="nav-empty">${empty}</p>`);
}

/** 清空搜索并恢复完整菜单。 */
function resetMenuSearch() {
    const field = document.getElementById('nav-query');
    if (!field.value) return;
    field.value = '';
    renderMenuMatches();
}

/** 方向键切换结果，回车跳转，退出键先清空输入再关闭抽屉。 */
function handleMenuSearchKey(event) {
    if (event.isComposing) return;
    const field = document.getElementById('nav-query');
    const buttons = Array.from(document.querySelectorAll('#nav-matches button'));
    const index = buttons.indexOf(event.target);
    if (event.key === 'Escape' && field.value) {
        event.stopPropagation();
        event.preventDefault();
        resetMenuSearch();
        field.focus();
    } else if (event.key === 'Enter' && event.target === field) {
        event.preventDefault();
        buttons[0]?.click();
    } else if (event.key === 'ArrowDown' && buttons.length) {
        event.preventDefault();
        buttons[Math.min(index + 1, buttons.length - 1)].focus();
    } else if (event.key === 'ArrowUp' && index >= 0) {
        event.preventDefault();
        (buttons[index - 1] || field).focus();
    }
}

/** 跳转到目标页面和数据标签，沿用原有订阅和权限判断。 */
function openMenuMatch(button) {
    const { target, tab } = button.dataset;
    switchView(target);
    if (tab && target === 'adm-strategy-records') {
        changeStrategyRecordTab(tab);
    } else if (tab && target === 'adm-exchange-ledger') {
        setAdminLedgerSection(tab);
    } else if (tab) {
        selectDataTab(document.getElementById(`${target}-tab-${tab}`));
    }
    document.getElementById('adm-page-title').focus({ preventScroll: true });
}

/** 更新页头的所属分组、标题和当前观测范围。 */
function updateAdminHeader(viewId) {
    const page = getMenuPage(viewId);
    setText('adm-breadcrumb-path', page.category);
    setText('adm-page-title', page.title);
    setText('adm-page-desc', page.description);
    document.getElementById('adm-page-title').title = page.description;
}

const ADMIN_EXTRAS_VIEWS = new Set([
    'adm-wizard',
    'adm-exchange-ledger',
    'adm-catalog',
    'adm-wallets',
    'adm-precision',
    'adm-subscriptions',
    'adm-alerts',
    'adm-users',
    'adm-system'
]);

/**
 * 切换管理后台子页面视图，自动展开归属的一级菜单分组并按需渲染当前单任务视图。
 * @param {string} viewId 目标子视图标识
 */
function switchView(viewId) {
    if (strategyPage) leaveStrategyPage();
    if (currentView === 'adm-strategy-records') closeStrategyRecords();
    currentView = viewId;
    const activeGroup = menuPages.get(viewId).groupId;

    document.querySelectorAll('.view-pane').forEach(p => p.classList.remove('active'));
    const target = document.getElementById(`view-${viewId}`);
    if (target) target.classList.add('active');

    document.querySelectorAll('#nav-admin-menu .nav-group').forEach(grp => {
        const ownsActive = grp.id === activeGroup;
        grp.classList.toggle('open', ownsActive);
        grp.classList.toggle('has-active', ownsActive);
        const btn = grp.querySelector('.nav-group-btn');
        if (btn) btn.setAttribute('aria-expanded', String(ownsActive));
    });

    document.querySelectorAll('#nav-admin-menu .nav-sub-btn[data-view]').forEach(b => {
        const isCurrent = b.getAttribute('data-view') === viewId;
        b.classList.toggle('active', isCurrent);
        if (isCurrent) {
            b.setAttribute('aria-current', 'page');
        } else {
            b.removeAttribute('aria-current');
        }
    });

    document.querySelectorAll('.mobile-tab[data-mobile-view]').forEach(b => {
        const isCurrent = b.getAttribute('data-mobile-view') === viewId;
        b.classList.toggle('active', isCurrent);
        if (isCurrent) {
            b.setAttribute('aria-current', 'page');
        } else {
            b.removeAttribute('aria-current');
        }
    });

    closeTopbarMenus();
    closeMobileSidebar();
    window.scrollTo(0, 0);
    updateAdminHeader(viewId);
    sendWsViewSubscription(viewId);
    if (currentView === 'adm-strategy-records') openStrategyRecords();
    ensureLatestStateParsed();
    if (latestState) {
        renderActiveView(latestState, true);
    }
    if (sessionToken && ADMIN_EXTRAS_VIEWS.has(viewId)) {
        refreshAdminExtras(viewId);
    } else {
        applyRbacUiLocks();
    }
}

function updateWsBadgeText() {
    const badge = document.getElementById('badge-ws');
    if (!badge) return;
    if (wsConnected) {
        badge.className = 'tag tag-positive';
        badge.innerHTML = `<span class="dot"></span>${t('已连接', 'Connected')}`;
    } else if (wsPausedByVisibility) {
        badge.className = 'tag';
        badge.innerHTML = `<span class="dot"></span>${t('后台省流休眠', 'Paused (Hidden)')}`;
    } else {
        badge.className = 'tag tag-warning';
        badge.innerHTML = `<span class="dot warn"></span>${t('正在重连...', 'Reconnecting...')}`;
    }
}

function toggleLanguage() {
    currentLang = currentLang === 'zh' ? 'en' : 'zh';
    localStorage.setItem('arb_lang', currentLang);
    applyLanguage();
    ensureLatestStateParsed();
    if (latestState) renderDashboard(latestState, true);
    if (sessionToken) {
        renderAssetWalletsTable();
        renderCatalogTable();
        renderPresetsGrid();
        applyRbacUiLocks();
    }
}

function applyLanguage() {
    const dict = I18N[currentLang] || I18N.zh;
    document.querySelectorAll('[data-i18n]').forEach(el => {
        const k = el.getAttribute('data-i18n');
        if (dict[k]) el.textContent = dict[k];
    });
    applyStaticDomTranslation();
    localizeNavigation();
    applyAppearance();
    updateAdminHeader(currentView);
    if (recordsPage) renderStrategyRecords();
    if (strategyPage) renderStrategyPage();
    if (catalogVenueStatusesCache.length || catalogAggPairsCache.length) {
        renderVenueSyncTable();
        renderPairMatrixTable();
    }
    updateAuthProfileChrome();
    updateWsBadgeText();
    const guideModal = document.getElementById('modal-strategy-guide');
    if (guideModal && guideModal.classList.contains('open')) {
        updateGuideModalHeaderTitle();
        renderModalStrategyGuide(activeGuideArch);
    }
}

/**
 * 复用 Intl.DateTimeFormat 与按精度缓存的 Intl.NumberFormat 实例，避免高频 WS 推送每帧重复构造格式化器导致主线程卡顿。
 */
const _timeFormatter = new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
});
const _numFormatterCache = new Map();

function fmtTime(ms) {
    if (!ms) return '--';
    return _timeFormatter.format(ms);
}

function fmtNum(v, dp = 2) {
    const n = Number(v || 0);
    let formatter = _numFormatterCache.get(dp);
    if (!formatter) {
        formatter = new Intl.NumberFormat(undefined, {
            minimumFractionDigits: dp,
            maximumFractionDigits: dp
        });
        _numFormatterCache.set(dp, formatter);
    }
    return formatter.format(n);
}

function bpsToPctText(bps) {
    const b = Number(bps || 0);
    return `${b} bps (${(b / 100).toFixed(3)}%)`;
}

// Lightweight DOM diff helpers — skip mutations & layout reflows when content is identical
let _domMutatedInPass = false;

function setText(idOrEl, val) {
    const el = typeof idOrEl === 'string' ? document.getElementById(idOrEl) : idOrEl;
    if (!el) return false;
    const next = String(val ?? '');
    if (el.textContent !== next) {
        el.textContent = next;
        return true;
    }
    return false;
}

function setClass(idOrEl, cls) {
    const el = typeof idOrEl === 'string' ? document.getElementById(idOrEl) : idOrEl;
    if (el && el.className !== cls) {
        el.className = cls;
        return true;
    }
    return false;
}

function setHtml(idOrEl, html) {
    const el = typeof idOrEl === 'string' ? document.getElementById(idOrEl) : idOrEl;
    if (!el) return false;
    if (el._prevHtml !== html) {
        el._prevHtml = html;
        el.innerHTML = html;
        _domMutatedInPass = true;
        return true;
    }
    return false;
}

/**
 * 打开指定 Sheet 模态框，遵循 Apple HIG 单层模态规范自动关闭其他已打开的弹窗。
 * @param {string} id 模态框容器 DOM ID
 */
function openModal(id) {
    document.querySelectorAll('.modal-backdrop.open').forEach(other => {
        if (other.id !== id) other.classList.remove('open');
    });
    const el = document.getElementById(id);
    if (el) el.classList.add('open');
}

/**
 * 关闭指定 Sheet 模态框。
 * @param {string} id 模态框容器 DOM ID
 */
function closeModal(id) {
    const el = document.getElementById(id);
    if (el) el.classList.remove('open');
}

function renderAdlLights(count) {
    let html = '<span class="adl-dots">';
    for (let i = 1; i <= 5; i++) {
        let cls = 'adl-dot';
        if (i <= count) {
            cls += count >= 4 ? ' lit-crit' : (count === 3 ? ' lit-warn' : ' lit-ok');
        }
        html += `<span class="${cls}"></span>`;
    }
    return html + '</span>';
}

function renderGlobalChrome(s) {
    if (!s || !s.stats) return;
    const st = s.stats;
    const rk = s.risk || {};

    setText('side-cfg-ver', `v${st.config_version}`);
    if (s.subscriptions) {
        setText('side-ws-saved', `${s.subscriptions.bandwidth_saved_pct}% (${s.subscriptions.active_topics_count}${t('流', ' streams')})`);
    }
    setText('side-uptime', `${st.uptime_secs}s`);

    setText('badge-exec-mode', st.execution_mode === 'live'
        ? t('实盘交易', 'Live trading')
        : t('模拟盘', 'Paper trading'));
    setText('badge-feed-mode', st.feed_mode === 'live'
        ? t('行情: 纯实盘WS', 'Feed: Live WS')
        : t('行情: 实盘优先自动混合', 'Feed: Hybrid Live WS'));
    setText('btn-pause', st.engine_paused
        ? t('恢复集群下单', 'Resume Cluster Exec')
        : t('暂停自动下单', 'Pause Auto-Exec'));

    if (Array.isArray(s.accounts)) {
        setText('badge-accounts', s.accounts.length);
    }
    if (Array.isArray(s.instances)) {
        setText('badge-instances', s.instances.length);
    }
    if (Array.isArray(s.live_strategies)) {
        setText('badge-live-instances', s.live_strategies.length);
    } else if (Array.isArray(s.instances)) {
        const liveCnt = s.instances.filter(i => i.stage === 'production_live' || i.stage === 'canary_live').length;
        setText('badge-live-instances', liveCnt);
    }
    // 账本角标固定显示当前挂单数，避免把历史成交量误读为未完成订单。
    if (s.exchange_ledger) {
        const orders = s.exchange_ledger.open_orders_count;
        const label = orders > 0 ? t(`${orders} 挂单`, `${orders} open`) : '';
        setText('badge-ex-ledger', label);
    }
    if (s.fleet) {
        setText('badge-adm-workers', s.fleet.online_workers_count);
    }

    // Executive overview KPIs on view-adm-wizard
    if (s.fleet) {
        const onlineWorkers = s.fleet.online_workers_count ?? 0;
        setText('adm-ov-workers', t(`${onlineWorkers} 台在线`, `${onlineWorkers} Online`));
    }
    if (s.treasury) {
        const navVal = s.treasury.protected_total_nav_usd ?? s.treasury.total_protected_nav_usd ?? 0;
        setText('adm-ov-nav', `$${fmtNum(navVal, 2)}`);
    }
    const pnlNum = Number(st.net_realized_pnl_usd ?? st.cumulative_pnl_usd ?? 0);
    setText('adm-ov-pnl', `${pnlNum >= 0 ? '+' : ''}$${fmtNum(pnlNum, 4)}`);
    setClass('adm-ov-pnl', `mono wf-metric-value ${pnlNum >= 0 ? 'pos' : 'neg'}`);
    setText('adm-ov-pos', `${st.trades_filled} / ${st.open_positions_count} / ${st.unacknowledged_alerts_count}`);

    const cb = document.getElementById('cb-banner');
    if (cb) {
        if (rk.circuit_breaker_active) {
            cb.classList.add('visible');
            setText('cb-reason', `${t('紧急风控停机中：', 'Circuit Breaker Active: ')}${rk.circuit_breaker_reason || t('手动停机', 'Manual Trip')}`);
        } else {
            cb.classList.remove('visible');
        }
    }
}

function renderActiveView(s, forceRbacSync = false) {
    _domMutatedInPass = false;
    switch (currentView) {
        case 'adm-live-monitor':
            renderAdminLiveMonitor(s);
            break;
        case 'adm-accounts':
            renderAccountsTable(s.accounts || []);
            renderVenueFeeds(s.venue_health || [], s.risk?.isolated_venues || []);
            break;
        case 'adm-exchange-ledger':
            renderAdminExchangeLedger(s);
            break;
        case 'adm-rules':
            renderRulesTable(s.rules || []);
            break;
        case 'adm-subscriptions':
            renderSubscriptionTopics(s.subscriptions || {});
            break;
        case 'adm-instances':
            renderAdminInstances(s.instances || []);
            if (strategyPage?.tab === 'config') renderStrategyPage();
            break;
        case 'adm-leaderboard':
            renderAdminAlgorithmLeaderboard(s.algorithm_stats || []);
            break;
        case 'adm-quant-ml':
            renderAdminQuantFeatureStore(s.quant_feature_store || {});
            break;
        case 'adm-wallets':
            renderAssetWalletsTable();
            break;
        case 'adm-precision':
            renderCatalogTable();
            break;
        case 'adm-treasury':
        case 'adm-hedge':
            if (s.treasury) renderTreasuryView(s.treasury);
            break;
        case 'adm-fleet':
        case 'adm-placement':
            if (s.fleet) renderAdminFleetView(s.fleet);
            break;
        case 'adm-cluster':
            if (s.cluster) renderAdminClusterView(s.cluster);
            break;
        default:
            break;
    }
    if (forceRbacSync || _domMutatedInPass) {
        applyRbacUiLocks();
    }
}

function renderDashboard(s, forceRbacSync = false) {
    latestState = s;
    renderGlobalChrome(s);
    renderActiveView(s, forceRbacSync);
}

/**
 * 云区域代码到中英文推荐地区名称及标准服务器时区的语义字典。
 */
const CLOUD_REGION_PROFILES = {
    'ap-northeast-1': { zh: '日本东京', en: 'Tokyo, Japan', tz: 'Asia/Tokyo', offset: 'UTC+9' },
    'ap-northeast-2': { zh: '韩国首尔', en: 'Seoul, Korea', tz: 'Asia/Seoul', offset: 'UTC+9' },
    'ap-east-1': { zh: '中国香港', en: 'Hong Kong', tz: 'Asia/Hong_Kong', offset: 'UTC+8' },
    'ap-east-2': { zh: '中国台北', en: 'Taipei', tz: 'Asia/Taipei', offset: 'UTC+8' },
    'ap-southeast-1': { zh: '新加坡', en: 'Singapore', tz: 'Asia/Singapore', offset: 'UTC+8' },
    'eu-central-1': { zh: '德国法兰克福', en: 'Frankfurt, EU', tz: 'Europe/Berlin', offset: 'UTC+1' },
    'eu-west-2': { zh: '英国伦敦', en: 'London, UK', tz: 'Europe/London', offset: 'UTC+0' },
    'us-east-1': { zh: '美东弗吉尼亚', en: 'N. Virginia, US', tz: 'America/New_York', offset: 'UTC-5' },
    'us-west-1': { zh: '美西硅谷', en: 'N. California, US', tz: 'America/Los_Angeles', offset: 'UTC-8' }
};

const DEFAULT_EXCHANGE_REGION_CODE = {
    binance: 'ap-northeast-1',
    okx: 'ap-east-1',
    bybit: 'ap-southeast-1',
    astralx: 'ap-east-1',
    hotcoin: 'ap-southeast-1',
    hyperliquid: 'ap-northeast-1'
};

let _autoProbedAccountIds = new Set();

/**
 * 结合后端探测结果与在线执行节点延迟快照，解析交易所账户的推荐地区及服务器时区展示模型。
 * @param {object} acc 交易所账户对象
 * @returns {{regionLabel: string, regionCode: string, utcOffset: string, timezone: string, detectText: string}}
 */
function resolveAccountRegionView(acc) {
    const exKey = String(acc?.exchange || '').toLowerCase();
    let regionCode = acc?.recommended_region || '';
    let detectSource = acc?.region_detect_source || '';
    let popDetail = acc?.detected_edge_pop || '';

    if (Array.isArray(latestState?.fleet?.nodes)) {
        let bestNode = null;
        let bestRtt = Infinity;
        for (const n of latestState.fleet.nodes) {
            if (n.status !== 'online' || !Array.isArray(n.venue_latencies)) continue;
            const hit = n.venue_latencies.find(p => String(p.exchange).toLowerCase() === exKey);
            if (hit && Number(hit.rtt_ms) < bestRtt && CLOUD_REGION_PROFILES[n.region]) {
                bestRtt = Number(hit.rtt_ms);
                bestNode = n;
            }
        }
        if (bestNode) {
            if (!regionCode || detectSource === 'topology_auto' || detectSource === 'fleet_rtt') {
                regionCode = bestNode.region;
                detectSource = 'fleet_rtt';
            }
            popDetail = `${bestNode.node_id} (${bestRtt}ms)`;
        }
    }

    if (!regionCode) {
        regionCode = DEFAULT_EXCHANGE_REGION_CODE[exKey] || 'ap-east-1';
    }
    const profile = CLOUD_REGION_PROFILES[regionCode] || CLOUD_REGION_PROFILES['ap-east-1'];
    const timezone = acc?.server_timezone || profile.tz;
    const utcOffset = acc?.server_utc_offset || profile.offset;
    const isLiveProbed = detectSource === 'fleet_rtt'
        || detectSource === 'http_probe'
        || String(acc?.last_health_status || '').startsWith('ONLINE');

    let detectText = isLiveProbed
        ? t('自动实测', 'Auto-Probed')
        : t('自动识别', 'Auto-Detected');
    if (popDetail) {
        detectText = `${detectText} · ${popDetail}`;
    }

    return {
        regionLabel: isEn() ? profile.en : profile.zh,
        regionCode,
        utcOffset,
        timezone,
        detectText
    };
}

/**
 * 对尚未完成实时探测的交易所账户在后台静默发起一次自动探测，刷新服务器时区与网络延迟。
 * @param {Array<object>} accounts 当前账户列表
 */
function triggerAutoAccountDiagnosticsIfNeeded(accounts) {
    if (!sessionToken || !currentPermissions.can_mutate_anything || !Array.isArray(accounts)) return;
    const pending = accounts.filter(a => {
        if (!a?.account_id || _autoProbedAccountIds.has(a.account_id)) return false;
        const alreadyLive = a.region_detect_source === 'fleet_rtt'
            || a.region_detect_source === 'http_probe'
            || String(a.last_health_status || '').startsWith('ONLINE');
        return !alreadyLive;
    });
    if (!pending.length) return;

    for (const acc of pending) {
        _autoProbedAccountIds.add(acc.account_id);
        apiFetch(`/api/admin/accounts/${encodeURIComponent(acc.account_id)}/diagnostics`, { method: 'POST' })
            .then(res => {
                if (Array.isArray(res?.accounts) && latestState) {
                    latestState.accounts = res.accounts;
                    if (currentView === 'adm-accounts') {
                        renderAccountsTable(latestState.accounts);
                        applyRbacUiLocks();
                    }
                }
            })
            .catch(() => {});
    }
}

/**
 * 根据账户快照识别已保存的凭证字段，配置列和访问列共用同一套完整性判断。
 * @param {object} a 交易所账户
 * @returns {object} 脱敏标识及必填凭证的配置状态
 */
function accountCredentialSetup(a) {
    const masked = String(a.api_key_masked || '').trim();
    const hasKey = a.has_api_key ?? Boolean(masked);
    const hasSec = a.has_api_secret ?? Boolean(masked);
    const hasPass = a.has_passphrase ?? Boolean(masked);
    const secretReady = a.exchange === 'astralx' || hasSec;
    const passReady = a.exchange !== 'okx' || hasPass;
    return { masked, hasKey, isComplete: hasKey && secretReady && passReady };
}

/**
 * 生成密钥配置列，展示已保存的脱敏标识、缺失字段与提币警告。
 * @param {object} a 交易所账户
 * @param {object} setup 已保存的凭证配置
 * @returns {string} 配置列内容
 */
function renderAccountCredentialCell(a, setup) {
    const { masked, hasKey, isComplete } = setup;
    if (!hasKey) {
        return `<span class="tag muted">${t('未配密钥', 'No API Key')}</span>`;
    }
    const safeMask = escapeAccountText(masked || '******');
    const warnBadge = isComplete
        ? ''
        : ` <span class="tag tag-warning">${t('待补全私钥/口令', 'Incomplete')}</span>`;
    const withdrawWarnBadge = a.withdraw_permission_warning
        ? ` <span class="tag tag-warning">${t('⚠ 已开提币权限', '⚠ Withdraw On')}</span>`
        : '';
    return `<span class="tag mono">${t('已配', 'Saved')} · ${safeMask}</span>${warnBadge}${withdrawWarnBadge}`;
}

// 正常巡检约两分钟一次。错过两个完整周期后留出网络耗时，避免展示过期的绿色状态。
const KEY_ACCESS_STALE_MS = 5 * 60 * 1000;

/**
 * 展示本账户最近一次已保存密钥的实际访问结果与本地检查时间。
 * @param {object} a 交易所账户
 * @param {object} setup 已保存的凭证配置
 * @returns {string} 访问状态标签及时间
 */
function renderAccountAccessCell(a, setup) {
    if (a.environment === 'local_paper') return `<span class="tag">${t('无需验证', 'Not required')}</span>`;
    if (!setup.hasKey) return `<span class="tag">${t('未配置', 'Not set')}</span>`;
    if (!setup.isComplete) return `<span class="tag tag-warning">${t('配置不全', 'Incomplete')}</span>`;
    if (a.enabled === false) return `<span class="tag">${t('账户停用', 'Disabled')}</span>`;

    const access = a.credential_access;
    const checkedAt = access?.checked_at_ms;
    if (!Number.isFinite(checkedAt) || typeof access.authenticated !== 'boolean') {
        return `<span class="tag">${t('待验证', 'Not checked')}</span>`;
    }
    let tone = access.authenticated ? 'tag-positive' : 'tag-negative';
    let label = access.authenticated ? t('正常', 'OK') : t('访问异常', 'Failed');
    if (Date.now() - checkedAt > KEY_ACCESS_STALE_MS) {
        tone = 'tag-warning';
        label = t('待复查', 'Stale');
    }
    return `<span class="tag ${tone}">${label}</span>
        <time class="access-checked" title="${new Date(checkedAt).toLocaleString()}">${fmtTime(checkedAt)}</time>`;
}

/**
 * 网络列仅保留测速与时钟信息，过滤旧版账户中曾写入该字段的密钥测试摘要。
 * @param {object} a 交易所账户
 * @returns {string} 网络诊断说明
 */
function renderAccountHealthCell(a) {
    const raw = String(a.last_health_status || '').trim();
    const network = raw && !raw.startsWith('AUTH_') ? raw : t('未测速', 'Not probed');
    return `<span class="mono muted">${escapeHtml(network)}</span>`;
}

/** 按同一交易所条件生成账户、费率和测速列表。新账户沿用自动测速流程。 */
function renderAccountsTable(accounts) {
    triggerAutoAccountDiagnosticsIfNeeded(accounts);
    const exchange = document.getElementById('filter-acc-ex')?.value || 'all';
    const filtered = accounts.filter(account => exchange === 'all' || account.exchange === exchange);
    const envNames = isEn()
        ? { local_paper: 'Local Paper', exchange_testnet: 'Testnet', mainnet: 'Mainnet Live' }
        : { local_paper: '本地模拟盘', exchange_testnet: '官方测试网', mainnet: '正式实盘' };
    const access = [];
    const fees = [];
    const network = [];
    for (const account of filtered) {
        const id = escapeHtml(account.account_id);
        const name = `<td><strong class="account-label">${escapeHtml(localizeName(account.label))}</strong>
            <small class="mono muted">${id}</small></td>`;
        const venue = `<td>${escapeHtml(account.exchange.toUpperCase())}</td>`;
        const edit = `<button type="button" class="btn btn-xs" data-id="${id}" onclick="openAccountModal(this.dataset.id)">
            ${t('编辑', 'Edit')}</button>`;
        const setup = accountCredentialSetup(account);
        const mode = account.margin_mode === 'unified_trading_account' ? t('统一账户 UTA', 'Unified UTA') : t('普通分仓', 'Classic');
        const live = account.environment === 'mainnet';
        access.push(`<tr>
            ${name}<td>${renderAccountAccessCell(account, setup)}</td>${venue}
            <td class="${live ? 'warn-text' : 'muted'}">${escapeHtml(envNames[account.environment] || account.environment)}</td>
            <td>${renderAccountCredentialCell(account, setup)}</td><td>${mode}</td>
            <td><div class="account-actions">${edit}
                <button type="button" class="btn btn-xs btn-tinted" data-perm="super_admin" data-id="${id}"
                    onclick="testSavedAccountCredentials(this.dataset.id, this)">${t('测试密钥', 'Test keys')}</button>
            </div></td>
        </tr>`);
        const discount = account.platform_token_fee_discount ? t('平台币抵扣', 'Token fee discount') : t('扣币自动多买补齐', 'Auto base gross-up');
        fees.push(`<tr>${name}${venue}
            <td>${escapeHtml(account.vip_tier)} · ${discount}</td>
            <td class="num">${escapeHtml(account.spot_maker_bps)} / ${escapeHtml(account.spot_taker_bps)} bps</td>
            <td class="num">${escapeHtml(account.perp_taker_bps)} bps</td>
            <td>${edit}</td>
        </tr>`);
        const region = resolveAccountRegionView(account);
        network.push(`<tr>${name}${venue}
            <td>${escapeHtml(region.regionLabel)}<small class="muted">${escapeHtml(region.regionCode)}</small></td>
            <td>${escapeHtml(region.utcOffset)}<small class="muted">${escapeHtml(region.timezone)}</small></td>
            <td>${renderAccountHealthCell(account)}<small class="muted">${escapeHtml(region.detectText)}</small></td>
            <td><button type="button" class="btn btn-xs" data-id="${id}"
                onclick="diagnoseAccount(this.dataset.id)">${t('测速校准', 'Probe')}</button></td>
        </tr>`);
    }
    const empty = t('未找到匹配的交易所账户', 'No matching exchange accounts');
    setLabeledRows('accounts-tbody', access.join('') || `<tr><td colspan="7" class="muted">${empty}</td></tr>`);
    setLabeledRows('fees-tbody', fees.join('') || `<tr><td colspan="6" class="muted">${empty}</td></tr>`);
    setLabeledRows('network-tbody', network.join('') || `<tr><td colspan="6" class="muted">${empty}</td></tr>`);
}

/** 行情按交易所展示，同一交易所下的多个账户共用行情源。 */
function renderVenueFeeds(venues, isolated) {
    const exchange = document.getElementById('filter-acc-ex').value;
    const rows = [];
    for (const venue of venues) {
        if (exchange !== 'all' && venue.exchange !== exchange) continue;
        let tone = 'tag-warning';
        let label = t('模拟行情运行', 'Sim feed');
        if (isolated.includes(venue.exchange)) {
            tone = 'tag-negative';
            label = t('已临时隔离', 'Isolated');
        } else if (venue.status === 'LIVE_WS') {
            tone = 'tag-positive';
            label = t('实盘行情正常', 'Live feed');
        }
        rows.push(`<tr>
            <td>${escapeHtml(venue.exchange.toUpperCase())}</td>
            <td><span class="tag ${tone}">${label}</span></td>
        </tr>`);
    }
    setHtml('feeds-tbody', rows.join('') || `<tr><td colspan="2" class="muted">${t('暂无行情数据', 'No market data')}</td></tr>`);
}

function renderRulesTable(rules) {
    const kw = (document.getElementById('search-rules')?.value || '').trim().toUpperCase();
    const st = document.getElementById('filter-rules-status')?.value || 'all';

    const filtered = rules.filter(r => {
        if (kw && !r.symbol.includes(kw)) return false;
        if (st === 'enabled' && !r.enabled) return false;
        if (st === 'disabled' && r.enabled) return false;
        return true;
    });

    setHtml('rules-tbody', filtered.map(r => {
        const depthTxt = r.depth_tier_override ? depthLabel(r.depth_tier_override) : t('跟随全局默认', 'Global Default');
        const spreadTxt = r.min_net_spread_bps_override != null
            ? `${r.min_net_spread_bps_override} bps (${(Number(r.min_net_spread_bps_override) / 100).toFixed(2)}%)`
            : t('跟随策略默认', 'Strategy Default');
        const catTxt = r.category_tag === 'MAJOR'
            ? t('主流币', 'Major')
            : (r.category_tag === 'ALTCOIN' ? t('山寨币', 'Altcoin') : t('交叉盘', 'Cross Pair'));
        return `<tr>
            <td class="mono"><strong>${r.symbol}</strong></td>
            <td>
                <button type="button" class="switch-btn" role="switch" aria-checked="${Boolean(r.enabled)}" aria-label="${r.symbol}" onclick="quickToggleRule('${r.symbol}', ${!r.enabled})">
                    <span class="switch-track ${r.enabled ? 'on' : ''}" aria-hidden="true"><span class="switch-thumb"></span></span>
                    <span>${r.enabled ? t('已启用', 'Enabled') : t('已停用', 'Disabled')}</span>
                </button>
            </td>
            <td><span class="tag">${catTxt}</span></td>
            <td>${r.spot_account_ids.map(id => `<span class="tag tag-cyan" style="margin:1px;">${id}</span>`).join(' ')}</td>
            <td>${(r.perp_account_ids || []).length ? r.perp_account_ids.map(id => `<span class="tag" style="margin:1px;">${id}</span>`).join(' ') : `<span class="muted">${t('不跑合约', 'Spot Only')}</span>`}</td>
            <td><span class="tag">${depthTxt}</span></td>
            <td class="num">${spreadTxt}</td>
            <td class="num">${r.max_order_usd_override ? '$' + r.max_order_usd_override : t('默认', 'Default')}</td>
            <td>${(r.blocked_directions || []).length ? `<span class="neg mono">${r.blocked_directions.join(', ')}</span>` : `<span class="muted">${t('双向允许', 'Bi-Directional')}</span>`}</td>
            <td>
                <div style="display:flex;gap:6px;">
                    <button type="button" class="btn btn-xs btn-tinted" onclick="openRuleModal('${r.symbol}')">${t('编辑', 'Edit')}</button>
                    <button type="button" class="btn btn-xs btn-danger" onclick="deleteRule('${r.symbol}')">${t('删除', 'Delete')}</button>
                </div>
            </td>
        </tr>`;
    }).join(''));
}

function selectDepthCard(tier) {
    const inputEl = document.getElementById('sub-tier');
    if (inputEl && inputEl.value !== tier) {
        inputEl.value = tier;
    }
    document.querySelectorAll('.depth-option').forEach(el => {
        const isCurrent = el.getAttribute('data-tier') === tier;
        el.classList.toggle('selected', isCurrent);
        el.setAttribute('aria-checked', String(isCurrent));
    });
}

let fullSubscriptionTopicsCache = [];

function renderSubscriptionTopics(sub) {
    const tierInput = document.getElementById('sub-tier');
    if (sub?.config?.default_depth_tier && tierInput && tierInput._syncedTier !== sub.config.default_depth_tier) {
        tierInput._syncedTier = sub.config.default_depth_tier;
        selectDepthCard(sub.config.default_depth_tier);
    }
    if (Array.isArray(sub?.active_topics) && sub.active_topics.length > 0) {
        fullSubscriptionTopicsCache = sub.active_topics;
    } else if (Number(sub?.active_topics_count) === 0) {
        fullSubscriptionTopicsCache = [];
    }
    const topicsToRender = (Array.isArray(sub?.active_topics) && sub.active_topics.length > 0)
        ? sub.active_topics
        : fullSubscriptionTopicsCache;
    setHtml('sub-topics-tbody', topicsToRender.map(tp => `<tr>
        <td><strong>${tp.exchange.toUpperCase()}</strong></td>
        <td class="mono"><strong>${tp.symbol}</strong></td>
        <td><span class="tag">${tp.instrument === 'spot' ? t('现货', 'Spot') : t('永续合约', 'Perp')}</span></td>
        <td><span class="tag tag-cyan">${depthLabel(tp.depth_tier)}</span></td>
        <td class="mono pos">${tp.native_channel}</td>
    </tr>`).join(''));
}

function diagnoseInstanceAgainstRules(inst, rules, accMap) {
    const ruleMap = new Map((rules || []).map(r => [String(r.symbol).toUpperCase(), r]));
    const instExSet = new Set();
    if (inst.account_ids && inst.account_ids.length) {
        for (const aid of inst.account_ids) {
            const acc = accMap.get(aid);
            if (acc && acc.enabled) instExSet.add(acc.exchange);
        }
    } else {
        for (const acc of accMap.values()) {
            if (acc.enabled) instExSet.add(acc.exchange);
        }
    }

    const activeSymbols = [];
    const blockedSymbols = []; // { sym, reasonZh, reasonEn }

    for (const rawSym of (inst.symbols || [])) {
        const sym = String(rawSym).toUpperCase();
        const rule = ruleMap.get(sym);
        if (!rule) {
            activeSymbols.push(rawSym);
            continue;
        }
        if (!rule.enabled) {
            blockedSymbols.push({ sym: rawSym, reasonZh: '币对已停用', reasonEn: 'Pair Off' });
            continue;
        }
        const spotEx = new Set();
        for (const aid of (rule.spot_account_ids || [])) {
            const acc = accMap.get(aid);
            if (acc && acc.enabled && instExSet.has(acc.exchange)) spotEx.add(acc.exchange);
        }
        const perpEx = new Set();
        for (const aid of (rule.perp_account_ids || [])) {
            const acc = accMap.get(aid);
            if (acc && acc.enabled && instExSet.has(acc.exchange)) perpEx.add(acc.exchange);
        }

        const arch = inst.archetype;
        if (arch === 'spatial_taker_taker' || arch === 'vip_volume_rebalance_assist') {
            if (spotEx.size === 0) {
                blockedSymbols.push({ sym: rawSym, reasonZh: '币对已关现货', reasonEn: 'Spot Off' });
            } else if (spotEx.size < 2) {
                blockedSymbols.push({ sym: rawSym, reasonZh: '可用现货不足2所', reasonEn: '<2 Spot Venues' });
            } else {
                activeSymbols.push(rawSym);
            }
        } else if (arch === 'spatial_maker_taker') {
            const unionVenues = new Set([...spotEx, ...perpEx]);
            if (unionVenues.size < 2 || perpEx.size === 0) {
                blockedSymbols.push({ sym: rawSym, reasonZh: '需从所盘口+主所合约对冲', reasonEn: 'Need Maker + Perp Hedge' });
            } else {
                activeSymbols.push(rawSym);
            }
        } else if (arch === 'perp_spatial_taker' || arch === 'perp_basis_mean_reversion' || arch === 'cross_perp_funding_arb') {
            if (perpEx.size < 2) {
                blockedSymbols.push({ sym: rawSym, reasonZh: '可用永续不足2所', reasonEn: '<2 Perp Venues' });
            } else {
                activeSymbols.push(rawSym);
            }
        } else if (arch === 'auto_graph_triangular' || arch === 'stablecoin_bridge_fx') {
            if (spotEx.size === 0) {
                blockedSymbols.push({ sym: rawSym, reasonZh: '币对已关现货', reasonEn: 'Spot Off' });
            } else {
                activeSymbols.push(rawSym);
            }
        } else if (arch === 'derivatives_funding_lifecycle') {
            const both = Array.from(spotEx).filter(ex => perpEx.has(ex));
            if (spotEx.size === 0) {
                blockedSymbols.push({ sym: rawSym, reasonZh: '币对已关现货(缺现货腿)', reasonEn: 'Spot Leg Off' });
            } else if (perpEx.size === 0) {
                blockedSymbols.push({ sym: rawSym, reasonZh: '币对已关合约(缺合约腿)', reasonEn: 'Perp Leg Off' });
            } else if (both.length === 0) {
                blockedSymbols.push({ sym: rawSym, reasonZh: '同所缺现货+合约配对', reasonEn: 'No Matched Spot+Perp' });
            } else {
                activeSymbols.push(rawSym);
            }
        } else if (arch === 'dislocation_wick_sniper') {
            if (spotEx.size === 0) {
                blockedSymbols.push({ sym: rawSym, reasonZh: '币对已关现货', reasonEn: 'Spot Off' });
            } else if (perpEx.size === 0) {
                blockedSymbols.push({ sym: rawSym, reasonZh: '币对已关合约锁仓腿', reasonEn: 'Perp Hedge Off' });
            } else {
                activeSymbols.push(rawSym);
            }
        } else if (arch === 'quant_xs_momentum' || arch === 'quant_obi_reversal' || arch === 'quant_vol_breakout' || arch === 'quant_ml_gbdt' || arch === 'quant_hl_cascade') {
            if (perpEx.size === 0) {
                blockedSymbols.push({ sym: rawSym, reasonZh: '币对已关永续合约', reasonEn: 'Perp Off' });
            } else {
                activeSymbols.push(rawSym);
            }
        } else {
            activeSymbols.push(rawSym);
        }
    }

    return { activeSymbols, blockedSymbols };
}

const EXCHANGE_ANCHOR_TIER_RANK = {
    binance: 0,
    okx: 1,
    bybit: 2,
    hyperliquid: 2,
    astralx: 3,
    hotcoin: 3
};

/**
 * 判断策略模型是否属于需要区分「主交易所 + 套利交易所」的跨所双边策略。
 * @param {string} arch 策略模型枚举键名
 * @returns {boolean}
 */
function isCrossExchangeArchetype(arch) {
    return arch === 'spatial_taker_taker'
        || arch === 'spatial_maker_taker'
        || arch === 'vip_volume_rebalance_assist'
        || arch === 'dislocation_wick_sniper';
}

function isMultiVenueMeshArchetype(arch) {
    return arch === 'perp_spatial_taker'
        || arch === 'perp_basis_mean_reversion'
        || arch === 'cross_perp_funding_arb';
}

/**
 * 解析策略实例的主交易所账户与套利目标账户列表（兼容未显式填写主从字段的存量记录，按主流所深度优先级自动推断主所）。
 * @param {object} inst 策略实例对象
 * @param {Map<string, object>} accMap 账户字典
 * @returns {{isCross: boolean, primaryId: string, targetIds: Array<string>, allIds: Array<string>}}
 */
function resolveInstanceAccountRoles(inst, accMap) {
    const isCross = isCrossExchangeArchetype(inst?.archetype);
    const rawAll = Array.isArray(inst?.account_ids) ? inst.account_ids.filter(Boolean) : [];
    if (!isCross) {
        return { isCross: false, primaryId: '', targetIds: [], allIds: rawAll };
    }

    let primaryId = (inst?.primary_account_id || '').trim();
    if (!primaryId && rawAll.length) {
        primaryId = [...rawAll].sort((a, b) => {
            const exA = String(accMap.get(a)?.exchange || '').toLowerCase();
            const exB = String(accMap.get(b)?.exchange || '').toLowerCase();
            const rA = EXCHANGE_ANCHOR_TIER_RANK[exA] ?? 99;
            const rB = EXCHANGE_ANCHOR_TIER_RANK[exB] ?? 99;
            return rA - rB;
        })[0];
    }

    const rawTargets = (Array.isArray(inst?.target_account_ids) && inst.target_account_ids.length)
        ? inst.target_account_ids
        : rawAll;
    const primaryEx = accMap.get(primaryId)?.exchange;
    const targetIds = rawTargets.filter(id => {
        if (!id || id === primaryId) return false;
        const ex = accMap.get(id)?.exchange;
        return !primaryEx || !ex || ex !== primaryEx;
    });
    const allIds = Array.from(new Set([primaryId, ...targetIds].filter(Boolean)));
    return { isCross: true, primaryId, targetIds, allIds };
}

const ADMIN_ALGO_META = {
    cross_funding: { zh: '跨所双永续费率差', en: 'Cross-Perp Funding', tag: 'tag-positive' },
    perp_spatial: { zh: '跨所双永续价差', en: 'Dual-Perp Spatial', tag: 'tag-cyan' },
    maker_taker: { zh: '主从被动挂单对冲', en: 'Lead-Lag Maker-Taker', tag: 'tag-cyan' },
    basis_mr: { zh: '永续基差均值回归', en: 'Perp Z-Score Mean-Rev', tag: 'tag-cyan' },
    spatial_spot: { zh: '跨所现货双边吃单', en: 'Cross-CEX Spot Taker', tag: '' },
    spot_funding: { zh: '同所期现吃资金费', en: 'Spot-Perp Funding', tag: 'tag-positive' },
    stable_bridge: { zh: '稳定币桥梁汇率', en: 'Stablecoin Bridge FX', tag: 'tag-positive' },
    triangular: { zh: '单所三角汇率闭环', en: 'Triangular Cycle', tag: '' },
    dislocation: { zh: '主从盘插针狙击', en: 'Dislocation Sniper', tag: 'tag-warning' },
    quant_xs: { zh: '量化-多空截面强弱对冲', en: 'Quant Cross-Sectional L/S', tag: 'tag-positive' },
    quant_obi: { zh: '量化-微观盘口失衡反转', en: 'Quant Micro OBI Reversal', tag: 'tag-cyan' },
    quant_breakout: { zh: '量化-波动率突破共振 CTA', en: 'Quant Volatility Breakout', tag: 'tag-warning' },
    quant_ml: { zh: '量化-机器学习自进化 GBDT', en: 'Quant Self-Evolving GBDT', tag: 'tag-positive' },
    quant_hl_cascade: { zh: '量化-链上强平瀑布反转', en: 'Quant On-Chain OI Cascade', tag: 'tag-warning' }
};

function renderAdminAlgorithmLeaderboard(algoStats) {
    const tb = document.getElementById('adm-algo-leaderboard-tbody');
    if (!tb) return;
    const rows = (Array.isArray(algoStats) && algoStats.length > 0)
        ? algoStats
        : Object.entries(ADMIN_ALGO_META).map(([key, m]) => ({
            algorithm_key: key,
            label_zh: m.zh,
            label_en: m.en,
            opportunities_count: 0,
            share_pct: '0.0',
            avg_net_edge_bps: '0.00',
            max_net_edge_bps: '0.00',
            cumulative_expected_profit_usd: '0.0000',
            top_symbol: null,
            last_detected_at_ms: null
        }));
    const activeCnt = rows.filter(r => Number(r.opportunities_count || 0) > 0).length;
    const totalHits = rows.reduce((s, r) => s + Number(r.opportunities_count || 0), 0);
    setText('adm-algo-leaderboard-meta', t(
        `已纳入 14 大算法（9 套套利 + 4 套规则量化 + 1 套自进化 GBDT）对比 · ${activeCnt} 类算法累计捕获 ${totalHits} 次机会`,
        `14 Algorithms (9 Arbitrage + 4 Rule Quant + 1 Auto-GBDT) · ${activeCnt} active captured ${totalHits} signals`
    ));

    setHtml(tb, rows.map((r, idx) => {
        const cnt = Number(r.opportunities_count || 0);
        const share = Math.min(100, Math.max(0, Number(r.share_pct || 0)));
        const meta = ADMIN_ALGO_META[r.algorithm_key] || { zh: r.label_zh, en: r.label_en, tag: '' };
        const title = isEn() ? (r.label_en || meta.en) : (r.label_zh || meta.zh);
        const rankBadge = cnt > 0 && idx === 0
            ? `<span class="tag tag-positive">#1 ${t('最多机会', 'Top Volume')}</span>`
            : `<span class="mono muted">#${idx + 1}</span>`;
        return `<tr>
            <td>${rankBadge}</td>
            <td><span class="tag ${meta.tag}"><strong>${escapeHtml(title)}</strong></span></td>
            <td style="min-width:170px;">
                <div style="display:flex;justify-content:space-between;margin-bottom:4px;font-variant-numeric:tabular-nums;">
                    <strong>${cnt} ${t('次', 'hits')}</strong>
                    <span class="muted">${fmtNum(share, 1)}%</span>
                </div>
                <div class="progress-track"><div class="progress-fill ${cnt > 0 ? 'green' : ''}" style="width:${share}%;"></div></div>
            </td>
            <td class="num ${cnt > 0 ? 'pos' : 'muted'}">${cnt > 0 ? `+${fmtNum(r.avg_net_edge_bps, 2)} bps` : '—'}</td>
            <td class="num ${cnt > 0 ? 'pos' : 'muted'}">${cnt > 0 ? `+${fmtNum(r.max_net_edge_bps, 2)} bps` : '—'}</td>
            <td class="num ${cnt > 0 ? 'pos' : 'muted'}"><strong>${cnt > 0 ? `+$${fmtNum(r.cumulative_expected_profit_usd, 2)}` : '$0.00'}</strong></td>
            <td class="mono">${r.top_symbol ? escapeHtml(r.top_symbol) : '<span class="muted">—</span>'}</td>
            <td class="mono muted">${r.last_detected_at_ms ? fmtTime(r.last_detected_at_ms) : '—'}</td>
        </tr>`;
    }).join(''));
}

/**
 * 一键部署全部 14 套套利与量化算法的零下单 ShadowPaper 观测矩阵（含 Hyperliquid 链上强平瀑布与跨资产币对）。
 */
async function deployObservationMatrix() {
    try {
        const res = await apiFetch('/api/admin/strategies/deploy-observation-matrix', {
            method: 'POST',
            body: JSON.stringify({ max_usdt_pairs: 24 })
        });
        const rep = res?.report || {};
        const usdtCnt = (rep.usdt_symbols_activated || []).length;
        const crossCnt = (rep.cross_and_stable_symbols_activated || []).length;
        const instCnt = (rep.observation_instances_deployed || []).length;
        showToast(t(
            `已部署 ${instCnt} 套算法影子观测实例（0 下单），覆盖 ${usdtCnt} 个活跃 USDT 币对 + ${crossCnt} 个交叉/稳定币桥梁对`,
            `Deployed ${instCnt} ShadowPaper observation algorithms across ${usdtCnt} USDT pairs + ${crossCnt} cross/stable pairs`
        ));
        if (latestState) {
            if (Array.isArray(res.rules)) latestState.rules = res.rules;
            if (Array.isArray(res.instances)) latestState.instances = res.instances;
            if (Array.isArray(res.algorithm_stats)) latestState.algorithm_stats = res.algorithm_stats;
            if (res.subscriptions) latestState.subscriptions = res.subscriptions;
            setText('badge-instances', (latestState.instances || []).length);
            renderAdminInstances(latestState.instances || []);
            renderAdminAlgorithmLeaderboard(latestState.algorithm_stats || []);
            applyRbacUiLocks();
        }
    } catch (e) {
        showToast(String(e?.message || e), true);
    }
}

/**
 * 渲染嵌入式列式 Parquet 特征库进度、到期真实扣费模拟验真表与一键下载列表。
 * @param {object} fsSnap 特征库与量化验真状态快照
 */
function renderAdminQuantFeatureStore(fsSnap) {
    if (!document.getElementById('adm-quant-feature-panel')) return;
    const fs = fsSnap || {};
    const rowsTotal = Number(fs.matured_rows_flushed_total || 0);
    const diskMb = Number(fs.total_disk_bytes || 0) / (1024 * 1024);
    const files = Array.isArray(fs.files) ? fs.files : [];
    const pending = Number(fs.pending_alignment_rows || 0);
    const tracked = Number(fs.active_symbols_tracked || 0);
    const cols = Number(fs.feature_columns_count || 30);

    setText('adm-qfs-rows', rowsTotal.toLocaleString());
    setText('adm-qfs-cols', t(
        `${cols} 列 (22 维特征 + 5 维真实扣费标签) · 追踪 ${tracked} 个 USDT 合约`,
        `${cols} Cols (22 Features + 5 Post-Fee Labels) · ${tracked} Perp Pairs`
    ));
    setText('adm-qfs-disk', `${fmtNum(diskMb, 2)} MB`);
    setText('adm-qfs-files-cnt', t(
        `${files.length} 个按日 Parquet 文件 · 零 PostgreSQL 膨胀`,
        `${files.length} Daily Parquet Files · Zero PG Bloat`
    ));
    setText('adm-qfs-pending', pending.toLocaleString());
    setText('adm-qfs-cadence', t(
        `每 ${fs.sample_interval_secs || 15}s 采样 · 满 ${Math.round((fs.label_horizon_secs || 900) / 60)}m 对齐后顺序刷盘`,
        `Every ${fs.sample_interval_secs || 15}s · Flushes after ${Math.round((fs.label_horizon_secs || 900) / 60)}m label alignment`
    ));

    const ml = fs.ml_auto_train || {};
    const mlGen = Number(ml.active_generation || 0);
    const minReq = Number(ml.min_train_rows_required || 1200);
    if (ml.training_in_progress) {
        setText('adm-ml-stage-tag', t('训练中...', 'Training...'));
        setClass('adm-ml-stage-tag', 'tag tag-cyan');
    } else if (mlGen > 0) {
        setText('adm-ml-stage-tag', t('已热加载上线', 'Live Active'));
        setClass('adm-ml-stage-tag', 'tag tag-positive');
    } else if (ml.stage === 'rejected_oos') {
        setText('adm-ml-stage-tag', t('门禁已拦截', 'OOS Held'));
        setClass('adm-ml-stage-tag', 'tag tag-warning');
    } else {
        setText('adm-ml-stage-tag', `${Math.min(100, Math.round((rowsTotal * 100) / Math.max(1, minReq)))}%`);
        setClass('adm-ml-stage-tag', 'tag tag-cyan');
    }
    setText('adm-ml-gen', mlGen > 0 ? `v${mlGen}` : `${rowsTotal.toLocaleString()} / ${minReq.toLocaleString()}`);
    setText('adm-ml-oos-sub', mlGen > 0
        ? t(
            `样本外胜率 ${fmtNum(ml.last_oos_win_rate_pct, 1)}% · 笔均 ${Number(ml.last_oos_avg_net_bps || 0) >= 0 ? '+' : ''}${fmtNum(ml.last_oos_avg_net_bps, 2)} bps`,
            `OOS Win ${fmtNum(ml.last_oos_win_rate_pct, 1)}% · Avg ${fmtNum(ml.last_oos_avg_net_bps, 2)} bps`
        )
        : t(`满 ${minReq.toLocaleString()} 条自动首训 · 每 6h 滚动重训`, `Auto-trains at ${minReq.toLocaleString()} rows · 6h cadence`));
    const topFeats = Array.isArray(ml.top_features) && ml.top_features.length
        ? ` · Top: ${ml.top_features.slice(0, 3).map(f => `${f.feature_name}(${fmtNum(f.importance_pct, 0)}%)`).join(', ')}`
        : '';
    setText('adm-ml-gate-strip', `${ml.gate_summary || ''}${topFeats}`);
    setText('adm-quant-fs-badge', mlGen > 0
        ? t(`GBDT v${mlGen} 运行中`, `GBDT v${mlGen} Active`)
        : t('自动采集中', 'Auto-Collecting'));

    const paperRows = Array.isArray(fs.quant_paper_stats) ? fs.quant_paper_stats : [];
    setHtml('adm-quant-paper-tbody', paperRows.length ? paperRows.map(p => {
        const closed = Number(p.closed_trades || 0);
        const pnl = Number(p.cumulative_realized_pnl_usd || 0);
        const avgBps = Number(p.avg_realized_net_bps || 0);
        const pnlCls = closed === 0 ? 'muted' : (pnl >= 0 ? 'pos' : 'neg');
        const title = isEn() ? (p.label_en || p.algorithm_key) : (p.label_zh || p.algorithm_key);
        return `<tr>
            <td><strong>${escapeHtml(title)}</strong></td>
            <td class="num mono">${Math.max(1, Math.round(Number(p.horizon_secs || 900) / 60))}m</td>
            <td class="num">${Number(p.signals_emitted || 0)}</td>
            <td class="num cyan-text">${Number(p.open_tickets || 0)}</td>
            <td class="num"><strong>${closed}</strong></td>
            <td class="num ${closed > 0 ? 'pos' : 'muted'}">${closed > 0 ? `${fmtNum(p.win_rate_pct, 1)}%` : '—'}</td>
            <td class="num ${pnlCls}">${closed > 0 ? `${avgBps >= 0 ? '+' : ''}${fmtNum(avgBps, 2)} bps` : '—'}</td>
            <td class="num ${pnlCls}"><strong>${closed > 0 ? `${pnl >= 0 ? '+' : ''}$${fmtNum(pnl, 4)}` : '$0.0000'}</strong></td>
        </tr>`;
    }).join('') : `<tr><td colspan="8" class="muted">${t('等待执行节点上报量化策略到期验真统计（每 15 秒刷新）...', 'Waiting for worker quant markout verification telemetry...')}</td></tr>`);

    if (!files.length) {
        setHtml('adm-quant-files-strip', `<span class="muted">${t('首批特征快照正在等待 15 分钟远期真实收益标签对齐，满批后将自动生成 features_YYYY-MM-DD.parquet 并在此开放一键下载。', 'First batch of snapshots is awaiting 15m forward return alignment; Parquet download buttons appear automatically once flushed.')}</span>`);
    } else {
        const btns = files.slice(0, 5).map(f => {
            const kb = Math.max(1, Math.round(Number(f.size_bytes || 0) / 1024));
            const safeFile = escapeHtml(f.file_name);
            return `<button type="button" class="btn btn-xs btn-tinted" onclick="downloadQuantParquetFile('${safeFile}')">⬇ ${t('下载', 'Download')} ${safeFile} (${Number(f.rows_count || 0).toLocaleString()} ${t('行', 'rows')} · ${kb} KB)</button>`;
        }).join(' ');
        setHtml('adm-quant-files-strip', `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;"><span class="muted">${t('离线 LightGBM 训练数据包：', 'Offline LightGBM Datasets:')}</span>${btns}</div>`);
    }
}

/**
 * 手动触发服务端纯 Rust 直方图 GBDT 自动训练与样本外盲测门禁校验。
 */
async function triggerQuantAutoTrain() {
    try {
        const res = await apiFetch('/api/admin/quant/auto-train', {
            method: 'POST',
            body: JSON.stringify({})
        });
        if (res?.feature_store && latestState) {
            latestState.quant_feature_store = res.feature_store;
            renderAdminQuantFeatureStore(res.feature_store);
        }
        const msg = res?.ml_auto_train?.gate_summary
            || res?.message
            || t('已触发 GBDT 训练与样本外门禁校验', 'Triggered GBDT training & OOS gate validation');
        showToast(msg);
    } catch (e) {
        showToast(String(e?.message || e), true);
    }
}

/**
 * 通过管理会话鉴权下载指定的本地列式 Apache Parquet 特征样本文件。
 * @param {string} fileName 单段 Parquet 文件名
 */
async function downloadQuantParquetFile(fileName) {
    try {
        const res = await fetch(`${adminApiOrigin}/api/admin/quant/feature-store/download/${encodeURIComponent(fileName)}`, {
            headers: sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        showToast(t(`已下载列式特征文件 ${fileName}`, `Downloaded Parquet file ${fileName}`));
    } catch (e) {
        showToast(String(e?.message || e), true);
    }
}

/**
 * 计算策略运行阶段的排序优先级，确保正式实盘与小额试跑策略在策略列表中始终置顶展示。
 * @param {string} stage 阶段标识
 * @returns {number}
 */
function stageSortRank(stage) {
    if (stage === 'production_live') return 0;
    if (stage === 'canary_live') return 1;
    if (stage === 'shadow_paper') return 2;
    return 3;
}

/**
 * 格式化单套策略绑定交易所的实时网络延迟胶囊标签。
 * @param {Array} rtts `[exchange, rtt_ms]` 二元组列表
 * @returns {string}
 */
function formatMonitorRttPills(rtts) {
    if (!Array.isArray(rtts) || rtts.length === 0) {
        return `<span class="tag mono">${t('延迟待上报', 'RTT Pending')}</span>`;
    }
    return rtts.map(pair => {
        const ex = Array.isArray(pair) ? pair[0] : pair.exchange;
        const ms = Number(Array.isArray(pair) ? pair[1] : pair.rtt_ms);
        const cls = ms <= 5 ? 'tag-positive' : (ms <= 25 ? 'tag-cyan' : 'tag-warning');
        return `<span class="tag ${cls} mono">${escapeHtml(String(ex).toUpperCase())} ${ms}ms</span>`;
    }).join('');
}

/**
 * 计算单套策略最近盘口差价距离开单净利门槛的进度百分比与可读状态诊断说明。
 * @param {object} lv 单策略运行实况视图
 * @returns {{pct: number, ready: boolean, topLabel: string, hintText: string}}
 */
function describeLiveTriggerProximity(lv) {
    const minBps = Math.max(0.1, Number(lv.min_net_spread_bps || 8));
    const bestBps = lv.best_candidate_edge_bps != null ? Number(lv.best_candidate_edge_bps) : null;
    const lastBps = lv.last_candidate_edge_bps != null ? Number(lv.last_candidate_edge_bps) : null;
    const refBps = bestBps ?? lastBps ?? 0;
    const pct = Math.max(0, Math.min(100, (Math.max(0, refBps) / minBps) * 100));
    const ready = bestBps != null && bestBps >= minBps;

    const topLabel = bestBps != null
        ? t(
            `峰值 ${bestBps >= 0 ? '+' : ''}${fmtNum(bestBps, 2)} bps · ${lv.best_candidate_symbol || '--'} / 门槛 +${fmtNum(minBps, 2)} bps`,
            `Peak ${bestBps >= 0 ? '+' : ''}${fmtNum(bestBps, 2)} bps (${lv.best_candidate_symbol || '--'}) / Trigger +${fmtNum(minBps, 2)} bps`
        )
        : t(
            `暂无同路由候选差价 / 开单门槛 +${fmtNum(minBps, 2)} bps`,
            `Scanning Orderbooks / Trigger +${fmtNum(minBps, 2)} bps`
        );

    let hintText;
    if (Number(lv.filled_trades_count || 0) > 0) {
        hintText = t(
            `已达标触发 ${lv.qualified_triggers_count} 次，实盘成交 ${lv.filled_trades_count} 笔（最近成交: ${fmtTime(lv.last_execution_at_ms)}）。`,
            `Triggered ${lv.qualified_triggers_count} times with ${lv.filled_trades_count} live fills (last fill ${fmtTime(lv.last_execution_at_ms)}).`
        );
    } else if (lastBps != null) {
        const gap = Math.max(0, minBps - lastBps);
        hintText = gap > 0
            ? t(
                `毫秒级盯盘中：已捕获 ${lv.candidates_scanned_count} 次双所正差价（最近 ${fmtTime(lv.last_candidate_at_ms)} ${lv.last_candidate_symbol || ''} +${fmtNum(lastBps, 2)} bps，距开单线还差 ${fmtNum(gap, 2)} bps，未达标不盲目下单）。`,
                `Scanning live books: ${lv.candidates_scanned_count} positive spreads observed (latest ${lv.last_candidate_symbol || ''} +${fmtNum(lastBps, 2)} bps, ${fmtNum(gap, 2)} bps below trigger — standing by to avoid fee drag).`
            )
            : t(
                `最近候选 ${lv.last_candidate_symbol || ''} 达 +${fmtNum(lastBps, 2)} bps 已跨过开单线，正在校验盘口深度与双所余额准备执行。`,
                `Latest signal ${lv.last_candidate_symbol || ''} (+${fmtNum(lastBps, 2)} bps) cleared trigger threshold; checking depth & margin gates.`
            );
    } else {
        hintText = t(
            `节点已就绪并持续比对 ${lv.symbols_count} 个监控币对实时盘口；当双所扣费净差价出现脉冲时将在此实时展示进度。`,
            `Worker online and scanning ${lv.symbols_count} pairs; spread proximity updates automatically as cross-venue edges appear.`
        );
    }
    return { pct, ready, topLabel, hintText };
}

const SPOT_STRATEGY_ARCHETYPES = new Set([
    'spatial_taker_taker',
    'derivatives_funding_lifecycle',
    'auto_graph_triangular',
    'stablecoin_bridge_fx',
    'vip_volume_rebalance_assist',
    'dislocation_wick_sniper'
]);

const PURE_SPOT_ARCHETYPES = new Set([
    'spatial_taker_taker',
    'auto_graph_triangular',
    'stablecoin_bridge_fx',
    'vip_volume_rebalance_assist'
]);

/**
 * 判断指定策略模型是否涉及现货资产持仓或买卖。
 * @param {string} archetype 策略模型标识
 * @returns {boolean}
 */
function isSpotStrategyArchetype(archetype) {
    return SPOT_STRATEGY_ARCHETYPES.has(String(archetype || '').toLowerCase());
}

/**
 * 判断指定策略模型是否涉及永续合约仓位。
 * @param {string} archetype 策略模型标识
 * @returns {boolean}
 */
function isPerpStrategyArchetype(archetype) {
    return !PURE_SPOT_ARCHETYPES.has(String(archetype || '').toLowerCase());
}

/**
 * 渲染单套策略的独立亏损保护进度条或已触发停机告警卡片（内容层遵循标准实心背景与 >=4.5:1 对比度）。
 * @param {object} lv 策略运行视图对象
 * @returns {string}
 */
function buildLiveLossGuardSectionHtml(lv) {
    const maxLoss = Number(lv.max_loss_usd || 0);
    const curLoss = Math.max(0, Number(lv.current_tracked_loss_usd || 0));
    const actTxt = lv.loss_protection_action === 'stop_only'
        ? t('仅自动停跑', 'Auto-Stop Only')
        : t('自动停跑并平仓/卖出', 'Auto-Stop & Unwind');
    if (lv.loss_guard_tripped) {
        const reason = lv.loss_guard_reason || t('已达到该策略配置的亏损保护阈值', 'Strategy loss threshold reached');
        return `<div class="loss-guard-alert-banner" role="alert">
            <div>
                <div class="loss-guard-alert-title">${t('单策略独立亏损保护已触发停机', 'Per-Strategy Loss Guard Tripped')}</div>
                <div class="loss-guard-alert-desc">${escapeHtml(reason)}</div>
            </div>
        </div>`;
    }
    if (maxLoss <= 0) {
        return `<div class="live-proximity-hint">${t('亏损保护未设限', 'No loss limit')}</div>`;
    }
    const pct = Math.min(100, (curLoss / maxLoss) * 100);
    const warningPercent = 60;
    const dangerPercent = 85;
    let barCls = 'loss-ok';
    let txtCls = 'pos';
    if (pct >= dangerPercent) {
        barCls = 'loss-danger';
        txtCls = 'neg';
    } else if (pct >= warningPercent) {
        barCls = 'loss-warn';
        txtCls = 'warn-text';
    }
    return `<div class="live-proximity-box">
        <div class="live-proximity-top">
            <span>${t(`亏损保护 · ${actTxt}`, `Loss Protection (${actTxt})`)}</span>
            <span class="mono ${txtCls}">${t('当前亏损', 'Loss')} $${fmtNum(curLoss, 2)} / $${fmtNum(maxLoss, 2)}</span>
        </div>
        <div class="live-prog-track"><div class="live-prog-fill ${barCls}" style="width:${pct.toFixed(1)}%;"></div></div>
    </div>`;
}


/**
 * 根据策略持仓类型生成可用的编辑、平仓与卖出操作，按钮继续受交易权限约束。
 * @param {object} lv 策略运行快照
 * @returns {string} 操作区 HTML
 */
function renderLiveManagementActions(lv) {
    const usesSpot = lv.uses_spot ?? isSpotStrategyArchetype(lv.archetype);
    const usesPerp = lv.uses_perp ?? isPerpStrategyArchetype(lv.archetype);
    const id = escapeHtml(lv.instance_id);
    const close = usesPerp ? `
        <button type="button" class="btn btn-xs btn-danger" data-perm="strategy_edit"
                data-id="${id}" onclick="closeInstancePositions(this.dataset.id)">${t('一键平仓', 'Close All')}</button>` : '';
    const sell = usesSpot ? `
        <button type="button" class="btn btn-xs btn-danger" data-perm="strategy_edit"
                data-id="${id}" onclick="sellInstanceSpot(this.dataset.id)">${t('一键卖出', 'Sell Spot')}</button>` : '';
    return `<div class="live-actions">
        <button type="button" class="btn btn-xs" data-id="${id}" onclick="openInstanceModal(this.dataset.id)">${t('调整参数', 'Edit')}</button>
        ${close}${sell}
    </div>`;
}

/**
 * 按当前启用和保护状态生成策略启停按钮。
 * @param {object} lv 策略运行快照
 * @returns {string} 带策略编辑权限标记的启停按钮
 */
function renderStrategyToggle(lv) {
    const running = isStrategyRunning(lv);
    let label = running ? t('停止策略', 'Stop') : t('启动策略', 'Start');
    if (lv.loss_guard_tripped) label = t('解除保护并启动', 'Re-arm & Start');
    return `<button type="button" class="btn btn-xs ${running ? 'btn-warn' : 'btn-success'}" data-perm="strategy_edit"
        data-id="${escapeHtml(lv.instance_id)}" onclick="toggleInstanceEnabled(this.dataset.id, ${!running})">${label}</button>`;
}

/**
 * 判断快照中的策略是否启用且未触发独立亏损停机。
 * @param {object} lv 策略运行快照
 * @returns {boolean} 当前是否处于运行状态
 */
function isStrategyRunning(lv) {
    return lv.enabled !== false && !lv.loss_guard_tripped;
}

/**
 * 列表展示策略状态、门槛和执行节点，详情页补充延迟与资金配额。
 * @param {object} lv 实盘策略快照
 * @param {boolean} inDetail 详情页直接显示诊断内容
 * @returns {string} 策略运行卡片 HTML
 */
function renderSingleLiveStrategyCard(lv, inDetail = false) {
    const safeId = escapeHtml(lv.instance_id);
    const pnl = Number(lv.realized_pnl_usd || 0);
    const prox = describeLiveTriggerProximity(lv);
    const stopped = !isStrategyRunning(lv);
    const status = stopped ? t('已停机', 'Stopped') : t('运行中', 'Running');
    const stage = lv.stage === 'production_live' ? t('正式实盘', 'Production') : stageLabel(lv.stage);
    const pending = stopped ? t('已释放租约', 'Lease released') : t('待分配节点', 'Pending worker');
    const worker = lv.assigned_node_id || pending;
    const region = lv.assigned_region ? ` · ${lv.assigned_region}` : '';
    const warning = !stopped && !lv.node_online
        ? `<span class="tag tag-warning">${lv.assigned_node_id ? t('节点离线', 'Offline') : t('待分配节点', 'Pending worker')}</span>`
        : '';
    const info = inDetail ? `<div class="live-diagnostics">
        <div class="live-node-strip">
            <span class="mono">${safeId} · ${escapeHtml(archLabel(lv.archetype))}</span>
            <span class="mono">${escapeHtml(worker + region)}</span>
            ${formatMonitorRttPills(lv.venue_rtts_ms)}
        </div>
        <div class="live-metrics-grid">
            <span>${t('单笔 / 配额', 'Order / Cap')} <b>$${fmtNum(lv.order_notional_usd, 0)} / $${fmtNum(lv.allocated_capital_usd, 0)}</b></span>
            <span>${t('扫描 / 达标', 'Scanned / Hit')} <b>${lv.candidates_scanned_count} / ${lv.qualified_triggers_count}</b></span>
            <span>${t('监控币对', 'Pairs')} <b>${lv.symbols_count}</b></span>
        </div>
        ${stopped ? '' : `<p class="live-proximity-hint">${escapeHtml(prox.hintText)}</p>`}
    </div>` : '';
    return `<article class="live-strat-card" data-strategy="${safeId}">
        <div class="live-strat-head">
            <div>
                <h3 class="live-strat-title">${inDetail ? t('运行概况', 'Summary') : escapeHtml(localizeName(lv.name))}</h3>
                <div class="live-stage">
                    <span class="${stopped ? 'neg' : 'pos'}">${status}</span>
                    <span>${escapeHtml(stage)}</span>${warning}
                </div>
            </div>
            <div class="live-return">
                <strong class="${pnl >= 0 ? 'pos' : 'neg'}">
                    <small>${t('净盈亏', 'PnL')}</small> ${pnl >= 0 ? '+' : '-'}$${fmtNum(Math.abs(pnl), 4)}
                </strong>
                <span>${t('成交 / 回滚', 'Fills / rollbacks')} ${lv.filled_trades_count} / ${lv.rolled_back_trades_count}</span>
            </div>
        </div>
        <div class="live-proximity-box">
            <div class="live-proximity-top">${escapeHtml(prox.topLabel)}</div>
            <div class="live-prog-track"><div class="live-prog-fill ${prox.ready ? 'ready' : ''}" style="width:${prox.pct.toFixed(1)}%"></div></div>
        </div>
        ${buildLiveLossGuardSectionHtml(lv)}
        ${inDetail ? info : `<div class="live-footer">
            <span class="live-worker muted">${escapeHtml(worker)}</span>
            <div class="live-actions">
                ${renderStrategyToggle(lv)}
                <button type="button" class="btn btn-xs btn-tinted strategy-link" data-id="${safeId}" onclick="openStrategyPage(this.dataset.id)">
                    ${t('策略详情', 'Details')}
                </button>
            </div>
        </div>`}
    </article>`;
}

/**
 * 渲染实盘对冲持仓表格（优先展示从交易所直接同步的真实合约仓位详情，同时合并策略级 HedgedPosition）。
 * @param {Array<object>} positions 策略级对冲持仓列表
 * @param {Array<object>} wallets 交易所钱包快照列表
 * @param {object} exchangeLedger 交易所真实同步账本快照
 * @returns {number} 活跃持仓总数
 */
function renderAdminLivePositionsTable(positions, wallets, exchangeLedger) {
    const openPos = (positions || []).filter(p => p.status === 'open');
    const rows = openPos.map(p => {
        const net = Number(p.net_pnl_usd || 0);
        return `<tr>
            <td>${recordMarket(p)}</td>
            <td class="mono">$${fmtNum(p.entry_spot_price, 4)} → $${fmtNum(p.current_spot_price, 4)}</td>
            <td class="mono">$${fmtNum(p.entry_perp_price, 4)} → $${fmtNum(p.current_perp_price, 4)}</td>
            <td class="num mono">$${fmtNum(p.notional_usd, 2)}</td>
            <td class="num mono pos">+$${fmtNum(p.accrued_funding_usd, 4)}</td>
            <td class="num mono ${net >= 0 ? 'pos' : 'neg'}">${net >= 0 ? '+' : ''}$${fmtNum(net, 4)}</td>
            <td><span class="tag tag-positive">${t('对冲持仓中', 'OPEN HEDGED')}</span></td>
        </tr>`;
    });

    const syncedPositions = exchangeLedger?.positions || [];
    if (syncedPositions.length > 0) {
        for (const sp of syncedPositions) {
            const upnl = Number(sp.unrealized_pnl_usd || 0);
            const fund = Number(sp.cumulative_funding_usd || 0);
            const isLong = String(sp.direction).toUpperCase() === 'LONG';
            const legTxt = `${escapeHtml(String(sp.exchange).toUpperCase())} ${sp.quantity} ($${fmtNum(sp.entry_price, 4)} → $${fmtNum(sp.mark_price, 4)})`;
            rows.push(`<tr>
                <td><strong>${escapeHtml(sp.symbol)}</strong><div class="muted" style="font-size:0.75rem;">${escapeHtml(String(sp.exchange).toUpperCase())} · ${sp.leverage}x ${escapeHtml(sp.margin_mode)}</div></td>
                <td class="mono">${isLong ? legTxt : '--'}</td>
                <td class="mono">${!isLong ? legTxt : '--'}</td>
                <td class="num mono">$${fmtNum(sp.notional_usd, 2)}</td>
                <td class="num mono ${fund >= 0 ? 'pos' : 'neg'}">${fund >= 0 ? '+' : ''}$${fmtNum(fund, 4)}</td>
                <td class="num mono ${upnl >= 0 ? 'pos' : 'neg'}"><strong>${upnl >= 0 ? '+' : ''}$${fmtNum(upnl, 4)}</strong></td>
                <td><span class="tag tag-positive">${t('交易所实盘仓位', 'EXCHANGE LIVE')}</span></td>
            </tr>`);
        }
    } else {
        for (const w of (wallets || [])) {
            for (const [sym, qtyRaw] of Object.entries(w.perp_positions || {})) {
                const qty = Number(qtyRaw || 0);
                if (Math.abs(qty) <= 1e-7) continue;
                rows.push(`<tr>
                    <td><strong>${escapeHtml(sym)}</strong><div class="muted" style="font-size:0.75rem;">${t('交易所实时永续仓位', 'Exchange Live Perp')}</div></td>
                    <td class="mono">${qty > 0 ? `${escapeHtml(String(w.exchange).toUpperCase())} LONG ${qty}` : '--'}</td>
                    <td class="mono">${qty < 0 ? `${escapeHtml(String(w.exchange).toUpperCase())} SHORT ${Math.abs(qty)}` : '--'}</td>
                    <td class="num mono">--</td>
                    <td class="num mono">--</td>
                    <td class="num mono">--</td>
                    <td><span class="tag tag-cyan">${t('账户实时同步', 'SYNCED')}</span></td>
                </tr>`);
            }
        }
    }

    setText('adm-live-pos-meta', String(rows.length));
    const empty = t('当前没有在途仓位', 'No open positions');
    setLabeledRows('adm-live-positions-tbody', rows.join('') || `<tr><td colspan="7" class="muted">${empty}</td></tr>`);
    return rows.length;
}

/**
 * 格式化成交回报的双腿或多腿成交明细摘要。
 * @param {Array<object>} legs 成交腿数组
 * @returns {string}
 */
function formatExecutionLegsHtml(legs) {
    if (!Array.isArray(legs) || legs.length === 0) return '<span class="muted">--</span>';
    return legs.map(l => {
        const sideCls = l.side === 'buy' ? 'pos' : 'cyan-text';
        return `<span class="mono" style="margin-right:10px;"><strong class="${sideCls}">${escapeHtml(String(l.side).toUpperCase())}</strong> ${escapeHtml(String(l.exchange).toUpperCase())} ${escapeHtml(l.symbol)} @ $${fmtNum(l.avg_fill_price, 4)} × ${l.filled_qty}</span>`;
    }).join('<br/>');
}

/**
 * 渲染实盘策略专属的双边成交与回滚流水表。
 * @param {Array<object>} liveList 实盘策略视图列表
 */
function renderAdminLiveExecutionsTable(liveList, exchangeLedger) {
    const merged = [];
    for (const lv of (liveList || [])) {
        for (const ex of (lv.recent_executions || [])) {
            merged.push({ kind: 'bot', ts: Number(ex.timestamp_ms || 0), stratName: lv.name, stratId: lv.instance_id, exec: ex });
        }
    }
    if (merged.length === 0 && Array.isArray(exchangeLedger?.trades)) {
        for (const tr of exchangeLedger.trades.slice(0, 20)) {
            merged.push({ kind: 'venue_trade', ts: Number(tr.timestamp_ms || 0), trade: tr });
        }
    }
    merged.sort((a, b) => b.ts - a.ts);

    const visibleRows = merged.slice(0, 25);
    setText('adm-live-exec-meta', t(`最近 ${visibleRows.length}`, `Last ${visibleRows.length}`));
    setLabeledRows('adm-live-execs-tbody', visibleRows.map(row => {
        if (row.kind === 'venue_trade') {
            const tr = row.trade;
            const pnl = Number(tr.realized_pnl_usd || 0);
            const sideCls = tr.side === 'buy' ? 'pos' : 'cyan-text';
            return `<tr>
                <td class="mono muted">${fmtTime(tr.timestamp_ms)}</td>
                <td><strong>${escapeHtml(String(tr.exchange).toUpperCase())} ${t('交易所成交同步', 'Exchange Fill')}</strong><div class="mono muted" style="font-size:0.75rem;">#${escapeHtml(tr.trade_id)}</div></td>
                <td class="mono"><strong class="${sideCls}">${escapeHtml(String(tr.side).toUpperCase())}</strong> ${escapeHtml(tr.symbol)} (${escapeHtml(tr.role)}) @ $${fmtNum(tr.price, 4)} × ${tr.qty}</td>
                <td class="num mono">--</td>
                <td class="num mono">${fmtNum(tr.fee, 5)} ${escapeHtml(tr.fee_asset)}</td>
                <td class="num mono ${pnl >= 0 ? 'pos' : 'neg'}"><strong>${pnl >= 0 ? '+' : ''}$${fmtNum(pnl, 4)}</strong></td>
                <td><span class="tag tag-positive">FILLED</span></td>
            </tr>`;
        }
        const ex = row.exec;
        const pnl = Number(ex.realized_pnl_usd || 0);
        const stCls = ex.status === 'filled' ? 'tag-positive' : 'tag-warning';
        return `<tr>
            <td class="mono muted">${fmtTime(ex.timestamp_ms)}</td>
            <td><strong>${escapeHtml(localizeName(row.stratName))}</strong><div class="mono muted" style="font-size:0.75rem;">${escapeHtml(row.stratId)}</div></td>
            <td>${formatExecutionLegsHtml(ex.leg_results)}</td>
            <td class="num mono">${fmtNum((Number(ex.total_latency_us || 0) / 1000), 1)} ms</td>
            <td class="num mono">$${fmtNum(ex.total_fees_usd, 4)}</td>
            <td class="num mono ${pnl >= 0 ? 'pos' : 'neg'}"><strong>${pnl >= 0 ? '+' : ''}$${fmtNum(pnl, 4)}</strong></td>
            <td><span class="tag ${stCls}">${escapeHtml(String(ex.status).toUpperCase())}</span></td>
        </tr>`;
    }).join('') || `<tr><td colspan="7" class="muted">${t('暂无实盘成交记录', 'No live executions yet — watch live spread proximity to the trigger bar in the cards above.')}</td></tr>`);
}

// 策略汇总只在打开或手动刷新时读取完整快照，翻页期间保持顺序稳定。
const strategyRecordSource = {
    tabs: menuPages.get('adm-strategy-records').tabs,
    request: () => apiFetch('/api/admin/strategy-records', { cache: 'no-store' }),
    orderStatus: classifyLedgerOrderStatus
};

let adminLedgerSection = 'positions';

/**
 * 切换管理台「交易所账本」页内的分段聚焦模块（全部 / 实时仓位 / 委托订单 / 成交记录）。
 * @param {string} sec 模块标识
 */
function setAdminLedgerSection(sec) {
    adminLedgerSection = sec;
    document.querySelectorAll('#adm-exl-seg button[data-sec]').forEach(btn => {
        const selected = btn.dataset.sec === sec;
        btn.classList.toggle('active', selected);
        btn.setAttribute('aria-pressed', String(selected));
    });
    onAdminLedgerFilterChange();
}

/**
 * 响应管理台交易所账本筛选控件变化并立即重绘三大账本表格。
 */
function onAdminLedgerFilterChange() {
    if (latestState) {
        renderAdminExchangeLedger(latestState);
    }
}

/**
 * 手动立即触发后端从所有已配置密钥的实盘/测试网交易所拉取最新委托订单、成交记录与合约仓位。
 */
async function syncExchangeLedgerNow() {
    const btn = document.getElementById('btn-sync-ex-ledger');
    if (btn) btn.disabled = true;
    try {
        const res = await apiFetch('/api/admin/exchange-ledger/sync', { method: 'POST' });
        if (latestState && res.exchange_ledger) {
            latestState.exchange_ledger = res.exchange_ledger;
            if (res.wallets) latestState.wallets = res.wallets;
            renderGlobalChrome(latestState);
            renderAdminExchangeLedger(latestState);
        }
        const lg = res.exchange_ledger || {};
        showToast(t(
            `交易所账本已同步：在途仓位 ${lg.open_positions_count || 0} 个 · 活跃挂单 ${lg.open_orders_count || 0} 笔 · 历史委托 ${lg.total_orders_count || 0} 笔 · 成交 ${lg.total_trades_count || 0} 笔`,
            `Synced Exchange Ledger: ${lg.open_positions_count || 0} positions · ${lg.open_orders_count || 0} open orders · ${lg.total_trades_count || 0} fills`
        ));
    } catch (e) {
        showToast(String(e?.message || e), true);
    } finally {
        if (btn) btn.disabled = false;
    }
}

/**
 * 将委托订单状态映射为 Apple HIG 语义胶囊样式与可读文案。
 * @param {string} rawStatus 原始状态
 * @returns {{cls: string, label: string, bucket: string}}
 */
function classifyLedgerOrderStatus(rawStatus) {
    const st = String(rawStatus || '').toUpperCase();
    if (st === 'OPEN' || st === 'NEW' || st === 'PARTIALLY_FILLED') {
        return {
            cls: 'tag-cyan',
            label: st === 'PARTIALLY_FILLED' ? t('部分成交挂单中', 'PARTIAL OPEN') : t('挂单中', 'OPEN'),
            bucket: 'open'
        };
    }
    if (st === 'FILLED') {
        return { cls: 'tag-positive', label: t('已全部成交', 'FILLED'), bucket: 'filled' };
    }
    if (st === 'REJECTED') {
        return { cls: 'tag-negative', label: t('交易所拒单', 'REJECTED'), bucket: 'canceled' };
    }
    return { cls: '', label: t('已撤单 / 过期', 'CANCELED'), bucket: 'canceled' };
}

/**
 * 渲染管理台「交易所账本」专页的 4 项汇总 KPI、各账户同步健康状态与仓位/订单/成交三张表。
 * @param {object} s 全局状态快照
 */
function renderAdminExchangeLedger(s) {
    const lg = s.exchange_ledger || {};
    const venueFilter = document.getElementById('adm-exl-venue')?.value || 'all';
    const ordStFilter = document.getElementById('adm-exl-order-status')?.value || 'all';
    const kw = (document.getElementById('adm-exl-search')?.value || '').trim().toUpperCase();

    const upnl = Number(lg.total_unrealized_pnl_usd || 0);
    const rpnl = Number(lg.total_realized_pnl_usd || 0);
    setText('adm-exl-pos-cnt', t(`${lg.open_positions_count || 0} 个`, `${lg.open_positions_count || 0} Open`));
    setText('adm-exl-pos-notional', t(`总名义持仓敞口: $${fmtNum(lg.total_position_notional_usd || 0, 2)}`, `Total Notional: $${fmtNum(lg.total_position_notional_usd || 0, 2)}`));
    setText('adm-exl-upnl', `${upnl >= 0 ? '+' : ''}$${fmtNum(upnl, 4)}`);
    setClass('adm-exl-upnl', `kpi-value ${upnl >= 0 ? 'pos' : 'neg'}`);
    setText('adm-exl-sync-time', lg.last_synced_at_ms
        ? t(`最近自动同步: ${fmtTime(lg.last_synced_at_ms)} (每 20s 刷新)`, `Last Synced: ${fmtTime(lg.last_synced_at_ms)} (20s cycle)`)
        : t('等待首次拉取实盘账户账本...', 'Waiting for initial exchange ledger pull...'));
    setText('adm-exl-orders-cnt', `${lg.open_orders_count || 0} / ${lg.total_orders_count || 0}`);
    setText('adm-exl-trades-cnt', t(`${lg.total_trades_count || 0} 笔 (${rpnl >= 0 ? '+' : ''}$${fmtNum(rpnl, 2)})`, `${lg.total_trades_count || 0} (${rpnl >= 0 ? '+' : ''}$${fmtNum(rpnl, 2)})`));
    setText('adm-exl-fees-sub', t(`累计成交手续费: $${fmtNum(lg.total_fees_usd || 0, 4)}`, `Cumulative Fees: $${fmtNum(lg.total_fees_usd || 0, 4)}`));

    const statuses = lg.account_statuses || [];
    setHtml('adm-exl-status-pills', statuses.map(st => {
        const cls = st.sync_ok ? 'tag-positive' : 'tag-warning';
        const txt = st.sync_ok
            ? `${String(st.exchange).toUpperCase()} (${st.account_id}) · ${t(`仓位 ${st.open_positions_count} / 委托 ${st.synced_orders_count} / 成交 ${st.synced_trades_count}`, `Pos ${st.open_positions_count} / Ord ${st.synced_orders_count} / Fill ${st.synced_trades_count}`)}`
            : `${String(st.exchange).toUpperCase()} (${st.account_id}) · ${t('同步受限: ', 'Sync Error: ')}${st.error_message || ''}`;
        return `<span class="tag ${cls} mono">${escapeHtml(txt)}</span>`;
    }).join('') || `<span class="muted" style="font-size:0.8125rem;">${t('仅对已启用且配置了实盘/测试网密钥的账户执行真实订单与仓位同步。', 'Syncs active Mainnet/Testnet accounts with configured API credentials.')}</span>`);

    const showPos = adminLedgerSection === 'all' || adminLedgerSection === 'positions';
    const showOrd = adminLedgerSection === 'all' || adminLedgerSection === 'orders';
    const showTrd = adminLedgerSection === 'all' || adminLedgerSection === 'trades';
    const pEl = document.getElementById('adm-exl-panel-positions');
    const oEl = document.getElementById('adm-exl-panel-orders');
    const tEl = document.getElementById('adm-exl-panel-trades');
    if (pEl) pEl.style.display = showPos ? '' : 'none';
    if (oEl) oEl.style.display = showOrd ? '' : 'none';
    if (tEl) tEl.style.display = showTrd ? '' : 'none';

    const matchVenueAndKw = (ex, sym, id1, id2) => {
        if (venueFilter !== 'all' && String(ex).toLowerCase() !== venueFilter) return false;
        if (!kw) return true;
        return String(sym || '').toUpperCase().includes(kw)
            || String(id1 || '').toUpperCase().includes(kw)
            || String(id2 || '').toUpperCase().includes(kw);
    };

    const filtPos = (lg.positions || []).filter(p => matchVenueAndKw(p.exchange, p.symbol, p.account_id, p.direction));
    const filtOrd = (lg.orders || []).filter(o => {
        if (!matchVenueAndKw(o.exchange, o.symbol, o.order_id, o.client_order_id)) return false;
        if (ordStFilter === 'all') return true;
        return classifyLedgerOrderStatus(o.status).bucket === ordStFilter;
    });
    const filtTrd = (lg.trades || []).filter(tr => matchVenueAndKw(tr.exchange, tr.symbol, tr.trade_id, tr.order_id));

    renderAdminExchangePositionsRows(filtPos);
    renderAdminExchangeOrdersRows(filtOrd);
    renderAdminExchangeTradesRows(filtTrd);
}

function renderAdminExchangePositionsRows(positions) {
    setText('adm-exl-pos-meta', t(`${positions.length} 个在途仓位`, `${positions.length} Open Position(s)`));
    setHtml('adm-exl-positions-tbody', positions.map(p => {
        const isLong = String(p.direction).toUpperCase() === 'LONG';
        const upnl = Number(p.unrealized_pnl_usd || 0);
        const fund = Number(p.cumulative_funding_usd || 0);
        const liqTxt = p.liquidation_price != null ? `$${fmtNum(p.liquidation_price, 4)}` : '--';
        return `<tr>
            <td><strong>${escapeHtml(String(p.exchange).toUpperCase())}</strong><div class="mono muted" style="font-size:0.75rem;">${escapeHtml(p.account_id || '--')}</div></td>
            <td><strong class="mono">${escapeHtml(p.symbol)}</strong><div class="muted" style="font-size:0.75rem;">${escapeHtml(String(p.margin_mode).toUpperCase())} · ${t('保证金', 'Margin')} $${fmtNum(p.margin_used_usd, 2)}</div></td>
            <td><span class="tag ${isLong ? 'tag-positive' : 'tag-warning'} mono">${isLong ? 'LONG' : 'SHORT'} · ${fmtNum(p.leverage, 1)}x</span></td>
            <td class="num mono"><strong>${p.quantity}</strong><div class="muted" style="font-size:0.75rem;">$${fmtNum(p.notional_usd, 2)}</div></td>
            <td class="num mono">$${fmtNum(p.entry_price, 4)} → $${fmtNum(p.mark_price, 4)}</td>
            <td class="num mono">${liqTxt}</td>
            <td class="num mono ${fund >= 0 ? 'pos' : 'neg'}">${fund >= 0 ? '+' : ''}$${fmtNum(fund, 4)}</td>
            <td class="num mono ${upnl >= 0 ? 'pos' : 'neg'}"><strong>${upnl >= 0 ? '+' : ''}$${fmtNum(upnl, 4)}</strong></td>
        </tr>`;
    }).join('') || `<tr><td colspan="8" class="muted">${t('各实盘交易所账户当前均无在途合约持仓。', 'No open futures positions across connected live exchange accounts.')}</td></tr>`);
}

function renderAdminExchangeOrdersRows(orders) {
    setText('adm-exl-orders-meta', t(`${orders.length} 笔委托单`, `${orders.length} Order(s)`));
    setHtml('adm-exl-orders-tbody', orders.map(o => {
        const stInfo = classifyLedgerOrderStatus(o.status);
        const isBuy = o.side === 'buy';
        const cid = String(o.client_order_id || '');
        const isBot = cid.toLowerCase().startsWith('arb') || cid.toLowerCase().startsWith('hl-');
        const srcTag = isBot
            ? `<span class="tag tag-cyan">${t('系统策略单', 'Bot')}</span>`
            : (cid ? `<span class="tag">${escapeHtml(cid.slice(0, 14))}</span>` : `<span class="muted">${t('交易所委托', 'Venue')}</span>`);
        const avgTxt = Number(o.avg_fill_price || 0) > 0 ? `$${fmtNum(o.avg_fill_price, 4)}` : '--';
        return `<tr>
            <td class="mono muted">${fmtTime(o.updated_at_ms || o.created_at_ms)}</td>
            <td><strong>${escapeHtml(String(o.exchange).toUpperCase())}</strong> · <span class="tag">${o.instrument === 'spot' ? t('现货', 'Spot') : t('永续', 'Perp')}</span></td>
            <td class="mono"><strong>${escapeHtml(o.symbol)}</strong></td>
            <td><span class="mono ${isBuy ? 'pos' : 'cyan-text'}"><strong>${isBuy ? 'BUY' : 'SELL'}</strong></span> · <span class="mono muted">${escapeHtml(o.order_type)}${o.reduce_only ? ' (RO)' : ''}</span></td>
            <td class="num mono">$${fmtNum(o.price, 4)} / ${avgTxt}</td>
            <td class="num mono">${o.executed_qty} / ${o.orig_qty}</td>
            <td class="num mono">$${fmtNum(o.notional_usd, 2)}</td>
            <td class="mono">#${escapeHtml(o.order_id)} ${srcTag}</td>
            <td><span class="tag ${stInfo.cls}">${stInfo.label}</span></td>
        </tr>`;
    }).join('') || `<tr><td colspan="9" class="muted">${t('当前筛选条件下暂无交易所历史或活跃委托订单。', 'No exchange orders found matching current filter.')}</td></tr>`);
}

function renderAdminExchangeTradesRows(trades) {
    setText('adm-exl-trades-meta', t(`${trades.length} 笔成交明细`, `${trades.length} Fill(s)`));
    setHtml('adm-exl-trades-tbody', trades.map(tr => {
        const isBuy = tr.side === 'buy';
        const pnl = Number(tr.realized_pnl_usd || 0);
        const roleCls = tr.role === 'MAKER' ? 'tag-positive' : 'tag';
        return `<tr>
            <td class="mono muted">${fmtTime(tr.timestamp_ms)}</td>
            <td><strong>${escapeHtml(String(tr.exchange).toUpperCase())}</strong> · <span class="tag">${tr.instrument === 'spot' ? t('现货', 'Spot') : t('永续', 'Perp')}</span></td>
            <td class="mono"><strong>${escapeHtml(tr.symbol)}</strong></td>
            <td><span class="mono ${isBuy ? 'pos' : 'cyan-text'}"><strong>${isBuy ? 'BUY' : 'SELL'}</strong></span> <span class="tag ${roleCls} mono">${escapeHtml(tr.role)}</span></td>
            <td class="num mono">$${fmtNum(tr.price, 4)} × ${tr.qty}</td>
            <td class="num mono">$${fmtNum(tr.quote_qty_usd, 2)}</td>
            <td class="num mono">${fmtNum(tr.fee, 5)} ${escapeHtml(tr.fee_asset)}</td>
            <td class="num mono ${pnl > 0 ? 'pos' : (pnl < 0 ? 'neg' : 'muted')}">${pnl !== 0 ? `${pnl > 0 ? '+' : ''}$${fmtNum(pnl, 4)}` : '--'}</td>
            <td class="mono muted">#${escapeHtml(tr.trade_id)}<div style="font-size:0.7rem;">Ord #${escapeHtml(tr.order_id || '--')}</div></td>
        </tr>`;
    }).join('') || `<tr><td colspan="9" class="muted">${t('当前筛选条件下暂无交易所真实成交记录。', 'No exchange trade fills found matching current filter.')}</td></tr>`);
}

/**
 * 按策略和操作恢复实时刷新前的键盘焦点，避免重排时跳到相邻策略。
 * @param {string} id 策略列表容器标识
 * @param {string} html 最新的策略列表内容
 */
function updateStrategyList(id, html) {
    const list = document.getElementById(id);
    const focused = document.activeElement;
    const owner = focused.closest('article[data-strategy]')?.dataset.strategy;
    const command = focused.getAttribute('onclick');
    if (!setHtml(list, html) || !owner) return;
    const target = Array.from(list.querySelectorAll('button')).find(button =>
        button.dataset.id === owner && button.getAttribute('onclick') === command
    );
    target?.focus({ preventScroll: true });
}

/**
 * 渲染「实盘运行看板」主页面：汇总实盘策略数、绑定交易所真实余额、成交/回滚/持仓计数与每套实盘策略实时卡片。
 * @param {object} s 全局状态快照
 */
function renderAdminLiveMonitor(s) {
    const liveList = s.live_strategies || [];
    const wallets = s.wallets || [];
    const execModeLive = s.stats?.execution_mode === 'live';

    setText('adm-lm-mode-tag', execModeLive ? t('集群实盘已激活', 'Cluster LIVE') : t('全局模拟保护中', 'Paper Guard'));
    setClass('adm-lm-mode-tag', `tag ${execModeLive ? 'tag-positive' : 'tag-warning'}`);
    const running = liveList.filter(isStrategyRunning).length;
    setText('adm-lm-count', t(`${running} / ${liveList.length} 运行中`, `${running} / ${liveList.length} active`));

    const nodeSet = [...new Set(liveList.map(l => l.assigned_node_id).filter(Boolean))];
    setText('adm-lm-node-sub', t(`${nodeSet.length} 个执行节点`, `${nodeSet.length} workers`));

    const boundExSet = new Set();
    liveList.forEach(l => (l.bound_exchanges || []).forEach(ex => boundExSet.add(ex)));
    const relevantWallets = boundExSet.size > 0
        ? wallets.filter(w => boundExSet.has(w.exchange))
        : wallets;
    const totalEq = relevantWallets.reduce((acc, w) => acc + Number(w.estimated_equity_usd || 0), 0);
    setText('adm-lm-equity', `$${fmtNum(totalEq, 2)}`);
    setText('adm-lm-wallets-sub', relevantWallets.length
        ? relevantWallets.map(w => `${String(w.exchange).toUpperCase()} $${fmtNum(w.estimated_equity_usd, 2)}`).join(' · ')
        : t('等待节点同步实盘交易所余额...', 'Waiting for live wallet balance sync...'));

    const totalFilled = liveList.reduce((a, l) => a + Number(l.filled_trades_count || 0), 0);
    const totalRb = liveList.reduce((a, l) => a + Number(l.rolled_back_trades_count || 0), 0);
    const totalScanned = liveList.reduce((a, l) => a + Number(l.candidates_scanned_count || 0), 0);
    const totalPnl = liveList.reduce((a, l) => a + Number(l.realized_pnl_usd || 0), 0);
    const totalFees = liveList.reduce((a, l) => a + Number(l.cumulative_fees_usd || 0), 0);
    const posCnt = renderAdminLivePositionsTable(s.positions || [], relevantWallets, s.exchange_ledger);

    setText('adm-lm-trades', `${totalFilled} / ${totalRb} / ${posCnt}`);
    setText('adm-lm-cand-sub', t(`扫描 ${totalScanned} 次`, `${totalScanned} candidate spreads scanned`));
    setText('adm-lm-pnl', `${totalPnl >= 0 ? '+' : ''}$${fmtNum(totalPnl, 4)}`);
    setClass('adm-lm-pnl', `kpi-value ${totalPnl >= 0 ? 'pos' : 'neg'}`);
    setText('adm-lm-fees-sub', t(`手续费 $${fmtNum(totalFees, 4)}`, `Cumulative Exchange Fees: $${fmtNum(totalFees, 4)}`));

    if (liveList.length === 0) {
        updateStrategyList('adm-live-cards-grid', `<div class="panel" style="grid-column:1 / -1;"><div class="panel-body">` +
            `<strong>${t('当前暂无处于「正式实盘」或「小额试跑」阶段的策略', 'No ProductionLive or CanaryLive strategies active')}</strong>` +
            `<div class="muted" style="margin-top:6px;">${t('您可前往【策略列表】将已验证的影子策略升级为小额实盘或正式实盘。', 'Go to [Strategy List] to promote a verified ShadowPaper strategy to CanaryLive or ProductionLive.')}</div>` +
            `<div style="margin-top:12px;"><button type="button" class="btn btn-tinted" onclick="switchView('adm-instances')">${t('前往策略列表', 'Go to Strategy List')}</button></div>` +
        `</div></div>`);
    } else {
        updateStrategyList('adm-live-cards-grid', liveList.map(lv => renderSingleLiveStrategyCard(lv)).join(''));
    }
    renderAdminLiveExecutionsTable(liveList, s.exchange_ledger);
}

// 详情沿用来源页的数据订阅。历史记录只保存导航信息，不写入持仓或交易数据。
let strategyPage = null;

/**
 * 在工作区展示策略详情，记录当前列表位置，便于浏览器后退时恢复。
 * @param {string} instanceId 目标策略实例
 * @param {object} options 初始分组和浏览器历史来源，前进时复用原记录
 */
function openStrategyPage(instanceId, { tab = 'overview', fromHistory = false } = {}) {
    if (!fromHistory) {
        history.pushState({ strategyId: instanceId, source: currentView, tab }, '');
    }
    strategyPage = { instanceId, scrollY: window.scrollY, tab, initialTab: tab };
    document.getElementById('view-' + currentView).classList.add('hidden');
    document.getElementById('admin-breadcrumb-bar').classList.add('hidden');
    document.getElementById('strategy-detail').classList.remove('hidden');
    window.scrollTo(0, 0);
    refreshStrategyPage();
    document.getElementById('strategy-title').focus({ preventScroll: true });
}

/** 切换菜单或退出登录时清理详情内容，移除当前历史记录中的策略标识。 */
function leaveStrategyPage() {
    strategyPage = null;
    if (history.state?.strategyId) history.replaceState(null, '');
    document.getElementById('strategy-detail').classList.add('hidden');
    document.getElementById('admin-breadcrumb-bar').classList.remove('hidden');
    document.getElementById('view-' + currentView).classList.remove('hidden');
    setText('strategy-title', '');
    setText('strategy-status', '');
    setHtml('strategy-actions', '');
    setHtml('strategy-tabs', '');
    setHtml('strategy-content', '');
}

/**
 * 后退时将焦点放回同一策略的详情入口，前进时按当前会话重新读取详情。
 * @param {PopStateEvent} event 浏览器历史导航事件
 */
function navigateStrategyHistory(event) {
    if (document.getElementById('app-shell').classList.contains('hidden')) return;
    const target = event.state;
    if (target?.strategyId) {
        if (currentView !== target.source) switchView(target.source);
        openStrategyPage(target.strategyId, { tab: target.tab, fromHistory: true });
    } else if (strategyPage) {
        const { instanceId, scrollY, initialTab } = strategyPage;
        leaveStrategyPage();
        const source = document.getElementById('view-' + currentView);
        const links = source.querySelectorAll('.strategy-link, .strategy-config-link');
        const origin = Array.from(links).find(link =>
            link.dataset.id === instanceId && (link.dataset.section || 'overview') === initialTab
        );
        origin?.focus({ preventScroll: true });
        window.scrollTo(0, scrollY);
    }
}

/** 根据来源页设置返回按钮，切换语言时保留导航路径。 */
function updateStrategyBackLabel() {
    const source = getMenuPage(currentView);
    setText('strategy-back', t('← 返回' + source.title, '← Back to ' + source.title));
}

/**
 * 同步策略操作接口返回的最新策略列表、钱包余额与交易所账本到前端内存态并刷新当前视图。
 * @param {object} res 后端接口返回对象
 */
function applyInstanceMutationResponse(res) {
    if (!res) return;
    if (latestState) {
        if (Array.isArray(res.instances)) latestState.instances = res.instances;
        if (Array.isArray(res.wallets)) latestState.wallets = res.wallets;
        if (Array.isArray(res.positions)) latestState.positions = res.positions;
        if (res.exchange_ledger) latestState.exchange_ledger = res.exchange_ledger;
        renderDashboard(latestState, true);
    }
    if (strategyPage && res.detail?.instance_id === strategyPage.instanceId) {
        strategyPage = { ...strategyPage, snapshot: res, loading: false, error: '' };
        renderStrategyPage();
    }
}

/**
 * 一键停止或恢复启动指定策略实例。
 * @param {string} instanceId 策略实例 ID
 * @param {boolean} enabled true 为启动，false 为停止
 */
async function toggleInstanceEnabled(instanceId, enabled) {
    const inst = (latestState?.instances || []).find(x => x.instance_id === instanceId);
    const title = localizeName(inst?.name || instanceId);
    if (!enabled) {
        const msg = t(
            `确认停止策略【${title}】？停止后不再下新单，已有持仓将保留。`,
            `Stop "${title}"? New orders will stop. Existing positions will remain open.`
        );
        if (!confirm(msg)) return;
    } else if (inst?.loss_guard_tripped) {
        const guardLimit = fmtNum(inst.max_loss_usd || 0, 2);
        const msg = t(
            `确认解除策略【${title}】的亏损保护停机并重新启动吗？\n（历史已实现盈亏保持不变，系统将以当前盈亏为新基线重新启用 $${guardLimit} 的独立亏损保护额度。）`,
            `Re-arm loss protection ($${guardLimit} fresh budget from current PnL) and start strategy "${title}"?`
        );
        if (!confirm(msg)) return;
    }
    try {
        const res = await apiFetch(`/api/admin/instances/${encodeURIComponent(instanceId)}/toggle`, {
            method: 'POST',
            body: JSON.stringify({ enabled, auto_close_positions: false, auto_sell_spot: false })
        });
        applyInstanceMutationResponse(res);
        showToast(enabled
            ? t(`策略【${title}】已启动运行`, `Strategy "${title}" started`)
            : t(`策略【${title}】已停止，节点不再开新单`, `Strategy "${title}" stopped`));
    } catch (e) {
        showToast(e.message, true);
    }
}

/**
 * 快速止损：先停止策略防止继续开新单，再一键平掉该策略全部在途仓位（现货策略同步市价卖出基础币持仓）。
 * @param {string} instanceId 策略实例 ID
 * @param {boolean} includeSpotSell 是否同时卖出关联非稳定币现货
 */
async function stopAndUnwindInstance(instanceId, includeSpotSell = false) {
    const inst = (latestState?.instances || []).find(x => x.instance_id === instanceId);
    const title = localizeName(inst?.name || instanceId);
    const warn = includeSpotSell
        ? t(`【紧急止损确认】确认立即停止策略【${title}】，并市价平掉该策略全部合约仓位及卖出关联现货吗？`, `Emergency Stop-Loss: Stop "${title}", close all Perp positions, and market-sell associated Spot coins?`)
        : t(`【紧急止损确认】确认立即停止策略【${title}】，并向交易所发送 reduceOnly 市价单平掉该策略全部在途仓位吗？`, `Emergency Stop-Loss: Stop "${title}" and market-close all associated open positions?`);
    if (!confirm(warn)) return;
    try {
        showToast(t('正在执行停止策略与止损清仓指令...', 'Stopping strategy & unwinding positions...'));
        const res = await apiFetch(`/api/admin/instances/${encodeURIComponent(instanceId)}/toggle`, {
            method: 'POST',
            body: JSON.stringify({
                enabled: false,
                auto_close_positions: true,
                auto_sell_spot: Boolean(includeSpotSell)
            })
        });
        applyInstanceMutationResponse(res);
        const closedCnt = Number(res.close_report?.total_closed || 0);
        const soldCnt = Number(res.sell_report?.sold_count || 0);
        const errs = [...(res.close_report?.errors || []), ...(res.sell_report?.errors || [])];
        showToast(
            errs.length
                ? t(`策略已停止（平仓 ${closedCnt} 笔，卖出 ${soldCnt} 项；异常: ${errs.join('; ')}）`, `Stopped (closed ${closedCnt}, sold ${soldCnt}; errors: ${errs.join('; ')})`)
                : t(`止损完成：策略【${title}】已停止，平仓 ${closedCnt} 笔${includeSpotSell ? `，卖出现货 ${soldCnt} 项` : ''}`, `Stop-loss done: stopped "${title}", closed ${closedCnt} position(s)`),
            errs.length > 0
        );
    } catch (e) {
        showToast(e.message, true);
    }
}

/**
 * 平掉指定策略实例关联的单笔合约/对冲仓位或一键全部平仓。
 * @param {string} instanceId 策略实例 ID
 * @param {string|null} [exchange=null] 指定交易所（为空则平全部关联交易所）
 * @param {string|null} [symbol=null] 指定币对（为空则平全部关联币对）
 * @param {string|null} [hedgedId=null] 指定本地对冲仓位 UUID
 */
async function closeInstancePositions(instanceId, exchange = null, symbol = null, hedgedId = null) {
    const scopeTxt = symbol
        ? `${String(exchange || '').toUpperCase()} ${symbol}`
        : t('该策略关联的全部在途仓位', 'all open positions for this strategy');
    if (!confirm(t(`确认向交易所发送市价平仓指令，平掉 ${scopeTxt} 吗？`, `Send market close order for ${scopeTxt}?`))) return;
    try {
        showToast(t('正在下发实盘平仓指令...', 'Submitting market close order...'));
        const res = await apiFetch(`/api/admin/instances/${encodeURIComponent(instanceId)}/close-positions`, {
            method: 'POST',
            body: JSON.stringify({
                exchange: exchange || null,
                symbol: symbol || null,
                hedged_position_id: hedgedId || null,
                also_stop_strategy: false
            })
        });
        applyInstanceMutationResponse(res);
        const rep = res.close_report || {};
        const errs = rep.errors || [];
        showToast(
            errs.length
                ? t(`平仓执行含异常（已平 ${rep.total_closed || 0} 笔）：${errs.join('; ')}`, `Close partial (${rep.total_closed || 0}): ${errs.join('; ')}`)
                : t(`平仓完成：共平掉 ${rep.total_closed || 0} 笔仓位`, `Closed ${rep.total_closed || 0} position(s)`),
            errs.length > 0
        );
    } catch (e) {
        showToast(e.message, true);
    }
}

/**
 * 市价卖出指定策略实例关联的单币种或全部非稳定币现货余额。
 * @param {string} instanceId 策略实例 ID
 * @param {string|null} [exchange=null] 指定交易所（为空则卖全部绑定交易所）
 * @param {string|null} [asset=null] 指定基础币种（为空则卖该策略全部关联非稳定币现货）
 */
async function sellInstanceSpot(instanceId, exchange = null, asset = null) {
    const targetTxt = asset
        ? `${String(exchange || '').toUpperCase()} ${asset}`
        : t('该策略关联交易所下的全部非稳定币现货持仓（换回 USDT）', 'all non-stablecoin Spot balances for this strategy into USDT');
    if (!confirm(t(`确认立即按市价卖出 ${targetTxt} 吗？`, `Market-sell ${targetTxt} now?`))) return;
    try {
        showToast(t('正在下发现货市价卖出指令...', 'Submitting Spot market sell orders...'));
        const res = await apiFetch(`/api/admin/instances/${encodeURIComponent(instanceId)}/sell-spot`, {
            method: 'POST',
            body: JSON.stringify({
                exchange: exchange || null,
                asset: asset || null,
                also_stop_strategy: false
            })
        });
        applyInstanceMutationResponse(res);
        const rep = res.sell_report || {};
        const errs = rep.errors || [];
        showToast(
            errs.length
                ? t(`卖出执行含异常（成功 ${rep.sold_count || 0} 项）：${errs.join('; ')}`, `Spot sell partial (${rep.sold_count || 0}): ${errs.join('; ')}`)
                : t(`现货卖出完成：共成交 ${rep.sold_count || 0} 项，换回约 $${fmtNum(rep.total_sold_usd || 0, 2)}`, `Sold ${rep.sold_count || 0} Spot item(s) (~$${fmtNum(rep.total_sold_usd || 0, 2)})`),
            errs.length > 0
        );
    } catch (e) {
        showToast(e.message, true);
    }
}

/**
 * 获取当前策略的运行快照与账本。离开详情或完成交易操作后，旧请求不能覆盖新页面。
 */
async function refreshStrategyPage() {
    const page = strategyPage;
    page.loading = true;
    page.error = '';
    renderStrategyPage();
    try {
        const res = await apiFetch(`/api/admin/instances/${encodeURIComponent(page.instanceId)}/runtime`);
        if (res.detail?.instance_id !== page.instanceId) {
            throw new Error(t('未找到该策略的运行数据', 'Strategy data unavailable'));
        }
        page.snapshot = res;
    } catch (error) {
        page.error = error.message;
    } finally {
        page.loading = false;
        if (strategyPage === page) renderStrategyPage();
    }
}

/** 同步详情页标题、刷新状态和权限，加载失败时保留返回及重试入口。 */
function renderStrategyPage() {
    const page = strategyPage;
    updateStrategyBackLabel();
    const refresh = document.getElementById('strategy-refresh');
    refresh.disabled = page.loading;
    refresh.textContent = page.loading ? t('刷新中…', 'Refreshing…') : t('刷新', 'Refresh');
    const error = page.error ? t('同步失败，请刷新重试。', 'Sync failed. Retry refresh. ') + page.error : '';
    setText('strategy-status', error);
    const detail = page.snapshot?.detail;
    const config = currentView === 'adm-instances'
        ? latestState?.instances?.find(item => item.instance_id === page.instanceId)
        : null;
    const title = config?.name || detail?.name;
    setText('strategy-title', title ? localizeName(title) : t('策略详情', 'Strategy details'));
    if (page.tab === 'config') {
        // 交易配置来自列表快照，运行账本加载中或暂时不可用时也可查看。
        setHtml('strategy-actions', '');
        const missing = t('当前策略已不在列表中', 'This strategy is no longer listed');
        setHtml('strategy-content', config ? buildStrategyConfiguration(config, latestState) : `<p class="muted">${missing}</p>`);
        if (detail) renderStrategyTabs(detail, page.snapshot.strategy_ledger || {});
        applyRbacUiLocks();
        return;
    }
    if (!detail) return;

    const ledger = page.snapshot.strategy_ledger;
    const usesSpot = ledger?.uses_spot ?? detail.uses_spot ?? isSpotStrategyArchetype(detail.archetype);
    const unwind = usesSpot ? t('停机并平仓、卖出现货', 'Stop, close & sell spot') : t('停机并平仓', 'Stop & close all');
    const id = escapeHtml(page.instanceId);
    setHtml('strategy-actions', `
        <button type="button" class="btn btn-xs" data-id="${id}" onclick="openInstanceModal(this.dataset.id)">
            ${t('调整参数', 'Edit')}
        </button>
        ${renderStrategyToggle(detail)}
        <button type="button" class="btn btn-xs btn-danger" data-perm="strategy_edit" data-id="${id}"
            onclick="stopAndUnwindInstance(this.dataset.id, ${usesSpot})">${unwind}</button>`);
    const positions = ledger || { uses_spot: usesSpot };
    renderStrategyTabs(detail, positions);
    renderStrategySection(detail, positions);
}

/**
 * 切换策略账本分组，保留当前策略和刷新状态。
 * @param {string} tab 详情分组标识
 */
function setInstanceDetailTab(tab) {
    strategyPage.tab = tab;
    renderStrategyPage();
    document.querySelector('#strategy-tabs [aria-pressed="true"]').focus({ preventScroll: true });
}

/**
 * 按持仓和来源生成详情页导航，交易配置使用策略列表的实时数据。
 * @param {object} detail 策略运行快照
 * @param {object} ledger 当前策略的仓位、余额与历史记录
 */
function renderStrategyTabs(detail, ledger) {
    const openCount = (ledger.open_perp_positions?.length || 0) + (ledger.open_hedged_positions?.length || 0);
    const fills = (detail.recent_executions?.length || 0) + (ledger.trade_history?.length || 0);
    const groups = [
        ['overview', t('概览与持仓', 'Overview'), openCount],
        ['pos_history', t('仓位历史', 'Positions'), ledger.position_history?.length || 0],
        ['orders', t('订单', 'Orders'), ledger.order_history?.length || 0],
        ['trades', t('成交', 'Fills'), fills],
        ['candidates', t('候选差价', 'Spreads'), detail.recent_candidates?.length || 0]
    ];
    if (ledger.uses_spot) {
        groups.splice(1, 0, ['balances', t('现货余额', 'Spot balances'), ledger.spot_balances?.length || 0]);
    } else if (strategyPage.tab === 'balances') {
        strategyPage.tab = 'overview';
    }
    if (currentView === 'adm-instances') groups.push(['config', t('交易配置', 'Settings')]);
    const tab = strategyPage.tab;
    setTabButtons(document.getElementById('strategy-tabs'), groups.map(([key, label, count]) => `
        <button type="button" aria-pressed="${tab === key}" onclick="setInstanceDetailTab('${key}')">
            ${label} <span>${count ?? ''}</span>
        </button>`).join(''));
}

/** 用当前策略快照更新选中的持仓或历史面板，并应用交易权限。 */
function renderStrategySection(detail, ledger) {
    const tab = strategyPage.tab;
    let content;
    if (tab === 'overview') {
        content = renderSingleLiveStrategyCard(detail, true) + buildStrategyOpenPositionsPanelHtml(detail.instance_id, ledger);
    } else if (tab === 'balances') {
        content = buildStrategySpotBalancesPanelHtml(detail.instance_id, ledger);
    } else {
        content = buildStrategyDetailHistoryTabHtml(detail, ledger, tab);
    }
    if (setHtml('strategy-content', content)) {
        for (const table of document.querySelectorAll('#strategy-content table')) labelRecordCells(table);
    }
    applyRbacUiLocks();
}

/**
 * 渲染策略详情页的「当前仓位」面板（合并交易所真实同步合约仓位与本地期现对冲仓位，提供单笔平仓与一键平仓）。
 * @param {string} instanceId 策略实例 ID
 * @param {object} sl 策略专属账本对象
 * @returns {string}
 */
function buildStrategyOpenPositionsPanelHtml(instanceId, sl) {
    const safeId = escapeHtml(instanceId);
    const openPerps = sl.open_perp_positions || [];
    const openHedged = sl.open_hedged_positions || [];
    const totalOpen = openPerps.length + openHedged.length;
    const rows = [];

    for (const p of openPerps) {
        const isLong = String(p.direction).toUpperCase() === 'LONG';
        const upnl = Number(p.unrealized_pnl_usd || 0);
        const fund = Number(p.cumulative_funding_usd || 0);
        const liq = p.liquidation_price != null ? `$${fmtNum(p.liquidation_price, 4)}` : '--';
        rows.push(`<tr>
            <td><strong>${escapeHtml(String(p.exchange).toUpperCase())}</strong> · <span class="tag">${t('永续合约', 'Perp')}</span></td>
            <td class="mono"><strong>${escapeHtml(p.symbol)}</strong></td>
            <td><span class="tag ${isLong ? 'tag-positive' : 'tag-warning'} mono">${isLong ? 'LONG' : 'SHORT'} · ${fmtNum(p.leverage, 1)}x</span></td>
            <td class="num mono"><strong>${p.quantity}</strong> ($${fmtNum(p.notional_usd, 2)})</td>
            <td class="num mono">$${fmtNum(p.entry_price, 4)} → $${fmtNum(p.mark_price, 4)}</td>
            <td class="num mono">${liq}</td>
            <td class="num mono ${fund >= 0 ? 'pos' : 'neg'}">${fund >= 0 ? '+' : ''}$${fmtNum(fund, 4)}</td>
            <td class="num mono ${upnl >= 0 ? 'pos' : 'neg'}"><strong>${upnl >= 0 ? '+' : ''}$${fmtNum(upnl, 4)}</strong></td>
            <td><button type="button" class="btn btn-xs btn-danger" data-perm="strategy_edit" onclick="closeInstancePositions('${safeId}', '${escapeHtml(p.exchange)}', '${escapeHtml(p.symbol)}')">${t('平仓', 'Close')}</button></td>
        </tr>`);
    }
    for (const hp of openHedged) {
        const net = Number(hp.net_pnl_usd || 0);
        rows.push(`<tr>
            <td><strong>${escapeHtml(String(hp.exchange).toUpperCase())}</strong> · <span class="tag tag-cyan">${t('期现对冲', 'Spot+Perp')}</span></td>
            <td class="mono"><strong>${escapeHtml(hp.symbol)}</strong></td>
            <td><span class="tag tag-positive mono">SPOT+SHORT ${fmtNum(hp.leverage, 1)}x</span></td>
            <td class="num mono"><strong>${hp.base_qty}</strong> ($${fmtNum(hp.notional_usd, 2)})</td>
            <td class="num mono">$${fmtNum(hp.entry_perp_price, 4)} → $${fmtNum(hp.current_perp_price, 4)}</td>
            <td class="num mono">${t('距强平 ', 'Liq ')}${fmtNum(hp.distance_to_liq_pct, 1)}%</td>
            <td class="num mono pos">+$${fmtNum(hp.accrued_funding_usd, 4)}</td>
            <td class="num mono ${net >= 0 ? 'pos' : 'neg'}"><strong>${net >= 0 ? '+' : ''}$${fmtNum(net, 4)}</strong></td>
            <td><button type="button" class="btn btn-xs btn-danger" data-perm="strategy_edit" onclick="closeInstancePositions('${safeId}', null, null, '${escapeHtml(hp.id)}')">${t('平仓', 'Close')}</button></td>
        </tr>`);
    }

    const bodyRows = rows.join('') || `<tr><td colspan="9" class="muted">${t('该策略当前无在途持仓。', 'No open positions currently held under this strategy scope.')}</td></tr>`;
    return `<div class="panel">
        <div class="panel-header">
            <div>
                <span class="panel-title">${t('当前持仓', 'Open positions')}</span>
                <span class="panel-meta" style="margin-left:8px;">${t(`${totalOpen} 笔`, String(totalOpen))}</span>
            </div>
            <button type="button" class="btn btn-xs btn-danger" data-perm="strategy_edit" ${totalOpen === 0 ? 'disabled' : ''} onclick="closeInstancePositions('${safeId}')">${t('一键平仓', 'Close All Positions')}</button>
        </div>
        <div class="panel-body flush table-scroll">
            <table>
                <thead><tr><th>${t('交易所 / 类型', 'Venue')}</th><th>${t('币对', 'Pair')}</th><th>${t('方向 / 杠杆', 'Side / Lev')}</th><th class="num">${t('数量 (名义额)', 'Qty (Notional)')}</th><th class="num">${t('开仓价 → 现价', 'Entry → Mark')}</th><th class="num">${t('强平价', 'Liq Px')}</th><th class="num">${t('资金费', 'Funding')}</th><th class="num">${t('浮动净盈亏', 'Unrealized PnL')}</th><th>${t('操作', 'Action')}</th></tr></thead>
                <tbody>${bodyRows}</tbody>
            </table>
        </div>
    </div>`;
}

/**
 * 渲染现货相关策略详情内的「关联现货余额与一键卖出」面板。
 * @param {string} instanceId 策略实例 ID
 * @param {object} sl 策略专属账本对象
 * @returns {string}
 */
function buildStrategySpotBalancesPanelHtml(instanceId, sl) {
    if (!sl.uses_spot) return '';
    const safeId = escapeHtml(instanceId);
    const items = sl.spot_balances || [];
    const sellableCnt = items.filter(b => b.can_market_sell).length;
    const rowsHtml = items.map(b => {
        const isQuote = Boolean(b.is_quote_currency);
        const amt = Number(b.amount || 0);
        const roleTag = isQuote
            ? `<span class="tag">${t('计价稳定币 (可用本金)', 'Quote Cash')}</span>`
            : `<span class="tag tag-cyan">${t('基础币现货持仓', 'Base Spot')}</span>`;
        const actionHtml = isQuote
            ? `<span class="muted">${t('计价币免卖出', 'Quote Currency')}</span>`
            : (b.can_market_sell
                ? `<button type="button" class="btn btn-xs btn-danger" data-perm="strategy_edit" onclick="sellInstanceSpot('${safeId}', '${escapeHtml(b.exchange)}', '${escapeHtml(b.asset)}')">${t('市价卖出', 'Market Sell')}</button>`
                : `<span class="muted">${amt > 0 ? t('低于最小下单额', 'Below Min Lot') : t('零持仓', 'Zero')}</span>`);
        return `<tr>
            <td><strong>${escapeHtml(String(b.exchange).toUpperCase())}</strong></td>
            <td class="mono"><strong>${escapeHtml(b.asset)}</strong></td>
            <td>${roleTag}</td>
            <td class="num mono"><strong>${fmtNum(amt, 6)}</strong></td>
            <td class="num mono">$${fmtNum(b.usd_price, 4)}</td>
            <td class="num mono"><strong>$${fmtNum(b.usd_value, 2)}</strong></td>
            <td>${actionHtml}</td>
        </tr>`;
    }).join('') || `<tr><td colspan="7" class="muted">${t('绑定交易所暂无已同步的现货资产余额。', 'No synced Spot balances on bound exchanges.')}</td></tr>`;

    return `<div class="panel">
        <div class="panel-header">
            <div>
                <span class="panel-title">${t('现货余额', 'Spot balances')}</span>
                <span class="panel-meta" style="margin-left:8px;">${t(`${sellableCnt} 项可卖`, `${sellableCnt} sellable`)}</span>
            </div>
            <button type="button" class="btn btn-xs btn-danger" data-perm="strategy_edit" ${sellableCnt === 0 ? 'disabled' : ''} onclick="sellInstanceSpot('${safeId}')">${t('一键卖出现货', 'Sell All Base Spot')}</button>
        </div>
        <div class="panel-body flush table-scroll">
            <table>
                <thead><tr><th>${t('交易所', 'Exchange')}</th><th>${t('币种', 'Asset')}</th><th>${t('资产角色', 'Role')}</th><th class="num">${t('可用余额', 'Balance')}</th><th class="num">${t('参考单价', 'Est. Price')}</th><th class="num">${t('折合美元', 'USD Value')}</th><th>${t('快速卖出', 'Quick Sell')}</th></tr></thead>
                <tbody>${rowsHtml}</tbody>
            </table>
        </div>
    </div>`;
}

/**
 * 渲染策略详情页的「历史成交」分页面板（合并策略双腿成交回报与交易所真实撮合成交）。
 * @param {object} d 策略实况对象
 * @param {object} sl 策略专属账本对象
 * @returns {string}
 */
function buildStrategyDetailTradesTabHtml(d, sl) {
    const botRows = (d.recent_executions || []).map(ex => {
        const pnl = Number(ex.realized_pnl_usd || 0);
        return `<tr>
            <td class="mono muted">${fmtTime(ex.timestamp_ms)}</td>
            <td><span class="tag tag-cyan">${t('策略双腿单', 'Bot Dual-Leg')}</span></td>
            <td>${formatExecutionLegsHtml(ex.leg_results)}</td>
            <td class="num mono">$${fmtNum(ex.total_fees_usd, 4)}</td>
            <td class="num mono ${pnl >= 0 ? 'pos' : 'neg'}"><strong>${pnl >= 0 ? '+' : ''}$${fmtNum(pnl, 4)}</strong></td>
            <td><span class="tag ${ex.status === 'filled' ? 'tag-positive' : 'tag-warning'}">${escapeHtml(String(ex.status).toUpperCase())}</span></td>
        </tr>`;
    });
    const venueRows = (sl.trade_history || []).map(tr => {
        const pnl = Number(tr.realized_pnl_usd || 0);
        const isBuy = tr.side === 'buy';
        return `<tr>
            <td class="mono muted">${fmtTime(tr.timestamp_ms)}</td>
            <td><strong>${escapeHtml(String(tr.exchange).toUpperCase())}</strong> · <span class="tag">${escapeHtml(tr.role)}</span></td>
            <td class="mono"><strong class="${isBuy ? 'pos' : 'cyan-text'}">${isBuy ? 'BUY' : 'SELL'}</strong> ${escapeHtml(tr.symbol)} @ $${fmtNum(tr.price, 4)} × ${tr.qty} ($${fmtNum(tr.quote_qty_usd, 2)})</td>
            <td class="num mono">${fmtNum(tr.fee, 5)} ${escapeHtml(tr.fee_asset)}</td>
            <td class="num mono ${pnl > 0 ? 'pos' : (pnl < 0 ? 'neg' : 'muted')}">${pnl !== 0 ? `${pnl > 0 ? '+' : ''}$${fmtNum(pnl, 4)}` : '--'}</td>
            <td class="mono muted">#${escapeHtml(tr.trade_id)}</td>
        </tr>`;
    });
    const allRows = [...botRows, ...venueRows].join('') || `<tr><td colspan="6" class="muted">${t('暂无历史成交记录。', 'No historical trade fills recorded yet.')}</td></tr>`;
    return `<div class="panel"><div class="panel-header"><span class="panel-title">${t('历史成交明细（策略双腿成交 + 交易所真实撮合成交）', 'Historical Trade Fills')}</span></div><div class="panel-body flush table-scroll"><table><thead><tr><th>${t('时间', 'Time')}</th><th>${t('来源 / 角色', 'Source')}</th><th>${t('成交详情', 'Execution Detail')}</th><th class="num">${t('手续费', 'Fee')}</th><th class="num">${t('已实现盈亏', 'Realized PnL')}</th><th>${t('状态 / 成交号', 'Status / ID')}</th></tr></thead><tbody>${allRows}</tbody></table></div></div>`;
}

/**
 * 渲染策略详情页的「仓位历史 / 历史订单 / 历史成交 / 候选差价」分页面板 HTML。
 * @param {object} d 策略实况对象
 * @param {object} sl 策略专属账本对象
 * @param {string} tab 当前激活分段
 * @returns {string}
 */
function buildStrategyDetailHistoryTabHtml(d, sl, tab) {
    if (tab === 'trades') {
        return buildStrategyDetailTradesTabHtml(d, sl);
    }
    if (tab === 'pos_history') {
        const rows = (sl.position_history || []).map(p => {
            const pnl = Number(p.realized_pnl_usd || 0);
            const fund = Number(p.funding_usd || 0);
            return `<tr>
                <td class="mono muted">${fmtTime(p.closed_at_ms)}</td>
                <td><strong>${escapeHtml(String(p.exchange).toUpperCase())}</strong></td>
                <td class="mono"><strong>${escapeHtml(p.symbol)}</strong></td>
                <td><span class="tag mono">${escapeHtml(p.direction)}</span></td>
                <td class="num mono">${p.closed_qty} ($${fmtNum(p.notional_usd, 2)})</td>
                <td class="num mono">$${fmtNum(p.entry_price, 4)} → $${fmtNum(p.exit_price, 4)}</td>
                <td class="num mono ${fund >= 0 ? 'pos' : 'neg'}">${fund >= 0 ? '+' : ''}$${fmtNum(fund, 4)}</td>
                <td class="num mono ${pnl >= 0 ? 'pos' : 'neg'}"><strong>${pnl >= 0 ? '+' : ''}$${fmtNum(pnl, 4)}</strong></td>
                <td class="muted">${escapeHtml(p.close_reason || '--')}</td>
            </tr>`;
        }).join('') || `<tr><td colspan="9" class="muted">${t('暂无历史已平仓位记录（当在途仓位平仓或止损全平时将自动归档至此）。', 'No closed position history archived for this strategy yet.')}</td></tr>`;
        return `<div class="panel"><div class="panel-header"><span class="panel-title">${t('历史仓位归档记录', 'Closed Position History')}</span></div><div class="panel-body flush table-scroll"><table><thead><tr><th>${t('平仓时间', 'Closed At')}</th><th>${t('交易所', 'Venue')}</th><th>${t('币对', 'Pair')}</th><th>${t('方向', 'Side')}</th><th class="num">${t('平仓数量 (名义额)', 'Qty')}</th><th class="num">${t('开仓价 → 平仓价', 'Entry → Exit')}</th><th class="num">${t('累计资金费', 'Funding')}</th><th class="num">${t('已实现盈亏', 'Realized PnL')}</th><th>${t('平仓原因', 'Reason')}</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
    }
    if (tab === 'orders') {
        const rows = (sl.order_history || []).map(o => {
            const stInfo = classifyLedgerOrderStatus(o.status);
            const isBuy = o.side === 'buy';
            const avgTxt = Number(o.avg_fill_price || 0) > 0 ? `$${fmtNum(o.avg_fill_price, 4)}` : '--';
            return `<tr>
                <td class="mono muted">${fmtTime(o.updated_at_ms || o.created_at_ms)}</td>
                <td><strong>${escapeHtml(String(o.exchange).toUpperCase())}</strong> · <span class="tag">${o.instrument === 'spot' ? t('现货', 'Spot') : t('永续', 'Perp')}</span></td>
                <td class="mono"><strong>${escapeHtml(o.symbol)}</strong></td>
                <td><span class="mono ${isBuy ? 'pos' : 'cyan-text'}"><strong>${isBuy ? 'BUY' : 'SELL'}</strong></span> · <span class="mono muted">${escapeHtml(o.order_type)}${o.reduce_only ? ' (RO)' : ''}</span></td>
                <td class="num mono">$${fmtNum(o.price, 4)} / ${avgTxt}</td>
                <td class="num mono">${o.executed_qty} / ${o.orig_qty}</td>
                <td class="num mono">$${fmtNum(o.notional_usd, 2)}</td>
                <td class="mono muted">#${escapeHtml(o.order_id)}</td>
                <td><span class="tag ${stInfo.cls}">${stInfo.label}</span></td>
            </tr>`;
        }).join('') || `<tr><td colspan="9" class="muted">${t('该策略关联交易所与币对下暂无历史或活跃委托订单。', 'No orders synced for this strategy scope yet.')}</td></tr>`;
        return `<div class="panel"><div class="panel-header"><span class="panel-title">${t('历史与当前委托订单', 'Order History & Resting Orders')}</span></div><div class="panel-body flush table-scroll"><table><thead><tr><th>${t('时间', 'Time')}</th><th>${t('交易所 / 市场', 'Venue')}</th><th>${t('币对', 'Pair')}</th><th>${t('方向 / 类型', 'Side / Type')}</th><th class="num">${t('委托价 / 均价', 'Limit / Avg')}</th><th class="num">${t('已成 / 委托量', 'Filled / Qty')}</th><th class="num">${t('名义额', 'Notional')}</th><th>${t('订单号', 'Order ID')}</th><th>${t('状态', 'Status')}</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
    }
    const minBps = Number(d.min_net_spread_bps || 0);
    const candRows = (d.recent_candidates || []).map(c => {
        const sym = c.legs?.[0]?.symbol || '--';
        const edge = Number(c.net_edge_bps || 0);
        const hit = edge >= minBps;
        const route = (c.legs || []).map(l => `${String(l.side).toUpperCase()} ${String(l.exchange).toUpperCase()} @ $${fmtNum(l.expected_price, 4)}`).join(' → ');
        return `<tr>
            <td class="mono muted">${fmtTime(c.detected_at_ms)}</td>
            <td class="mono"><strong>${escapeHtml(sym)}</strong></td>
            <td class="mono">${escapeHtml(route)}</td>
            <td class="num mono">$${fmtNum(c.notional_usd, 2)}</td>
            <td class="num mono ${hit ? 'pos' : 'cyan-text'}"><strong>+${fmtNum(edge, 2)} bps</strong></td>
            <td><span class="tag ${hit ? 'tag-positive' : 'tag'}">${hit ? t('达标可触发', 'QUALIFIED') : t('低于门槛', 'SUB-THRESHOLD')}</span></td>
        </tr>`;
    }).join('') || `<tr><td colspan="6" class="muted">${t('暂无近期同路由候选差价记录', 'No recent candidate spreads recorded')}</td></tr>`;
    return `<div class="panel"><div class="panel-header"><span class="panel-title">${t('最近捕获双所候选差价明细 (Top 12)', 'Recent Candidate Spreads (Top 12)')}</span></div><div class="panel-body flush table-scroll"><table><thead><tr><th>${t('时间', 'Time')}</th><th>${t('币对', 'Pair')}</th><th>${t('双腿方向与盘口价', 'Legs & Book Prices')}</th><th class="num">${t('测算名义额', 'Notional')}</th><th class="num">${t('扣费净差价', 'Net Edge')}</th><th>${t('状态', 'Gate')}</th></tr></thead><tbody>${candRows}</tbody></table></div></div>`;
}

/**
 * 生成策略列表行内的独立亏损保护状态与阈值徽标 HTML。
 * @param {object} inst 策略实例对象
 * @returns {string}
 */
function buildInstanceLossGuardTagsHtml(inst) {
    if (inst.loss_guard_tripped) {
        const tip = escapeHtml(inst.loss_guard_reason || t('单策略亏损已达阈值自动保护停机', 'Per-strategy loss guard tripped'));
        return `<span class="neg" title="${tip}">${t('亏损保护已停机', 'Loss guard tripped')}</span>`;
    }
    const maxLoss = Number(inst.max_loss_usd || 0);
    if (maxLoss <= 0) {
        return '';
    }
    const actShort = inst.loss_protection_action === 'stop_only'
        ? t('仅停跑', 'Stop')
        : t('自动平仓', 'Unwind');
    return `<span class="muted">${t('亏损保护', 'Max loss')} $${fmtNum(maxLoss, 0)} · ${actShort}</span>`;
}

/** 按账户角色展示交易所和标识，便于核对同一交易所下的不同账户。 */
function buildInstanceBoundAccountsHtml(instance, accounts) {
    const roles = resolveInstanceAccountRoles(instance, accounts);
    if (!roles.allIds.length) return `<span>${t('全部启用账户', 'All active accounts')}</span>`;
    const labels = roles.allIds.map(id => {
        const exchange = accounts.get(id)?.exchange?.toUpperCase();
        let role = isMultiVenueMeshArchetype(instance.archetype) ? t('网格', 'Mesh') : t('单所', 'Venue');
        if (roles.isCross) role = id === roles.primaryId ? t('主所', 'Primary') : t('套利所', 'Target');
        return `<li><span class="muted">${role}</span> <strong>${escapeHtml(exchange)}</strong> ${escapeHtml(id)}</li>`;
    });
    if (roles.isCross && !roles.targetIds.length) {
        labels.push(`<li class="warn-text">${t('待选套利所', 'No target selected')}</li>`);
    }
    return `<ul class="config-accounts">${labels.join('')}</ul>`;
}

/** 将配置、受限币对和管理操作放在当前策略的独立工作区，使用最新的账户与规则。 */
function buildStrategyConfiguration(instance, state) {
    const accounts = new Map((state.accounts || []).map(account => [account.account_id, account]));
    const diagnosis = diagnoseInstanceAgainstRules(instance, state.rules, accounts);
    const reasons = new Map(diagnosis.blockedSymbols.map(item => [item.sym, isEn() ? item.reasonEn : item.reasonZh]));
    const pairs = instance.symbols || [];
    const symbols = pairs.map(pair => {
        const reason = reasons.get(pair);
        if (!reason) return `<li>${escapeHtml(pair)}</li>`;
        return `<li class="neg">${escapeHtml(pair)} · ${escapeHtml(reason)}</li>`;
    });
    const id = escapeHtml(instance.instance_id);
    const survival = instance.alpha_decay_50ms_survival_pct;
    const rate = survival == null ? '—' : escapeHtml(survival) + '%';
    return `<section class="panel strategy-config">
        <div class="panel-header">
            <h2 class="panel-title">${escapeHtml(archLabel(instance.archetype))}</h2>
            <button type="button" class="btn btn-xs btn-tinted" data-type="${escapeHtml(instance.archetype)}"
                data-name="${escapeHtml(localizeName(instance.name))}" onclick="openStrategyGuideModal(this.dataset.type, this.dataset.name)">
                ${t('策略原理', 'Strategy guide')}
            </button>
        </div>
        <dl class="config-fields">
            <div><dt>${t('策略标识', 'Strategy ID')}</dt><dd>${id}</dd></div>
            <div><dt>${t('运行阶段', 'Stage')}</dt><dd>${escapeHtml(stageLabel(instance.stage))}</dd></div>
            <div><dt>${t('行情深度', 'Depth')}</dt><dd>${escapeHtml(depthLabel(instance.depth_tier))}</dd></div>
            <div>
                <dt>${t('影子信号 / 存活率', 'Shadow signals / survival')}</dt>
                <dd>${Number(instance.shadow_signals_count || 0)} / ${rate}</dd>
            </div>
        </dl>
        <div class="config-line">
            <h3>${t('交易账户', 'Accounts')}</h3>
            ${buildInstanceBoundAccountsHtml(instance, accounts)}
        </div>
        <div class="config-line">
            <h3>${t('交易币对', 'Trading pairs')} (${pairs.length})</h3>
            <ul class="config-pairs">${symbols.join('') || '<li>—</li>'}</ul>
        </div>
        <div class="toolbar">
            ${renderLiveManagementActions(instance)}
            <div class="topbar-controls">
                ${renderStageAction(instance)}
                <button type="button" class="btn btn-xs btn-danger" data-perm="strategy_edit"
                    data-id="${id}" onclick="deleteInstance(this.dataset.id)">${t('删除策略', 'Delete strategy')}</button>
            </div>
        </div>
    </section>`;
}

/**
 * 生成策略的阶段切换按钮，保留当前阶段对应的唯一流转方向。
 * @param {object} instance 策略实例
 * @returns {string} 受策略编辑权限控制的操作按钮
 */
function renderStageAction(instance) {
    let target = 'shadow_paper';
    let label = t('切回模拟试跑', 'Demote to Shadow');
    if (instance.stage === 'shadow_paper') {
        target = 'canary_live';
        label = t('升级为小额实盘', 'Promote to Canary');
    } else if (instance.stage === 'canary_live') {
        target = 'production_live';
        label = t('升级为正式运行', 'Promote to Live');
    }
    return `<button type="button" class="btn btn-xs" data-perm="strategy_edit" data-id="${escapeHtml(instance.instance_id)}"
        onclick="promoteInstance(this.dataset.id, '${target}')">${label}</button>`;
}

/**
 * 根据策略开关和币对限制生成状态提示，受限原因常驻列表。
 * @param {object} instance 策略实例
 * @param {object} diagnosis 当前币对规则诊断
 * @returns {string} 运行状态标签
 */
function renderInstanceStatus(instance, diagnosis) {
    if (instance.loss_guard_tripped) return '';
    if (!instance.enabled) return `<span class="neg">${t('已停止运行', 'Stopped')}</span>`;
    const blocked = diagnosis.blockedSymbols;
    if (!blocked.length) return `<span class="pos">${t('运行中', 'Running')}</span>`;
    if (diagnosis.activeSymbols.length) {
        return `<span class="warn-text">${t(`${blocked.length} 个币对受限`, `${blocked.length} restricted pairs`)}</span>`;
    }
    const reason = isEn() ? blocked[0].reasonEn : blocked[0].reasonZh;
    return `<span class="neg">${t('受币对规则限制已停跑', 'Halted by pair rule')} · ${escapeHtml(reason)}</span>`;
}

/** 策略行仅保留可比较的运行数据和入口，长币对清单在交易配置中显示。 */
function buildAdminInstanceRowHtml(instance, accounts, rules) {
    const id = escapeHtml(instance.instance_id);
    const diagnosis = diagnoseInstanceAgainstRules(instance, rules, accounts);
    const pnl = Number(instance.realized_pnl_usd);
    return `<article class="strategy-item" data-strategy="${id}">
        <div class="strategy-identity">
            <h3>${escapeHtml(localizeName(instance.name))}</h3>
            <span class="muted">${escapeHtml(archLabel(instance.archetype))}</span>
        </div>
        <div class="strategy-state">
            <div>${renderInstanceStatus(instance, diagnosis)} ${buildInstanceLossGuardTagsHtml(instance)}</div>
            <span class="muted">${escapeHtml(stageLabel(instance.stage))}</span>
        </div>
        <div class="strategy-profit">
            <strong class="${pnl >= 0 ? 'pos' : 'neg'}">
                <span>${t('净盈亏', 'PnL')}</span> ${pnl >= 0 ? '+' : '-'}$${fmtNum(Math.abs(pnl), 4)}
            </strong>
            <span class="muted">${t('单笔', 'Order')} $${escapeHtml(instance.order_notional_usd)}</span>
        </div>
        <div class="live-actions">
            <button type="button" class="btn btn-xs btn-tinted strategy-link" data-id="${id}" onclick="openStrategyPage(this.dataset.id)">
                ${t('策略详情', 'Details')}
            </button>
            <button type="button" class="btn btn-xs strategy-config-link" data-id="${id}" data-section="config"
                onclick="openStrategyPage(this.dataset.id, {tab: this.dataset.section})">${t('交易配置', 'Settings')}</button>
            ${renderStrategyToggle(instance)}
        </div>
    </article>`;
}

/**
 * 按运行阶段排列策略列表，保留实时刷新前的按钮焦点。
 * @param {Array<object>} instances 策略实例列表
 */
function renderAdminInstances(instances) {
    const accMap = new Map((latestState?.accounts || []).map(a => [a.account_id, a]));
    const rules = latestState?.rules || [];
    const sortedInstances = [...instances].sort((a, b) =>
        stageSortRank(a.stage) - stageSortRank(b.stage) || String(a.instance_id).localeCompare(String(b.instance_id))
    );
    const items = sortedInstances.map(i => buildAdminInstanceRowHtml(i, accMap, rules));
    const empty = `<p class="panel-body muted">${t('暂无策略', 'No strategies')}</p>`;
    updateStrategyList('strategy-list', items.join('') || empty);
}

let hlpTransferIsDeposit = true;
const HLP_MIN_TRANSFER_USDC = 5;

/**
 * 将剩余锁定秒数格式化为可读的“X天 Y小时 Z分”倒计时文案。
 * @param {number} remainingSecs 剩余锁定秒数
 * @returns {string}
 */
function formatHlpLockupCountdown(remainingSecs) {
    const secs = Math.max(0, Math.floor(Number(remainingSecs || 0)));
    if (secs <= 0) return t('已解锁', 'Unlocked');
    const days = Math.floor(secs / 86400);
    const hours = Math.floor((secs % 86400) / 3600);
    const mins = Math.max(1, Math.floor((secs % 3600) / 60));
    if (days > 0) {
        return isEn() ? `${days}d ${hours}h left` : `剩余 ${days}天 ${hours}小时`;
    }
    if (hours > 0) {
        return isEn() ? `${hours}h ${mins}m left` : `剩余 ${hours}小时 ${mins}分`;
    }
    return isEn() ? `${mins}m left` : `剩余 ${mins}分钟`;
}

/**
 * 渲染资金管理页内的 Hyperliquid 官方做市金库（HLP Vault）实时指标、96h 锁仓状态与划转审计表。
 * @param {object} hv HLP 金库快照对象
 */
function renderHlpVaultCard(hv) {
    if (!hv || !document.getElementById('panel-hlp-vault')) return;
    const aprNum = Number(hv.apr_pct || 0);
    const eqNum = Number(hv.deposited_equity_usdc || 0);
    const remSecs = Number(hv.remaining_lockup_secs || 0);
    const isLive = String(hv.execution_mode_label || '').includes('LIVE');

    setText('hlp-apr', `${aprNum >= 0 ? '+' : ''}${fmtNum(aprNum, 2)}%`);
    setClass('hlp-apr', `kpi-value ${aprNum >= 0 ? 'pos' : 'neg'}`);
    const addr = String(hv.vault_address || '');
    setText('hlp-vault-addr', addr.length > 14 ? `${addr.slice(0, 8)}...${addr.slice(-6)}` : addr);
    setText('hlp-tvl', `$${fmtNum(hv.tvl_usd || 0, 0)}`);
    setText('hlp-equity', `$${fmtNum(eqNum, 2)} USDC`);

    const modeBadge = document.getElementById('hlp-mode-badge');
    if (modeBadge) {
        modeBadge.className = `tag ${isLive ? 'tag-warning' : 'tag-cyan'}`;
        modeBadge.textContent = isLive
            ? t('L1 实盘签名通道', 'L1 Mainnet Live')
            : t('本地模拟账本', 'Paper Simulation');
    }
    const syncTxt = hv.last_error
        ? `${t('提示: ', 'Note: ')}${hv.last_error}`
        : (hv.last_synced_at_ms
            ? `${t('已同步 L1 指标 · ', 'Synced L1 · ')}${formatSyncTimeShort(hv.last_synced_at_ms)}`
            : t('点击右上角「同步金库状态」拉取实时链上 APR', 'Click "Sync Vault" for live L1 APR'));
    setText('hlp-sync-meta', syncTxt);

    const lockBadge = document.getElementById('hlp-lockup-badge');
    if (eqNum <= 0) {
        if (lockBadge) {
            lockBadge.className = 'tag';
            lockBadge.textContent = t('无持仓', 'No Position');
        }
        setText('hlp-lockup-val', t('可随时存入', 'Ready to Deposit'));
        setText('hlp-lockup-sub', t(`官方强制锁定期 ${hv.lockup_hours || 96} 小时（4 天）`, `Mandatory ${hv.lockup_hours || 96}h (4-day) lockup`));
    } else if (remSecs > 0) {
        if (lockBadge) {
            lockBadge.className = 'tag tag-warning';
            lockBadge.textContent = t('4天锁仓期内', '96h Locked');
        }
        setText('hlp-lockup-val', formatHlpLockupCountdown(remSecs));
        setText('hlp-lockup-sub', `${t('解锁时间: ', 'Unlocks: ')}${fmtTime(hv.locked_until_ms)}`);
    } else {
        if (lockBadge) {
            lockBadge.className = 'tag tag-positive';
            lockBadge.textContent = t('锁定期已满 · 可赎回', 'Unlocked · Withdrawable');
        }
        setText('hlp-lockup-val', t('可全额赎回', 'Available Now'));
        setText('hlp-lockup-sub', t('已满 96 小时锁定期，可随时赎回至永续账户', '96h lockup elapsed; withdrawable to Perp margin'));
    }

    const rows = Array.isArray(hv.recent_transfers) ? hv.recent_transfers : [];
    setHtml('hlp-transfers-tbody', rows.map(r => `<tr>
        <td class="mono muted">${fmtTime(r.timestamp_ms)}</td>
        <td><span class="tag ${r.is_deposit ? 'tag-cyan' : 'tag-positive'}">${r.is_deposit ? t('存入 HLP', 'Deposit') : t('赎回 USDC', 'Withdraw')}</span></td>
        <td class="num"><strong>$${fmtNum(r.amount_usdc, 2)}</strong></td>
        <td class="mono">${escapeAccountText(r.execution_mode)}</td>
        <td><span class="tag tag-positive">${escapeAccountText(r.status)}</span></td>
        <td class="muted">${escapeAccountText(r.tx_note)}</td>
    </tr>`).join('') || `<tr><td colspan="6" class="muted">${t('暂无人工 HLP 金库划转记录', 'No manual HLP vault transfer records')}</td></tr>`);
}

function renderTreasuryView(tr) {
    const mh = tr.macro_hedge;
    setHtml('macro-hedge-tbody', (mh.rows || []).map(r => `<tr>
        <td class="mono"><strong>${r.asset}</strong></td>
        <td class="num">${r.total_spot_inventory}</td>
        <td class="num cyan-text">${r.macro_perp_short_qty}</td>
        <td class="num ${Number(r.unhedged_beta_usd) > 100 ? 'warn-text' : 'pos'}">$${fmtNum(r.unhedged_beta_usd, 2)}</td>
        <td class="num pos">${r.coverage_pct}%</td>
    </tr>`).join(''));

    setHtml('transfers-tbody', (tr.in_flight_transfers || []).map(tx => `<tr>
        <td class="mono muted">${String(tx.transfer_id).slice(0, 8)}</td>
        <td><strong>${tx.asset}</strong> · <span class="tag tag-cyan">${tx.chain}</span></td>
        <td>${tx.from_exchange.toUpperCase()} → ${tx.to_exchange.toUpperCase()}</td>
        <td class="num">${tx.amount}</td>
        <td class="num muted">${tx.chain_fee}</td>
        <td class="num pos">${tx.net_arrival_amount} ($${fmtNum(tx.usd_value, 2)})</td>
        <td><span class="tag ${tx.status === 'in_flight' ? 'tag-warning' : 'tag-positive'}">${tx.status === 'in_flight' ? t('区块链确认在途中(净值受保护)', 'In-Flight (NAV Protected)') : t('已确认到账', 'Settled')}</span></td>
        <td>${tx.status === 'in_flight' ? `<button class="btn btn-xs btn-success" onclick="settleTransfer('${tx.transfer_id}')">${t('确认已到账', 'Confirm Arrival')}</button>` : `<span class="muted">${t('已完成', 'Done')}</span>`}</td>
    </tr>`).join('') || `<tr><td colspan="8" class="muted">${t('暂无跨所提币划转记录', 'No cross-exchange transfer records')}</td></tr>`);

    if (tr.hlp_vault) {
        renderHlpVaultCard(tr.hlp_vault);
    }
}

function synthesizeWalletsFromSpecs(specs) {
    const map = new Map();
    for (const s of (specs || [])) {
        if (!s || !s.exchange) continue;
        const [rawBase, rawQuote] = String(s.symbol || '').split('/');
        const base = s.base_asset || rawBase || '';
        const quote = s.quote_asset || rawQuote || '';
        if (base) {
            const k = `${s.exchange}:${base}`;
            if (!map.has(k)) {
                map.set(k, {
                    exchange: s.exchange,
                    asset: base,
                    deposit_enabled: s.deposit_enabled !== false,
                    withdraw_enabled: s.withdraw_enabled !== false,
                    open_chains: []
                });
            }
        }
        if (quote) {
            const k = `${s.exchange}:${quote}`;
            if (!map.has(k)) {
                map.set(k, {
                    exchange: s.exchange,
                    asset: quote,
                    deposit_enabled: s.quote_deposit_enabled !== false,
                    withdraw_enabled: s.quote_withdraw_enabled !== false,
                    open_chains: []
                });
            }
        }
    }
    return Array.from(map.values());
}

function getAssetWalletStatus(exchange, asset) {
    const ex = String(exchange || '').toLowerCase();
    const coin = String(asset || '').toUpperCase();
    const found = catalogWalletsCache.find(w => String(w.exchange).toLowerCase() === ex && String(w.asset).toUpperCase() === coin);
    if (found) return found;
    return { exchange: ex, asset: coin, deposit_enabled: true, withdraw_enabled: true, open_chains: [] };
}

function describeAssetRole(asset) {
    const a = String(asset || '').toUpperCase();
    if (a === 'USDT') return `<span class="tag tag-cyan">${t('核心计价币 + 合约结算保证金', 'Primary Quote + Perp Margin')}</span>`;
    if (a === 'USDC' || a === 'FDUSD') return `<span class="tag">${t('稳定币基础币', 'Stablecoin Base')}</span>`;
    if (a === 'BTC' || a === 'ETH') return `<span class="tag tag-cyan">${t('主流基础币 + 跨币对计价币', 'Major Base + Cross-Pair Quote')}</span>`;
    return `<span class="tag">${t('现货交易基础币', 'Spot Base Coin')}</span>`;
}

function formatCoinFlagBadge(coin, depOpen, wdOpen, prefixLabel) {
    const label = prefixLabel ? `${prefixLabel} ${coin}` : coin;
    if (depOpen && wdOpen) {
        return `<span class="tag tag-positive">${label}: ${t('充✓ 提✓', 'Dep✓ Wd✓')}</span>`;
    }
    if (!depOpen && !wdOpen) {
        return `<span class="tag tag-negative">${label}: ${t('充提均暂停', 'Dep✕ Wd✕')}</span>`;
    }
    if (!depOpen) {
        return `<span class="tag tag-negative">${label}: ${t('充币暂停 · 提✓', 'Dep✕ · Wd✓')}</span>`;
    }
    return `<span class="tag tag-negative">${label}: ${t('充✓ · 提币暂停', 'Dep✓ · Wd✕')}</span>`;
}

/**
 * 格式化毫秒时间戳为简短本地时间文本。
 * @param {number} tsMs 毫秒时间戳
 * @returns {string}
 */
function formatSyncTimeShort(tsMs) {
    if (!tsMs || tsMs <= 0) {
        return t('尚未同步', 'Not synced yet');
    }
    const d = new Date(tsMs);
    return d.toLocaleTimeString([], { hour12: false });
}

/**
 * 统一接收 `/api/admin/catalog` 系列接口返回的数据并刷新同步中心、上架矩阵、单币钱包及精度表。
 * @param {object} catRes 后端目录响应对象
 * @param {boolean} options.refreshPairs 同步响应不含页面筛选条件，保留原列表并按当前条件重查。
 */
function ingestCatalogApiResponse(catRes, { refreshPairs = false } = {}) {
    if (!catRes) return;
    if (Array.isArray(catRes.venue_sync_statuses)) {
        catalogVenueStatusesCache = catRes.venue_sync_statuses;
    }
    if (Array.isArray(catRes.specs)) {
        catalogSpecsCache = catRes.specs;
    }
    if (Array.isArray(catRes.asset_wallets)) {
        catalogWalletsCache = catRes.asset_wallets.length
            ? catRes.asset_wallets
            : synthesizeWalletsFromSpecs(catalogSpecsCache);
    }
    catalogTotalsMeta.specs = catRes.total_specs_count ?? catalogSpecsCache.length;
    catalogTotalsMeta.wallets = catRes.total_wallets_count ?? catalogWalletsCache.length;
    if (refreshPairs) {
        scheduleCatalogRemoteQuery();
    } else if (Array.isArray(catRes.aggregated_pairs)) {
        catalogAggPairsCache = catRes.aggregated_pairs;
        catalogTotalsMeta.pairs = catRes.total_pairs_count ?? catalogAggPairsCache.length;
    }
    renderVenueSyncTable();
    renderPairMatrixTable();
    renderAssetWalletsTable();
    renderCatalogTable();
}

/** 在同一行展示交易所的目录数量、同步范围和来源，失败时保留上次同步信息。 */
function venueSyncRow(status) {
    const exchange = String(status.exchange).toLowerCase();
    const venue = escapeHtml(exchange);
    const syncing = _syncingVenues.has(exchange) || _syncingVenues.has('all');
    let badge = t('内置数据', 'Built-in');
    let tone = '';
    if (syncing) {
        badge = t('同步中', 'Syncing');
        tone = 'tag-cyan';
    } else if (status.last_error) {
        badge = t('待处理', 'Check');
        tone = 'tag-warning';
    } else if (status.synced) {
        badge = t('已同步', 'Synced');
        tone = 'tag-positive';
    }

    const coverage = status.wallet_auth_synced
        ? t('交易对、充提与公链', 'Pairs, wallets & chains')
        : t('公开交易对', 'Public pairs');
    const error = status.last_error ? `<small class="warn-text">${escapeHtml(status.last_error)}</small>` : '';
    const button = syncing ? t('同步中…', 'Syncing…') : t('单独同步', 'Sync');
    return `<tr>
        <td class="venue-name"><strong>${escapeHtml(exchange.toUpperCase())}</strong></td>
        <td class="venue-status"><span class="tag ${tone}">${badge}</span></td>
        <td class="num">${fmtNum(status.spot_pairs_count, 0)}</td>
        <td class="num">${fmtNum(status.perp_pairs_count, 0)}</td>
        <td class="num">${fmtNum(status.coins_count, 0)}</td>
        <td class="venue-source">${coverage}<small class="mono">${escapeHtml(status.sync_source)}</small>${error}</td>
        <td class="venue-time">${formatSyncTimeShort(status.last_sync_ms)}</td>
        <td class="venue-action">
            <button type="button" class="btn btn-xs btn-tinted" data-exchange="${venue}" ${syncing ? 'disabled' : ''}
                aria-label="${button} ${venue}" onclick="syncLiveCatalog(this.dataset.exchange)">${button}</button>
        </td>
    </tr>`;
}

/** 用同一批交易所数据更新列表、标签异常数和合计，保留用户当前选中的标签。 */
function renderVenueSyncTable() {
    const statuses = catalogVenueStatusesCache.length
        ? catalogVenueStatusesCache
        : CATALOG_VENUES.map(exchange => ({ exchange }));
    const issues = statuses.filter(status => status.last_error).length;
    const synced = statuses.filter(status => status.synced && !status.last_error).length;
    const summary = issues ? t(`${issues} 待处理`, `${issues} to check`) : `${synced}/${statuses.length}`;
    setText('venue-sync-summary', summary);
    setClass('venue-sync-summary', issues ? 'warn-text' : 'muted');

    const total = key => fmtNum(statuses.reduce((sum, status) => sum + Number(status[key] || 0), 0), 0);
    const spot = total('spot_pairs_count');
    const perp = total('perp_pairs_count');
    const coins = total('coins_count');
    setText('catalog-global-totals', t(
        `合计　现货 ${spot} 对 · 永续 ${perp} 对 · 币种记录 ${coins} 条`,
        `Total　${spot} spot · ${perp} perpetual · ${coins} asset records`
    ));
    setLabeledRows('venue-sync-tbody', statuses.map(venueSyncRow).join(''));
}

/**
 * 生成单个交易所在跨所上架矩阵表格中的现货/永续标识单元格。
 * @param {object} item 聚合交易对对象
 * @param {string} exKey 交易所标识
 * @returns {string}
 */
function formatVenueMatrixCell(item, exKey) {
    const hasSpot = (item.spot_exchanges || []).includes(exKey);
    const hasPerp = (item.perp_exchanges || []).includes(exKey);
    if (!hasSpot && !hasPerp) {
        return '<span class="muted">--</span>';
    }
    const badges = [];
    if (hasSpot) badges.push(`<span class="tag tag-cyan">${t('现货', 'Spot')}</span>`);
    if (hasPerp) badges.push(`<span class="tag">${t('永续', 'Perp')}</span>`);
    return badges.join(' ');
}

/**
 * 渲染跨交易所交易对上架矩阵表格，支持一键将任意全市场币对加入套利币对规则。
 */
function renderPairMatrixTable() {
    const tbody = document.getElementById('pair-matrix-tbody');
    if (!tbody) return;
    const ruleSet = new Set((latestState?.rules || []).map(r => String(r.symbol).toUpperCase()));
    const pairs = catalogAggPairsCache.slice(0, CATALOG_PAIR_LIMIT);
    setText('pair-matrix-summary', t(
        `显示 ${pairs.length} / ${catalogTotalsMeta.pairs} 个币对`,
        `Showing ${pairs.length} of ${catalogTotalsMeta.pairs} pairs`
    ));

    const rowsHtml = pairs.map(item => {
        const spotCnt = (item.spot_exchanges || []).length;
        const perpCnt = (item.perp_exchanges || []).length;
        const modes = [];
        if (spotCnt >= 2) {
            modes.push(`<span class="tag tag-positive">${t(`跨所现货(${spotCnt}所)`, `Spatial(${spotCnt})`)}</span>`);
        }
        if (spotCnt >= 1 && perpCnt >= 1) {
            modes.push(`<span class="tag tag-cyan">${t('期现套利', 'Funding')}</span>`);
        }
        const modeHtml = modes.length ? modes.join(' ') : `<span class="muted">${t('单所盘口', 'Single Venue')}</span>`;
        const inRules = ruleSet.has(String(item.symbol).toUpperCase());
        const symbol = escapeHtml(item.symbol);
        const action = inRules ? 'openRuleModal' : 'quickOpenRuleFromCatalog';
        const label = inRules ? t('编辑规则', 'Edit rule') : t('+ 加入规则', '+ Add rule');
        return `<tr>
            <td class="mono"><strong>${symbol}</strong></td>
            ${CATALOG_VENUES.map(exchange => `<td>${formatVenueMatrixCell(item, exchange)}</td>`).join('')}
            <td class="pair-strategies">${modeHtml}</td>
            <td>
                <button type="button" class="btn btn-xs ${inRules ? '' : 'btn-tinted'}" data-symbol="${symbol}"
                    onclick="${action}(this.dataset.symbol)">${label}</button>
            </td>
        </tr>`;
    }).join('');

    const empty = t('没有匹配的币对，请调整筛选条件或查看同步状态。', 'No matches. Adjust filters or check sync status.');
    setLabeledRows('pair-matrix-tbody', rowsHtml || `<tr><td colspan="9" class="muted">${empty}</td></tr>`);
}

/** 目录首次加载、重新进入和同步后检索沿用同一组可见筛选条件。 */
function catalogPairQuery() {
    return new URLSearchParams({
        q: document.getElementById('search-pair-matrix').value.trim(),
        quote: document.getElementById('filter-matrix-quote').value,
        min_venues: document.getElementById('filter-matrix-minv').value
    }).toString();
}

/** 合并连续输入的查询，筛选条件已变化时保留较新的结果。 */
function scheduleCatalogRemoteQuery() {
    if (_catalogMatrixTimer) clearTimeout(_catalogMatrixTimer);
    _catalogMatrixTimer = setTimeout(async () => {
        const qs = catalogPairQuery();
        try {
            const res = await apiFetch(`/api/admin/catalog/pairs?${qs}&limit=${CATALOG_PAIR_LIMIT}`);
            if (catalogPairQuery() !== qs) return;
            catalogAggPairsCache = res.aggregated_pairs || [];
            catalogTotalsMeta.pairs = res.total_pairs_count ?? catalogAggPairsCache.length;
            if (Array.isArray(res.venue_sync_statuses)) {
                catalogVenueStatusesCache = res.venue_sync_statuses;
                renderVenueSyncTable();
            }
            renderPairMatrixTable();
        } catch (e) {
            console.warn('Catalog pair search:', e.message);
            setText('pair-matrix-summary', t('查询失败，保留上次结果', 'Search failed. Showing previous results.'));
        }
    }, CATALOG_SEARCH_DELAY_MS);
}

/**
 * 单币种钱包充提表搜索与筛选防抖联动后端全量查询。
 */
function onWalletFilterInput() {
    renderAssetWalletsTable();
    if (_catalogWalletTimer) clearTimeout(_catalogWalletTimer);
    _catalogWalletTimer = setTimeout(async () => {
        const q = (document.getElementById('search-wallet-asset')?.value || '').trim();
        const ex = document.getElementById('filter-wallet-ex')?.value || 'all';
        const abn = document.getElementById('filter-wallet-status')?.value === 'abnormal';
        const qs = new URLSearchParams({ q, exchange: ex, abnormal_only: String(abn), limit: '450' });
        try {
            const res = await apiFetch(`/api/admin/catalog?${qs.toString()}`);
            if (Array.isArray(res.asset_wallets)) catalogWalletsCache = res.asset_wallets;
            catalogTotalsMeta.wallets = res.total_wallets_count ?? catalogWalletsCache.length;
            renderAssetWalletsTable();
        } catch (e) {
            console.warn('Wallet query:', e.message);
        }
    }, 180);
}

/**
 * 交易币对下单精度表搜索与筛选防抖联动后端全量查询。
 */
function onCatalogSpecFilterInput() {
    renderCatalogTable();
    if (_catalogSpecTimer) clearTimeout(_catalogSpecTimer);
    _catalogSpecTimer = setTimeout(async () => {
        const q = (document.getElementById('search-catalog')?.value || '').trim();
        const ex = document.getElementById('filter-catalog-ex')?.value || 'all';
        const quote = document.getElementById('filter-catalog-quote')?.value || 'ALL';
        const inst = document.getElementById('filter-catalog-inst')?.value || 'all';
        const qs = new URLSearchParams({ q, exchange: ex, quote, instrument: inst, limit: '450' });
        try {
            const res = await apiFetch(`/api/admin/catalog?${qs.toString()}`);
            if (Array.isArray(res.specs)) catalogSpecsCache = res.specs;
            catalogTotalsMeta.specs = res.total_specs_count ?? catalogSpecsCache.length;
            renderCatalogTable();
        } catch (e) {
            console.warn('Catalog spec query:', e.message);
        }
    }, 180);
}

/**
 * 从跨所上架矩阵一键打开「新增套利币对规则」弹窗并自动预填该币对与真实上架的交易所账户。
 * @param {string} symbol 标准币对名称
 */
function quickOpenRuleFromCatalog(symbol) {
    openRuleModal(null);
    selectSuggestedRuleSymbol(symbol);
}

function renderAssetWalletsTable() {
    const kwRaw = (document.getElementById('search-wallet-asset')?.value || '').trim().toUpperCase();
    const tokens = kwRaw ? kwRaw.split(/[\s,/|]+/).filter(Boolean) : [];
    const exFilter = (document.getElementById('filter-wallet-ex')?.value || 'all').toLowerCase();
    const statusFilter = document.getElementById('filter-wallet-status')?.value || 'all';

    const all = catalogWalletsCache.length ? catalogWalletsCache : synthesizeWalletsFromSpecs(catalogSpecsCache);
    const abnormalCount = all.filter(w => !w.deposit_enabled || !w.withdraw_enabled).length;
    const sumEl = document.getElementById('asset-wallets-summary');
    const totalWallets = Math.max(catalogTotalsMeta.wallets || 0, all.length);
    if (sumEl) {
        if (abnormalCount === 0) {
            sumEl.className = 'tag tag-positive';
            sumEl.textContent = t(`共 ${totalWallets} 项单币记录 · 当前展示全部充提正常`, `${totalWallets} Coin Wallets · All Shown Open`);
        } else {
            sumEl.className = 'tag tag-negative';
            sumEl.textContent = t(`${abnormalCount} 项单币充提暂停中（共 ${totalWallets} 项记录）`, `${abnormalCount} Coin Wallets Impaired (${totalWallets} total)`);
        }
    }

    const rows = all.filter(w => {
        if (exFilter !== 'all' && String(w.exchange).toLowerCase() !== exFilter) return false;
        if (statusFilter === 'abnormal' && w.deposit_enabled && w.withdraw_enabled) return false;
        if (!tokens.length) return true;
        const exUp = String(w.exchange).toUpperCase();
        const coinUp = String(w.asset).toUpperCase();
        const exTokens = tokens.filter(tk => ['BINANCE', 'OKX', 'BYBIT', 'ASTRALX', 'HOTCOIN', 'HYPERLIQUID'].includes(tk));
        const coinTokens = tokens.filter(tk => !['BINANCE', 'OKX', 'BYBIT', 'ASTRALX', 'HOTCOIN', 'HYPERLIQUID'].includes(tk));
        const exMatch = !exTokens.length || exTokens.some(tk => exUp.includes(tk));
        const coinMatch = !coinTokens.length || coinTokens.some(tk => coinUp.includes(tk) || exUp.includes(tk));
        return exMatch && coinMatch;
    });

    setHtml('asset-wallets-tbody', rows.slice(0, 200).map(w => {
        const dep = w.deposit_enabled !== false;
        const wd = w.withdraw_enabled !== false;
        const bothOpen = dep && wd;
        const chainsHtml = (w.open_chains && w.open_chains.length)
            ? w.open_chains.map(c => `<span class="tag">${c}</span>`).join(' ')
            : `<span class="muted">${t('默认主网通道', 'Native Mainnet')}</span>`;
        return `<tr>
            <td class="mono"><strong>${w.asset}</strong></td>
            <td><strong>${String(w.exchange).toUpperCase()}</strong></td>
            <td>${describeAssetRole(w.asset)}</td>
            <td>${chainsHtml}</td>
            <td>
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <span class="tag ${dep ? 'tag-positive' : 'tag-negative'}">${dep ? t('充币正常', 'Deposit Open') : t('充币暂停', 'Deposit Paused')}</span>
                    <button class="btn btn-xs" onclick="setAssetWalletStatus('${w.exchange}', '${w.asset}', ${!dep}, ${wd})">${dep ? t('暂停充币', 'Pause Dep') : t('恢复充币', 'Open Dep')}</button>
                </div>
            </td>
            <td>
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <span class="tag ${wd ? 'tag-positive' : 'tag-negative'}">${wd ? t('提币正常', 'Withdraw Open') : t('提币暂停', 'Withdraw Paused')}</span>
                    <button class="btn btn-xs" onclick="setAssetWalletStatus('${w.exchange}', '${w.asset}', ${dep}, ${!wd})">${wd ? t('暂停提币', 'Pause Wd') : t('恢复提币', 'Open Wd')}</button>
                </div>
            </td>
            <td>
                <button class="btn btn-xs ${bothOpen ? '' : 'btn-success'}" onclick="setAssetWalletStatus('${w.exchange}', '${w.asset}', ${!bothOpen}, ${!bothOpen})">${bothOpen ? t('一键暂停充提', 'Suspend Both') : t('一键恢复充提', 'Restore Both')}</button>
            </td>
        </tr>`;
    }).join('') || `<tr><td colspan="7" class="muted">${t('没有匹配筛选条件的单币种钱包记录', 'No matching coin wallet entries')}</td></tr>`);
}

function renderCatalogTable() {
    const kw = (document.getElementById('search-catalog')?.value || '').trim().toUpperCase();
    const exFilter = (document.getElementById('filter-catalog-ex')?.value || 'all').toLowerCase();
    const quoteFilter = (document.getElementById('filter-catalog-quote')?.value || 'ALL').toUpperCase();
    const instFilter = document.getElementById('filter-catalog-inst')?.value || 'all';
    const rows = catalogSpecsCache.filter(s => {
        if (exFilter !== 'all' && String(s.exchange).toLowerCase() !== exFilter) return false;
        if (quoteFilter !== 'ALL' && String(s.quote_asset).toUpperCase() !== quoteFilter) return false;
        if (instFilter !== 'all' && s.instrument !== instFilter) return false;
        return !kw || s.symbol.includes(kw) || s.exchange.toUpperCase().includes(kw);
    });
    const metaEl = document.getElementById('catalog-specs-summary');
    if (metaEl) {
        const totalSpecs = Math.max(catalogTotalsMeta.specs || 0, rows.length);
        metaEl.textContent = t(`共匹配 ${totalSpecs} 条规格（展示前 ${Math.min(rows.length, 150)} 条）`, `Matched ${totalSpecs} specs (showing ${Math.min(rows.length, 150)})`);
    }
    setHtml('catalog-tbody', rows.slice(0, 150).map(s => {
        const [rawBase, rawQuote] = String(s.symbol || '').split('/');
        const base = s.base_asset || rawBase || 'BTC';
        const quote = s.quote_asset || rawQuote || 'USDT';
        const baseW = getAssetWalletStatus(s.exchange, base);
        const quoteW = getAssetWalletStatus(s.exchange, quote);
        const baseDep = s.deposit_enabled !== undefined ? s.deposit_enabled : baseW.deposit_enabled;
        const baseWd = s.withdraw_enabled !== undefined ? s.withdraw_enabled : baseW.withdraw_enabled;
        const quoteDep = s.quote_deposit_enabled !== undefined ? s.quote_deposit_enabled : quoteW.deposit_enabled;
        const quoteWd = s.quote_withdraw_enabled !== undefined ? s.quote_withdraw_enabled : quoteW.withdraw_enabled;

        let walletBadgesHtml = '';
        let actionHtml = '';
        if (s.instrument === 'spot') {
            walletBadgesHtml = `<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                ${formatCoinFlagBadge(base, baseDep, baseWd, t('基础币', 'Base'))}
                ${formatCoinFlagBadge(quote, quoteDep, quoteWd, t('计价币', 'Quote'))}
            </div>`;
            actionHtml = `<button class="btn btn-xs" onclick="focusPairWallets('${s.exchange}', '${base}', '${quote}')">${t(`管理 ${base}/${quote} 充提`, `Manage ${base}/${quote}`)}</button>`;
        } else {
            walletBadgesHtml = `<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                <span class="tag">${t('合约无链上充提', 'Perp: No Chain Transfer')}</span>
                ${formatCoinFlagBadge(quote, quoteDep, quoteWd, t('保证金', 'Margin'))}
            </div>`;
            actionHtml = `<button class="btn btn-xs" onclick="focusPairWallets('${s.exchange}', '${quote}', '')">${t(`管理 ${quote} 保证金`, `Manage ${quote}`)}</button>`;
        }

        return `<tr>
            <td class="mono">
                <strong>${s.symbol}</strong>
                <div class="muted" style="font-size:11px;">${t(`基础币: ${base} · 计价币: ${quote}`, `Base: ${base} · Quote: ${quote}`)}</div>
            </td>
            <td>${s.exchange.toUpperCase()}</td>
            <td><span class="tag ${s.instrument === 'spot' ? 'tag-cyan' : ''}">${s.instrument === 'spot' ? t('现货', 'Spot') : t('永续合约', 'Perp')}</span></td>
            <td class="num">${s.price_tick}</td>
            <td class="num">${s.qty_step}</td>
            <td class="num cyan-text">${s.contract_multiplier}</td>
            <td class="num">$${s.min_notional_usd}</td>
            <td class="num">${s.instrument === 'perp' ? s.funding_interval_hours + t(' 小时', 'h') : '--'}</td>
            <td>${walletBadgesHtml}</td>
            <td>${actionHtml}</td>
        </tr>`;
    }).join('') || `<tr><td colspan="10" class="muted">${t('没有匹配的交易币对精度记录', 'No matching trading pair specs')}</td></tr>`);
}

/**
 * 渲染向导页常用套利策略模板卡片。
 */
function renderPresetsGrid() {
    setHtml('presets-grid', (presetsCache || []).map(p => `<div class="step-card">
        <div>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
                <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <strong style="font-size:14px;">${isEn() ? p.title_en : p.title_zh}</strong>
                    <button class="tip-pill-btn" onclick="openStrategyGuideModal('${p.archetype}', '${(isEn() ? p.title_en : p.title_zh).replace(/'/g, '')}')">${t('ⓘ 策略详解', 'ⓘ Strategy Guide')}</button>
                </div>
                <span class="tag tag-cyan">${depthLabel(p.recommended_depth)}</span>
            </div>
            <div class="muted">${isEn() ? p.description_en : p.description_zh}</div>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="muted">${t(`最低净利: ${p.min_net_spread_bps} bps · 默认单笔: $${p.default_notional_usd}`, `Min Edge: ${p.min_net_spread_bps} bps · Default Size: $${p.default_notional_usd}`)}</span>
            <button type="button" class="btn btn-xs btn-tinted" data-perm="strategy_edit" onclick="instantiatePreset('${p.template_id}')">${t('一键添加并试跑', 'Instantiate in Shadow')}</button>
        </div>
    </div>`).join(''));
}

let _adminConfigFetchedAtMs = 0;
let _adminConfigInFlight = null;

/**
 * 独立异步拉取管理后台配置与数据库状态，不阻塞任何纯内存管理接口的毫秒级渲染。
 * @param {boolean} [force=false] 是否忽略短时缓存强制重新探测
 */
async function fetchAdminConfigNonBlocking(force = false) {
    if (!sessionToken) return;
    const now = Date.now();
    if (!force && _adminConfigFetchedAtMs > 0 && now - _adminConfigFetchedAtMs < 15000) {
        return;
    }
    if (_adminConfigInFlight) return _adminConfigInFlight;

    _adminConfigInFlight = apiFetch('/api/admin/config')
        .then(cfgRes => {
            _adminConfigFetchedAtMs = Date.now();
            const alertsPane = document.getElementById('view-adm-alerts');
            const editingAlerts = _alertsFormDirty || (alertsPane && alertsPane.contains(document.activeElement));
            if (cfgRes.config?.alerts && !editingAlerts) {
                const al = cfgRes.config.alerts;
                document.getElementById('al-feishu').value = al.feishu_webhook_url || '';
                document.getElementById('al-slack').value = al.slack_webhook_url || '';
                document.getElementById('al-tg-tok').value = al.telegram_bot_token || '';
                document.getElementById('al-tg-chat').value = al.telegram_chat_id || '';
                document.getElementById('al-on-rb').checked = al.notify_on_rollback;
                document.getElementById('al-on-cb').checked = al.notify_on_circuit_breaker;
                document.getElementById('al-on-sk').checked = al.notify_on_skew;
                bindAlertsDirtyWatcherOnce();
            }
            if (cfgRes.database_status) {
                renderDatabaseStatus(cfgRes.database_status);
            }
        })
        .catch(err => {
            console.warn('Admin config fetch:', err.message);
        })
        .finally(() => {
            _adminConfigInFlight = null;
        });
    return _adminConfigInFlight;
}

/**
 * 按当前视图或指定范围按需并发刷新后台数据：各纯内存接口独立即到即渲（~2ms），
 * 绝不被跨地域云数据库连接探测（/api/admin/config）拖慢阻塞。
 * @param {string} [targetView] 可选目标视图 ID；不传时并发刷新全部内存模块
 */
async function refreshAdminExtras(targetView) {
    if (!sessionToken) return;
    const tasks = [];
    const loadAll = !targetView;

    if (targetView === 'adm-exchange-ledger') {
        tasks.push(
            apiFetch('/api/admin/exchange-ledger').then(res => {
                if (latestState && res?.exchange_ledger) {
                    latestState.exchange_ledger = res.exchange_ledger;
                    if (res.wallets) latestState.wallets = res.wallets;
                    renderGlobalChrome(latestState);
                    if (currentView === 'adm-exchange-ledger') {
                        renderAdminExchangeLedger(latestState);
                    }
                }
            }).catch(e => console.warn('Exchange ledger refresh:', e.message))
        );
    }

    if (loadAll || targetView === 'adm-catalog' || targetView === 'adm-wallets' || targetView === 'adm-precision') {
        const isCatalog = targetView === 'adm-catalog';
        const params = isCatalog ? catalogPairQuery() : 'min_venues=2&quote=USDT';
        tasks.push(
            apiFetch(`/api/admin/catalog?${params}&limit=400`).then(catRes => {
                if (isCatalog && catalogPairQuery() !== params) return;
                ingestCatalogApiResponse(catRes);
                applyRbacUiLocks();
            }).catch(e => console.warn('Catalog refresh:', e.message))
        );
    }

    if (loadAll || targetView === 'adm-wizard') {
        tasks.push(
            apiFetch('/api/admin/instances').then(instRes => {
                presetsCache = instRes.presets || [];
                renderPresetsGrid();
                applyRbacUiLocks();
            }).catch(e => console.warn('Presets refresh:', e.message))
        );
    }

    if (loadAll || targetView === 'adm-subscriptions') {
        tasks.push(
            apiFetch('/api/admin/subscriptions').then(subRes => {
                if (subRes && subRes.subscriptions) {
                    renderSubscriptionTopics(subRes.subscriptions);
                    applyRbacUiLocks();
                }
            }).catch(e => console.warn('Subscriptions refresh:', e.message))
        );
    }

    if (loadAll || targetView === 'adm-users') {
        tasks.push(
            apiFetch('/api/admin/users').then(usrRes => {
                renderUsersAndSessions(usrRes.users || [], usrRes.sessions || []);
                applyRbacUiLocks();
            }).catch(e => console.warn('Users refresh:', e.message))
        );
    }

    if (loadAll || targetView === 'adm-system') {
        tasks.push(
            apiFetch('/api/admin/config/versions').then(verRes => {
                setHtml('versions-tbody', (verRes.versions || []).map(v => `<tr>
                    <td class="mono cyan-text"><strong>v${Number(v.version) || 0}</strong></td>
                    <td class="mono muted">${fmtTime(v.timestamp_ms)}</td>
                    <td class="mono">${escapeHtml(v.actor)}</td>
                    <td>${escapeHtml(v.note)}</td>
                    <td><button type="button" class="btn btn-xs btn-tinted" data-perm="super_admin" onclick="rollbackConfig(${Number(v.version) || 0})">${t('恢复此版本', 'Rollback')}</button></td>
                </tr>`).join(''));
                applyRbacUiLocks();
            }).catch(e => console.warn('Versions refresh:', e.message)),
            apiFetch('/api/admin/audit-logs').then(audRes => {
                setHtml('audit-tbody', (audRes.entries || []).slice(0, 30).map(e => `<tr>
                    <td class="mono muted">${fmtTime(e.timestamp_ms)}</td>
                    <td class="mono"><strong>${escapeHtml(e.actor)}</strong></td>
                    <td class="mono cyan-text">v${Number(e.config_version) || 0}</td>
                    <td><span class="tag">${escapeHtml(e.category)}</span></td>
                    <td class="mono">${escapeHtml(e.action)}</td>
                    <td>${escapeHtml(e.summary)}</td>
                </tr>`).join(''));
            }).catch(e => console.warn('Audit refresh:', e.message))
        );
    }

    if (loadAll || targetView === 'adm-treasury') {
        tasks.push(
            apiFetch('/api/admin/treasury/hlp-vault').then(hlpRes => {
                if (hlpRes.hlp_vault) {
                    if (latestState?.treasury) latestState.treasury.hlp_vault = hlpRes.hlp_vault;
                    renderHlpVaultCard(hlpRes.hlp_vault);
                }
            }).catch(e => console.warn('HLP vault refresh:', e.message))
        );
    }

    if (loadAll || targetView === 'adm-alerts' || targetView === 'adm-system') {
        fetchAdminConfigNonBlocking(false);
    }

    await Promise.all(tasks);
}

// ================= MODAL EDITORS (ZERO RAW ID TYPING) =================

function updateSpreadHelper() {
    const bps = Number(document.getElementById('rule-spread').value || 0);
    const pct = (bps / 100).toFixed(3);
    const usdPer1k = (1000 * bps / 10000).toFixed(2);
    document.getElementById('rule-spread-helper').textContent =
        `约合 ${pct}% 净利润（扣除双边手续费后，每交易 $1,000 至少净赚 $${usdPer1k} 才会下单）`;
}

let editingRuleOriginalSymbol = null;
let editingAccountOriginalId = null;
let editingAccountSnapshot = null;
let pendingClearAccountCredentials = false;
let autoDowngradedEnvForClear = false;

/**
 * 转义账户脱敏密钥或提示文本中的 HTML 特殊字符。
 * @param {string} raw 原始字符串
 * @returns {string}
 */
function escapeAccountText(raw) {
    return escapeHtml(raw);
}

function pickNextUnconfiguredPair() {
    const existingSet = new Set((latestState?.rules || []).map(r => String(r.symbol).toUpperCase()));
    const candidates = [
        'BNB/USDT', 'DOGE/USDT', 'USDC/USDT', 'FDUSD/USDT',
        'SOL/BTC', 'SOL/ETH', 'AVAX/USDT', 'LINK/USDT', 'TON/USDT', 'SUI/USDT'
    ];
    for (const c of candidates) {
        if (!existingSet.has(c)) return c;
    }
    return '';
}

function pickNextUnusedAccountId() {
    const existingIds = new Set((latestState?.accounts || []).map(a => String(a.account_id).toLowerCase()));
    for (let idx = 2; idx <= 99; idx++) {
        const suffix = String(idx).padStart(2, '0');
        const id = `bn-sub-${suffix}`;
        if (!existingIds.has(id)) {
            return { id, label: t(`币安子账户 ${suffix}`, `Binance Subaccount ${suffix}`) };
        }
    }
    return { id: `sub-${Date.now().toString().slice(-4)}`, label: t('新建子账户', 'New Subaccount') };
}

/**
 * 查找指定交易对在已同步缓存中的跨所上架记录（现货交易所列表与永续交易所列表）。
 * @param {string} symbol 标准交易对
 * @returns {{spotSet: Set<string>, perpSet: Set<string>, found: boolean}}
 */
function lookupSyncedPairVenues(symbol) {
    const sym = String(symbol || '').trim().toUpperCase();
    const agg = catalogAggPairsCache.find(p => String(p.symbol).toUpperCase() === sym);
    if (agg) {
        return {
            spotSet: new Set((agg.spot_exchanges || []).map(x => String(x).toLowerCase())),
            perpSet: new Set((agg.perp_exchanges || []).map(x => String(x).toLowerCase())),
            found: true
        };
    }
    const matchingSpecs = catalogSpecsCache.filter(s => String(s.symbol).toUpperCase() === sym);
    if (matchingSpecs.length) {
        const spotSet = new Set(matchingSpecs.filter(s => s.instrument === 'spot').map(s => String(s.exchange).toLowerCase()));
        const perpSet = new Set(matchingSpecs.filter(s => s.instrument === 'perp').map(s => String(s.exchange).toLowerCase()));
        return { spotSet, perpSet, found: true };
    }
    return { spotSet: new Set(), perpSet: new Set(), found: false };
}

/**
 * 根据选定币对的真实跨所上架矩阵更新弹窗内的 5 所上架提示栏，并在新建规则时自动只勾选已上架账户。
 * @param {string} symbol 交易对
 * @param {boolean} autoTickAccounts 是否自动按上架状态更新勾选框
 */
function applyRuleListingMatrixToForm(symbol, autoTickAccounts) {
    const bar = document.getElementById('rule-listing-matrix-bar');
    const sym = String(symbol || '').trim().toUpperCase();
    if (!bar || !sym) {
        if (bar) bar.innerHTML = '';
        return;
    }
    const info = lookupSyncedPairVenues(sym);
    if (!info.found) {
        bar.innerHTML = `<span class="muted">${t('提示：可在上方输入币名关键字点击候选胶囊，自动校验 6 家交易所现货/永续上架状态。', 'Tip: Type a coin keyword above to check 6-venue Spot/Perp listing availability.')}</span>`;
        return;
    }
    const pills = CATALOG_VENUES.map(ex => {
        const s = info.spotSet.has(ex);
        const p = info.perpSet.has(ex);
        if (s && p) return `<span class="tag tag-positive">${ex.toUpperCase()}: ${t('现✓ 合✓', 'Spot✓ Perp✓')}</span>`;
        if (s) return `<span class="tag tag-cyan">${ex.toUpperCase()}: ${t('仅现货', 'Spot Only')}</span>`;
        if (p) return `<span class="tag">${ex.toUpperCase()}: ${t('仅永续', 'Perp Only')}</span>`;
        return `<span class="tag muted">${ex.toUpperCase()}: ${t('未上架', 'Unlisted')}</span>`;
    }).join(' ');
    bar.innerHTML = `<strong>${escapeAccountText(sym)} ${t('各所真实上架：', 'Live Listings:')}</strong> ${pills}`;

    if (autoTickAccounts && !editingRuleOriginalSymbol) {
        const accounts = latestState?.accounts || [];
        const accExMap = new Map(accounts.map(a => [a.account_id, String(a.exchange).toLowerCase()]));
        document.querySelectorAll('input[name="rule-spot-acc"]').forEach(cb => {
            const ex = accExMap.get(cb.value);
            cb.checked = Boolean(ex && info.spotSet.has(ex));
        });
        document.querySelectorAll('input[name="rule-perp-acc"]').forEach(cb => {
            const ex = accExMap.get(cb.value);
            cb.checked = Boolean(ex && info.perpSet.has(ex));
        });
    }
}

/**
 * 点击新增套利币对弹窗中的候选币对胶囊，自动填入币对、分类标签及各所已上架账户勾选状态。
 * @param {string} symbol 选中的标准币对
 */
function selectSuggestedRuleSymbol(symbol) {
    const sym = String(symbol || '').trim().toUpperCase();
    const input = document.getElementById('rule-sym');
    if (input && !editingRuleOriginalSymbol) {
        input.value = sym;
    }
    const catSel = document.getElementById('rule-cat');
    if (catSel && !editingRuleOriginalSymbol) {
        const [base, quote] = sym.split('/');
        if (quote && quote !== 'USDT' && quote !== 'USDC' && quote !== 'FDUSD') {
            catSel.value = 'CROSS';
        } else if (['BTC', 'ETH', 'SOL', 'BNB'].includes(base)) {
            catSel.value = 'MAJOR';
        } else {
            catSel.value = 'ALTCOIN';
        }
    }
    const strip = document.getElementById('rule-catalog-suggestions');
    if (strip) strip.innerHTML = '';
    onRuleSymbolInput(true);
}

/** 根据币对输入更新上架信息和已有规则提示，点击候选项时跳过远程联想。 */
function onRuleSymbolInput(skipRemoteSuggest) {
    const banner = document.getElementById('rule-dup-banner');
    const sym = (document.getElementById('rule-sym')?.value || '').trim().toUpperCase();
    applyRuleListingMatrixToForm(sym, !editingRuleOriginalSymbol);

    if (!skipRemoteSuggest && !editingRuleOriginalSymbol) {
        if (_ruleSuggestTimer) clearTimeout(_ruleSuggestTimer);
        _ruleSuggestTimer = setTimeout(async () => {
            const strip = document.getElementById('rule-catalog-suggestions');
            if (!strip) return;
            const kw = (document.getElementById('rule-sym')?.value || '').trim();
            try {
                const qs = new URLSearchParams({ q: kw, min_venues: '1', limit: '8' });
                const res = await apiFetch(`/api/admin/catalog/pairs?${qs.toString()}`);
                const items = res.aggregated_pairs || [];
                items.forEach(it => {
                    if (!catalogAggPairsCache.some(x => x.symbol === it.symbol)) {
                        catalogAggPairsCache.push(it);
                    }
                });
                applyRuleListingMatrixToForm(sym, true);
                strip.innerHTML = items
                    .filter(it => it.symbol !== sym)
                    .slice(0, 6)
                    .map(it => `<button type="button" class="pair-suggest-chip" onclick="selectSuggestedRuleSymbol('${it.symbol}')"><strong class="mono">${it.symbol}</strong><span class="muted">${it.spot_exchanges.length}${t('现', 'S')}/${it.perp_exchanges.length}${t('合', 'P')}</span></button>`)
                    .join('');
            } catch (err) {
                console.warn('Catalog pair suggest query failed:', err.message);
            }
        }, 150);
    }

    if (!banner) return;
    if (editingRuleOriginalSymbol) {
        banner.classList.add('hidden');
        banner.innerHTML = '';
        return;
    }
    const dup = sym && (latestState?.rules || []).some(r => String(r.symbol).toUpperCase() === sym);
    if (!dup) {
        banner.classList.add('hidden');
        banner.innerHTML = '';
        return;
    }
    banner.classList.remove('hidden');
    const symbol = escapeHtml(sym);
    const rules = getMenuPage('adm-rules').title;
    const strategies = getMenuPage('adm-instances').title;
    banner.innerHTML = `
        <strong>${t(`${symbol} 已在「${rules}」中。`, `${symbol} already appears in ${rules}.`)}</strong>
        <p>${t(`每个币对共用一条规则。要使用不同参数，可在「${strategies}」中新增策略。`,
            `Each pair has one rule. Add a strategy with different settings in ${strategies}.`)}</p>
        <div class="topbar-controls">
            <button type="button" class="btn btn-xs btn-primary" data-symbol="${symbol}" onclick="jumpToCreateStrategyForSymbol(this.dataset.symbol)">
                ${t('新建策略', 'New strategy')}
            </button>
            <button type="button" class="btn btn-xs" data-symbol="${symbol}" onclick="openRuleModal(this.dataset.symbol)">
                ${t('编辑已有规则', 'Edit existing rule')}
            </button>
        </div>`;
}

function jumpToCreateStrategyForSymbol(symbol) {
    closeModal('modal-rule');
    switchView('adm-instances');
    openInstanceModal(null, symbol);
}

function openRuleModal(symbolOrNull) {
    const accounts = latestState?.accounts || [];
    const existing = symbolOrNull ? (latestState?.rules || []).find(r => r.symbol === symbolOrNull) : null;
    editingRuleOriginalSymbol = existing ? existing.symbol : null;

    document.getElementById('modal-rule-title').textContent = existing
        ? t(`编辑套利币对：${existing.symbol}`, `Edit Pair Rule: ${existing.symbol}`)
        : t('新增套利币对规则（每币对唯一 1 条全局规则）', 'Add New Trading Pair Rule (1 Global Rule per Pair)');
    const symInput = document.getElementById('rule-sym');
    symInput.value = existing ? existing.symbol : pickNextUnconfiguredPair();
    symInput.readOnly = Boolean(existing);
    symInput.style.opacity = existing ? '0.72' : '1';
    document.getElementById('rule-cat').value = existing ? existing.category_tag : 'ALTCOIN';
    document.getElementById('rule-depth').value = existing?.depth_tier_override || 'l2_top5';
    document.getElementById('rule-enabled').value = existing ? String(existing.enabled) : 'true';
    document.getElementById('rule-spread').value = existing?.min_net_spread_bps_override ?? '5.0';
    document.getElementById('rule-maxusd').value = existing?.max_order_usd_override ?? '1500';
    updateSpreadHelper();
    onRuleSymbolInput();

    const selSpot = new Set(existing ? existing.spot_account_ids : accounts.map(a => a.account_id));
    const selPerp = new Set(existing ? existing.perp_account_ids : []);

    document.getElementById('rule-spot-checkboxes').innerHTML = accounts.map(a => `
        <label class="check-pill">
            <input type="checkbox" name="rule-spot-acc" value="${a.account_id}" ${selSpot.has(a.account_id) ? 'checked' : ''} />
            <span>${localizeName(a.label)} (${a.exchange.toUpperCase()})</span>
        </label>
    `).join('');

    document.getElementById('rule-perp-checkboxes').innerHTML = accounts.map(a => `
        <label class="check-pill">
            <input type="checkbox" name="rule-perp-acc" value="${a.account_id}" ${selPerp.has(a.account_id) ? 'checked' : ''} />
        <span>${localizeName(a.label)} (${a.exchange.toUpperCase()})</span>
        </label>
    `).join('');

    const suggestStrip = document.getElementById('rule-catalog-suggestions');
    if (suggestStrip) suggestStrip.innerHTML = '';
    applyRuleListingMatrixToForm(symInput.value, !existing);

    const blockedSet = new Set(existing?.blocked_directions || []);
    document.querySelectorAll('#rule-blocked-checkboxes input[type="checkbox"]').forEach(cb => {
        cb.checked = blockedSet.has(cb.value);
    });

    // 已配置的禁止路径直接展开，便于核对保存前的交易限制。
    document.getElementById('rule-directions').open = blockedSet.size > 0;
    openModal('modal-rule');
}

async function saveRoutingRule() {
    try {
        const sym = document.getElementById('rule-sym').value.trim().toUpperCase();
        if (!sym || !sym.includes('/')) {
            throw new Error(t('请输入标准交易币对格式，例如 BNB/USDT 或 ETH/BTC', 'Enter a valid pair format such as BNB/USDT or ETH/BTC'));
        }
        if (!editingRuleOriginalSymbol && (latestState?.rules || []).some(r => String(r.symbol).toUpperCase() === sym)) {
            onRuleSymbolInput();
            throw new Error(t(
                `${sym} 已在币对白名单中。可编辑已有规则，或进入策略列表新增策略。`,
                `${sym} already has a rule. Edit it or add a strategy in Strategy list.`
            ));
        }
        const spotAccs = Array.from(document.querySelectorAll('input[name="rule-spot-acc"]:checked')).map(el => el.value);
        const perpAccs = Array.from(document.querySelectorAll('input[name="rule-perp-acc"]:checked')).map(el => el.value);
        const blocked = Array.from(document.querySelectorAll('#rule-blocked-checkboxes input[type="checkbox"]:checked')).map(el => el.value);

        const payload = {
            symbol: sym,
            enabled: document.getElementById('rule-enabled').value === 'true',
            category_tag: document.getElementById('rule-cat').value,
            spot_account_ids: spotAccs,
            perp_account_ids: perpAccs,
            blocked_directions: blocked,
            depth_tier_override: document.getElementById('rule-depth').value,
            min_net_spread_bps_override: document.getElementById('rule-spread').value,
            max_order_usd_override: document.getElementById('rule-maxusd').value,
            slippage_bps_override: "1.5"
        };
        const endpoint = editingRuleOriginalSymbol ? '/api/admin/rules' : '/api/admin/rules?mode=create';
        const r = await apiFetch(endpoint, { method: 'PUT', body: JSON.stringify(payload) });
        closeModal('modal-rule');
        showToast(t(
            `币对规则已保存！行情订阅自动更新：新增 ${r.topics_added} 个 / 退订 ${r.topics_removed} 个`,
            `Pair rule saved! Subscriptions updated: +${r.topics_added} added / -${r.topics_removed} pruned`
        ));
    } catch (e) { showToast(e.message, true); }
}

async function deleteRule(symbol) {
    try {
        await apiFetch(`/api/admin/rules?symbol=${encodeURIComponent(symbol)}`, { method: 'DELETE' });
        showToast(t(`已删除 ${symbol} 规则并自动退订其行情`, `Deleted ${symbol} rule and unsubscribed idle topics`));
    } catch (e) { showToast(e.message, true); }
}

/**
 * 切换当前编辑账户的「清空已保存密钥」标记；标记清空时若原环境为实盘/测试网则自动切回本地模拟盘，支持一键撤销。
 */
function toggleClearAccountCredentials() {
    pendingClearAccountCredentials = !pendingClearAccountCredentials;
    const envSelect = document.getElementById('acc-env');
    if (pendingClearAccountCredentials) {
        document.getElementById('acc-key').value = '';
        document.getElementById('acc-sec').value = '';
        document.getElementById('acc-pass').value = '';
        if (envSelect && envSelect.value !== 'local_paper') {
            envSelect.value = 'local_paper';
            autoDowngradedEnvForClear = true;
        }
    } else if (autoDowngradedEnvForClear && envSelect && editingAccountSnapshot) {
        envSelect.value = editingAccountSnapshot.environment || 'local_paper';
        autoDowngradedEnvForClear = false;
    }
    syncAccountCredentialFormUi();
}

/**
 * 监听密钥输入框变更：一旦用户输入了新密钥，若此前点过清空则自动转为「用新密钥覆盖」并刷新提示面板。
 */
function onAccountCredentialInput() {
    const hasTyped = Boolean(
        document.getElementById('acc-key')?.value.trim()
        || document.getElementById('acc-sec')?.value.trim()
        || document.getElementById('acc-pass')?.value.trim()
    );
    if (hasTyped && pendingClearAccountCredentials) {
        pendingClearAccountCredentials = false;
        autoDowngradedEnvForClear = false;
    }
    syncAccountCredentialFormUi();
}

/**
 * 计算 API Key 输入框在当前状态下的动态占位提示文案。
 * @param {object} ctx 字段状态上下文
 * @returns {string}
 */
function resolveApiKeyPlaceholder(ctx) {
    if (pendingClearAccountCredentials) {
        return t('已标记待清空 — 直接输入新值可改为替换密钥', 'Marked for removal — type new key to replace');
    }
    if (ctx.hasKey) {
        return t(`已保存 (${ctx.masked}) — 留空保持不变，输入新值则替换`, `Saved (${ctx.masked}) — leave blank to keep, type to replace`);
    }
    if (ctx.exchange === 'astralx') {
        return t('粘贴 AstralX 后台生成的单串 API key', 'Paste AstralX single API key');
    }
    if (ctx.exchange === 'hyperliquid') {
        return t('粘贴 0x 开头的 42 位以太坊主钱包地址', 'Paste 0x 42-char Master Wallet Address');
    }
    if (ctx.env !== 'local_paper') {
        return t('必填：粘贴交易所 API Key', 'Required: Exchange API Key');
    }
    return t('本地模拟盘可留空，也可预存密钥', 'Optional for Local Paper');
}

/**
 * 计算 API Secret 输入框在当前状态下的动态占位提示文案。
 * @param {object} ctx 字段状态上下文
 * @returns {string}
 */
function resolveApiSecretPlaceholder(ctx) {
    if (ctx.exchange === 'astralx') {
        return t('AstralX 仅单串 API Key，此处无需填写', 'Not used by AstralX');
    }
    if (pendingClearAccountCredentials) {
        return t('已标记待清空', 'Marked for removal');
    }
    if (ctx.hasSec) {
        return t('已加密保存 — 留空保持不变，输入新值则替换', 'Saved — leave blank to keep, type to replace');
    }
    if (ctx.exchange === 'hyperliquid') {
        return t('粘贴 0x 开头的 64 位十六进制 API Agent 子私钥（HLP 金库划转需主钥）', 'Paste 0x 64-hex EIP-712 Agent Private Key');
    }
    if (ctx.env !== 'local_paper') {
        return t('必填：粘贴交易所 API Secret', 'Required: Exchange API Secret');
    }
    return t('本地模拟盘无需填写', 'Not required for Local Paper');
}

/**
 * 计算 API Passphrase 口令输入框在当前状态下的动态占位提示文案。
 * @param {object} ctx 字段状态上下文
 * @returns {string}
 */
function resolveApiPassphrasePlaceholder(ctx) {
    if (ctx.exchange !== 'okx') {
        return t('仅欧易 OKX 需填写', 'OKX only');
    }
    if (pendingClearAccountCredentials) {
        return t('已标记待清空', 'Marked for removal');
    }
    if (ctx.hasPass) {
        return t('已加密保存 — 留空保持不变，输入新值则替换', 'Saved — leave blank to keep, type to replace');
    }
    if (ctx.env !== 'local_paper') {
        return t('必填：输入创建 OKX API 时设置的口令', 'Required: OKX API Passphrase');
    }
    return t('本地模拟盘可留空', 'Optional for Local Paper');
}

/**
 * 返回未配置密钥时针对不同交易所的填写指引说明。
 * @param {string} exchange 交易所标识
 * @returns {string}
 */
function resolveVenueEmptyCredentialTip(exchange) {
    if (exchange === 'astralx') {
        return t(
            'AstralX 后台仅提供单串 API key（无 Secret / 口令）：请直接填入下方第一个【API Key】输入框，其余两项无需填写。',
            'AstralX issues only one API key string: paste it into the first API Key box and leave the rest blank.'
        );
    }
    if (exchange === 'okx') {
        return t(
            '欧易 OKX 实盘/测试网需填写 API Key、API Secret 与 Passphrase 口令三项；本地模拟盘可留空。',
            'OKX Live/Testnet requires API Key, Secret, and Passphrase; Local Paper can stay blank.'
        );
    }
    if (exchange === 'hyperliquid') {
        return t(
            'Hyperliquid 采用链上 EIP-712 离线签名：第一个框填 0x 主钱包地址（查询余额与 HLP 金库份额），第二个框填 Hyperliquid 网页端授权生成的 0x API Agent 交易子私钥（无提币权限，安全隔离）。',
            'Hyperliquid uses EIP-712 signing: enter your 0x Master Wallet Address in Box 1 and your 0x API Agent Private Key in Box 2.'
        );
    }
    return t(
        '实盘/测试网需填写 API Key 与 API Secret 两项；本地模拟盘可全部留空。',
        'Live/Testnet requires API Key and Secret; Local Paper can stay blank.'
    );
}

/**
 * 按当前所选交易所与已保存凭证状态更新三个密钥输入框的标签、禁用态、占位提示与辅助文案。
 * @param {object} ctx 字段渲染上下文
 */
function applyAccountCredentialFieldRules(ctx) {
    const isAstralx = ctx.exchange === 'astralx';
    const isHyperliquid = ctx.exchange === 'hyperliquid';
    const isOkx = ctx.exchange === 'okx';
    const keyInput = document.getElementById('acc-key');
    const secInput = document.getElementById('acc-sec');
    const passInput = document.getElementById('acc-pass');
    if (!keyInput || !secInput || !passInput) return;

    if (isAstralx) {
        document.getElementById('lbl-acc-key').textContent = t('API Key (AstralX 唯一必填密钥，AES-256 加密存储)', 'API Key (AstralX Single Required Key, Encrypted)');
        document.getElementById('hint-acc-key').textContent = t('AstralX 仅提供一个 API key（无 Secret），直接填在此框即可。', 'AstralX issues a single API key (no Secret); paste it here.');
    } else if (isHyperliquid) {
        document.getElementById('lbl-acc-key').textContent = t('主钱包地址 0x... (用于查询余额、金库份额与订单状态)', 'Master Wallet Address 0x... (42-char EVM Address)');
        document.getElementById('hint-acc-key').textContent = t('粘贴 0x 开头的 42 位主钱包公开地址，用于同步 USDC 保证金与 HLP 金库权益。', '42-character 0x master wallet address for balance & HLP equity sync.');
    } else {
        document.getElementById('lbl-acc-key').textContent = t('API Key (AES-256 加密存储)', 'API Key (AES-256 Encrypted)');
        document.getElementById('hint-acc-key').textContent = '';
    }
    keyInput.placeholder = resolveApiKeyPlaceholder(ctx);

    secInput.disabled = isAstralx;
    if (isAstralx) {
        secInput.value = '';
    }
    if (isAstralx) {
        document.getElementById('lbl-acc-sec').textContent = t('API Secret 私钥 (AstralX 无需填写)', 'API Secret (Not used by AstralX)');
    } else if (isHyperliquid) {
        document.getElementById('lbl-acc-sec').textContent = t('API Agent 交易子私钥 0x... (EIP-712 离线签名，绝不回传)', 'API Agent Private Key 0x... (EIP-712 Offline Signing)');
    } else {
        document.getElementById('lbl-acc-sec').textContent = t('API Secret 私钥 (加密存储，绝不回传)', 'API Secret (Encrypted, never echoed)');
    }
    secInput.placeholder = resolveApiSecretPlaceholder(ctx);

    passInput.disabled = !isOkx;
    if (!isOkx) {
        passInput.value = '';
    }
    passInput.placeholder = resolveApiPassphrasePlaceholder(ctx);
}

/**
 * 组装编辑账户弹窗内的密钥状态回显与操作说明卡片 HTML。
 * @param {object} ctx 状态面板上下文
 * @returns {string}
 */
function buildCredentialStatusBannerHtml(ctx) {
    const { exchange, hasSavedAny, hasKey, hasSec, hasPass, masked, hasTypedNew } = ctx;
    const safeMask = escapeAccountText(masked || '******');
    if (pendingClearAccountCredentials) {
        const downgradeNote = autoDowngradedEnvForClear
            ? t('（已自动将运行环境切回「本地模拟盘」，防止实盘空密钥报错）', ' (Auto-switched environment to Local Paper)')
            : '';
        return `<div class="cred-status-head">
            <div class="cred-status-badges"><span class="tag tag-negative">${t('待清空已保存密钥', 'Pending Key Wipe')}</span></div>
            <button type="button" class="btn btn-xs" onclick="toggleClearAccountCredentials()">${t('撤销清空（保留原密钥）', 'Undo Clear (Keep Keys)')}</button>
        </div>
        <div class="cred-status-rules">${t(`点击底部「保存账户设置」后，将彻底清除该账户已加密存储的密钥${downgradeNote}。`, `Clicking "Save Account" will permanently erase stored credentials${downgradeNote}.`)}</div>`;
    }
    if (hasSavedAny) {
        const secStatusTxt = hasSec ? t('已保存', 'Saved') : t('未保存', 'Missing');
        const secPill = exchange === 'astralx'
            ? `<span class="tag">${t('单 Key 模式（无需 Secret）', 'Single-Key Venue')}</span>`
            : `<span class="tag ${hasSec ? 'tag-positive' : 'tag-warning'}">Secret: ${secStatusTxt}</span>`;
        const passStatusTxt = hasPass ? t('已保存', 'Saved') : t('未保存', 'Missing');
        const passPill = exchange === 'okx'
            ? `<span class="tag ${hasPass ? 'tag-positive' : 'tag-warning'}">${t('口令', 'Passphrase')}: ${passStatusTxt}</span>`
            : '';
        const keyStatusTxt = hasKey ? t('已保存', 'Saved') : t('未保存', 'Missing');
        const liveTypingLine = hasTypedNew
            ? `<div class="pos"><strong>${t('已检测到新密钥输入：', 'New input detected: ')}</strong>${t('点击保存后将用您刚输入的新值加密替换对应字段。', 'Saving will encrypt and replace the fields you typed.')}</div>`
            : `<div><strong>${t('不改密钥：', 'Keep existing keys: ')}</strong>${t('下方密钥框保持留空直接点保存，原密钥 100% 保留、绝不会被清空或覆盖。', 'Leave boxes blank and click Save; existing keys stay intact.')}</div>
               <div class="cred-status-sub"><strong>${t('更换或清空：', 'Replace or clear: ')}</strong>${t('直接粘贴新值并保存即可替换；若需彻底移除密钥，请点右上角「清空已保存密钥」后保存。', 'Paste new values to overwrite, or click "Clear Saved Keys" above then Save.')}</div>`;
        return `<div class="cred-status-head">
            <div class="cred-status-badges">
                <span class="tag tag-positive mono">${t('已加密保存', 'Encrypted')} · ${safeMask}</span>
                <span class="tag ${hasKey ? 'tag-positive' : 'tag-warning'}">API Key: ${keyStatusTxt}</span>
                ${secPill}${passPill}
            </div>
            <button type="button" class="btn btn-xs btn-danger" onclick="toggleClearAccountCredentials()">${t('清空已保存密钥', 'Clear Saved Keys')}</button>
        </div>
        <div class="cred-status-rules">${liveTypingLine}</div>`;
    }
    const newBadge = hasTypedNew
        ? `<span class="tag tag-cyan">${t('已填写新密钥（保存后加密生效）', 'New key entered (Save to encrypt)')}</span>`
        : '';
    return `<div class="cred-status-head">
        <div class="cred-status-badges"><span class="tag muted">${t('当前未保存任何 API 密钥', 'No Saved API Credentials')}</span>${newBadge}</div>
    </div>
    <div class="cred-status-rules cred-status-sub">${resolveVenueEmptyCredentialTip(exchange)}</div>`;
}

/**
 * 同步编辑账户弹窗的密钥状态提示卡片、字段禁用态与动态占位符。
 */
function syncAccountCredentialFormUi() {
    const box = document.getElementById('acc-cred-status-box');
    const exchange = document.getElementById('acc-ex')?.value || 'binance';
    const env = document.getElementById('acc-env')?.value || 'local_paper';
    const snap = editingAccountSnapshot;
    const masked = String(snap?.api_key_masked || '').trim();
    const hasKey = Boolean(snap && (snap.has_api_key || masked));
    const hasSec = Boolean(snap && (snap.has_api_secret ?? (snap.exchange !== 'astralx' && Boolean(masked))));
    const hasPass = Boolean(snap && (snap.has_passphrase ?? (snap.exchange === 'okx' && Boolean(masked))));
    const hasSavedAny = hasKey || hasSec || hasPass;
    const hasTypedNew = Boolean(
        document.getElementById('acc-key')?.value.trim()
        || document.getElementById('acc-sec')?.value.trim()
        || document.getElementById('acc-pass')?.value.trim()
    );
    const ctx = { exchange, env, hasSavedAny, hasKey, hasSec, hasPass, masked: masked || '******', hasTypedNew };
    applyAccountCredentialFieldRules(ctx);
    if (box) {
        box.classList.toggle('is-saved', hasSavedAny && !pendingClearAccountCredentials);
        box.classList.toggle('is-clearing', pendingClearAccountCredentials);
        box.innerHTML = buildCredentialStatusBannerHtml(ctx);
    }
    resetModalCredentialTestResult();
    const testBtn = document.getElementById('btn-test-acc-creds');
    if (testBtn) {
        testBtn.textContent = t('测试密钥连通性', 'Test API Keys');
    }
}

/**
 * 清空并隐藏账户编辑弹窗内的上次密钥连通性测试结果卡片。
 */
function resetModalCredentialTestResult() {
    const resBox = document.getElementById('acc-test-result-box');
    if (!resBox) return;
    resBox.hidden = true;
    resBox.className = 'cred-test-result-card';
    resBox.innerHTML = '';
}

/**
 * 在账户编辑弹窗内渲染 API 密钥签名校验、现货/永续权限与实时余额的检测结果卡片。
 * @param {object|null} report 后端返回的 `CredentialVerifyReport`
 * @param {boolean} [isLoading=false] 是否处于请求加载态
 */
function renderModalCredentialTestResult(report, isLoading = false) {
    const resBox = document.getElementById('acc-test-result-box');
    if (!resBox) return;
    resBox.hidden = false;
    if (isLoading) {
        resBox.className = 'cred-test-result-card';
        resBox.innerHTML = `<div class="cred-test-title">${t('正在向交易所发起只读签名鉴权与权限检测...', 'Verifying API signature, permissions, and live balance...')}</div>`;
        return;
    }
    if (!report) return;
    const isPartialWarn = report.authenticated && (!report.perp_ready || report.withdraw_enabled_warning);
    const toneClass = !report.authenticated ? 'is-fail' : (isPartialWarn ? 'is-warn' : 'is-ok');
    const icon = !report.authenticated ? '✕' : (isPartialWarn ? '⚠' : '✓');
    const spotPill = `<span class="tag ${report.spot_ready ? 'tag-positive' : ''}">${t('现货', 'Spot')}: ${report.spot_ready ? t('已就绪', 'Ready') : t('未开启', 'Off')}</span>`;
    const perpPill = `<span class="tag ${report.perp_ready ? 'tag-positive' : 'tag-warning'}">${t('永续合约', 'Perp')}: ${report.perp_ready ? t('已就绪', 'Ready') : t('未开启', 'Off')}</span>`;
    const latPill = report.latency_ms > 0 ? `<span class="tag mono">${Number(report.latency_ms)} ms</span>` : '';
    const wdPill = report.withdraw_enabled_warning
        ? `<span class="tag tag-warning">${t('⚠ 检测到已开启提币权限，建议关闭', '⚠ Withdrawal enabled — disable recommended')}</span>`
        : '';
    resBox.className = `cred-test-result-card ${toneClass}`;
    resBox.innerHTML = `
        <div class="cred-status-head">
            <span class="cred-test-title">${icon} ${escapeHtml(report.summary || '')}</span>
            <div class="cred-status-badges">${spotPill}${perpPill}${latPill}${wdPill}</div>
        </div>
        <div class="cred-test-detail">${escapeHtml(report.detail || '')}</div>`;
}

function openAccountModal(accountIdOrNull) {
    const existing = accountIdOrNull ? (latestState?.accounts || []).find(a => a.account_id === accountIdOrNull) : null;
    editingAccountOriginalId = existing ? existing.account_id : null;
    editingAccountSnapshot = existing || null;
    pendingClearAccountCredentials = false;
    autoDowngradedEnvForClear = false;
    const nextAcc = pickNextUnusedAccountId();
    document.getElementById('modal-acc-title').textContent = existing ? `编辑账户：${localizeName(existing.label)}` : '新增交易所账户';
    const idInput = document.getElementById('acc-id');
    idInput.value = existing ? existing.account_id : nextAcc.id;
    idInput.readOnly = Boolean(existing);
    idInput.style.opacity = existing ? '0.72' : '1';
    document.getElementById('acc-label').value = existing ? localizeName(existing.label) : nextAcc.label;
    document.getElementById('acc-ex').value = existing ? existing.exchange : 'binance';
    document.getElementById('acc-env').value = existing ? existing.environment : 'local_paper';
    document.getElementById('acc-margin').value = existing ? existing.margin_mode : 'unified_trading_account';
    document.getElementById('acc-vip').value = existing ? existing.vip_tier : 'VIP1';
    document.getElementById('acc-sm').value = existing ? existing.spot_maker_bps : '6.00';
    document.getElementById('acc-st').value = existing ? existing.spot_taker_bps : '7.50';
    document.getElementById('acc-pt').value = existing ? existing.perp_taker_bps : '4.00';
    document.getElementById('acc-bnb').checked = existing ? existing.platform_token_fee_discount : true;
    document.getElementById('acc-enabled').checked = existing ? existing.enabled : true;
    document.getElementById('acc-key').value = '';
    document.getElementById('acc-sec').value = '';
    document.getElementById('acc-pass').value = '';
    syncAccountCredentialFormUi();
    openModal('modal-account');
}

async function saveAccount() {
    try {
        const accId = document.getElementById('acc-id').value.trim();
        if (!accId) {
            throw new Error(t('请填写账户唯一英文标识 ID', 'Account ID is required'));
        }
        if (!editingAccountOriginalId && (latestState?.accounts || []).some(a => a.account_id === accId)) {
            throw new Error(t(`账户标识 '${accId}' 已存在，请更换新的账户 ID 或直接编辑现有账户`, `Account ID '${accId}' already exists`));
        }
        const payload = {
            account_id: accId,
            label: document.getElementById('acc-label').value.trim(),
            exchange: document.getElementById('acc-ex').value,
            enabled: document.getElementById('acc-enabled').checked,
            environment: document.getElementById('acc-env').value,
            margin_mode: document.getElementById('acc-margin').value,
            vip_tier: document.getElementById('acc-vip').value.trim(),
            spot_maker_bps: document.getElementById('acc-sm').value,
            spot_taker_bps: document.getElementById('acc-st').value,
            perp_maker_bps: "1.50",
            perp_taker_bps: document.getElementById('acc-pt').value,
            platform_token_fee_discount: document.getElementById('acc-bnb').checked,
            max_orders_per_sec: 20,
            rest_weight_per_min: 1200,
            raw_api_key: document.getElementById('acc-key').value.trim() || null,
            raw_api_secret: document.getElementById('acc-sec').value.trim() || null,
            raw_passphrase: document.getElementById('acc-pass').value.trim() || null,
            clear_credentials: Boolean(pendingClearAccountCredentials)
        };
        const endpoint = editingAccountOriginalId ? '/api/admin/accounts' : '/api/admin/accounts?mode=create';
        const r = await apiFetch(endpoint, { method: 'PUT', body: JSON.stringify(payload) });
        _autoProbedAccountIds.delete(accId.toLowerCase());
        if (Array.isArray(r?.accounts) && latestState) {
            latestState.accounts = r.accounts;
            renderAccountsTable(latestState.accounts);
            applyRbacUiLocks();
        }
        if (payload.raw_api_key) {
            setTimeout(() => refreshAdminExtras('adm-catalog'), 2600);
        }
        closeModal('modal-account');
        showToast(r.message);
    } catch (e) { showToast(e.message, true); }
}

function updateInstSpreadHint() {
    const bps = Number(document.getElementById('inst-spread')?.value || 0);
    const usd = Number(document.getElementById('inst-notional')?.value || 1000);
    const pct = (bps / 100).toFixed(3);
    const minProfit = ((usd * bps) / 10000).toFixed(2);
    const el = document.getElementById('inst-spread-hint');
    if (el) {
        el.textContent = `约合 ${pct}% 净利门槛（扣除全部手续费后，按当前单笔 $${usd} 计算，至少净赚 +$${minProfit} 才会发单）`;
    }
}

/**
 * 动态更新策略配置弹窗内的单策略独立亏损保护语义说明。
 */
function updateInstLossHint() {
    const el = document.getElementById('inst-loss-hint');
    if (!el) return;
    const maxLoss = Number(document.getElementById('inst-max-loss')?.value || 0);
    const action = document.getElementById('inst-loss-action')?.value || 'stop_and_unwind';
    if (maxLoss <= 0) {
        el.className = 'field-hint';
        el.textContent = t(
            '当前为 0（不启用单策略亏损上限，仅受全局风控保护）；建议实盘策略设置如 10 ~ 50 USD',
            '0 = per-strategy loss limit disabled (only global circuit breaker applies)'
        );
        return;
    }
    el.className = 'field-hint pos';
    const actDesc = action === 'stop_only'
        ? t('自动停止本策略不再开新单（保留持仓人工处理）', 'auto-stop new orders and keep open positions')
        : t('自动停止本策略并市价平掉在途仓位/卖出现货止损', 'auto-stop and market-close open positions / spot');
    el.textContent = t(
        `当本策略「周期净已实现亏损 + 持仓浮亏」达到 $${maxLoss.toFixed(2)} 时，${actDesc}，不影响其他运行中策略`,
        `When realized + floating loss reaches $${maxLoss.toFixed(2)}, ${actDesc} without affecting other strategies`
    );
}

/**
 * 根据策略模型动态切换「跨所主从账户选择」与「单所闭环账户选择」面板，并更新各角色量化职责文案。
 */
function onInstArchetypeChange() {
    const arch = document.getElementById('inst-archetype')?.value || 'spatial_taker_taker';
    const hintEl = document.getElementById('inst-acc-hint');
    const tipBtn = document.getElementById('btn-inst-modal-tip');
    if (tipBtn) {
        tipBtn.onclick = () => openStrategyGuideModal(arch, document.getElementById('inst-name')?.value || null);
    }

    const isCross = isCrossExchangeArchetype(arch);
    const crossGroup = document.getElementById('inst-cross-acc-group');
    const singleGroup = document.getElementById('inst-single-acc-group');
    if (crossGroup) crossGroup.classList.toggle('hidden', !isCross);
    if (singleGroup) singleGroup.classList.toggle('hidden', isCross);

    const pLbl = document.getElementById('inst-primary-acc-label');
    const tLbl = document.getElementById('inst-target-acc-label');
    if (arch === 'dislocation_wick_sniper') {
        if (pLbl) pLbl.textContent = t('主交易所账户（公允价格脱离检测基准 & 瞬间反向对冲盘 — 推荐一线大所）：', 'Primary Anchor Account (Fair-Price Reference & Instant Hedge Venue):');
        if (tLbl) tLbl.textContent = t('套利交易所账户（被监测价格脱离与插针的目标从盘，可多选）：', 'Target Arbitrage Accounts (Monitored for Wicks & Dislocations):');
        if (hintEl) hintEl.textContent = t('以【主交易所】盘口作为公允价格基准检测【套利交易所】的价格脱离与插针，命中瞬间在套利所吃单并在主交易所反向对冲（1 主 1 从即可运行，绝不反向误打主盘）。', 'Uses Primary Exchange as fair-value anchor to detect dislocations on Target Exchanges and hedges immediately on Primary Exchange.');
    } else if (arch === 'spatial_maker_taker') {
        if (pLbl) pLbl.textContent = t('主交易所账户（高深度流动性兜底 Taker 吃单对冲盘 — 推荐一线大所）：', 'Primary Hedge Account (Deep-Liquidity Taker Hedge Venue):');
        if (tLbl) tLbl.textContent = t('套利交易所账户（挂被动 Maker 限价单吃宽点差/返佣的目标盘，可多选）：', 'Target Maker Accounts (Passive Quoting Venues):');
        if (hintEl) hintEl.textContent = t('在二线/宽点差【套利交易所】挂被动限价单（Maker），一旦成交毫秒级前往深度充足的【主交易所】发 IOC 吃单对冲（Taker），防止在薄盘口追单打穿滑点。', 'Quotes passive Maker orders on Target Exchanges and fires instant Taker hedges into deep Primary Exchange liquidity upon fill.');
    } else if (isCross) {
        if (pLbl) pLbl.textContent = t('主交易所账户（一线定价核心 & 星型路由对冲中心盘）：', 'Primary Hub Account (Tier-1 Pricing & Hedge Hub):');
        if (tLbl) tLbl.textContent = t('套利交易所账户（捕捉滞后价差/调仓配对的目标从盘，可多选）：', 'Target Arbitrage Accounts (Paired strictly with Primary Hub):');
        if (hintEl) hintEl.textContent = t('所有跨所双腿交易严格锁定在【主交易所 ↔ 套利交易所】之间星型配对执行，确保每笔交易都有主流大所深度兜底，杜绝多个二线小所之间盲目互打。', 'Every cross-exchange trade pairs Primary Hub <-> Target Venue, preventing risky thin-vs-thin execution between secondary venues.');
    } else if (isMultiVenueMeshArchetype(arch)) {
        const sLbl = document.getElementById('inst-single-acc-label');
        if (sLbl) sLbl.textContent = t('参与跨所对冲网格的交易所账户（请勾选 ≥ 2 家不同交易所账户，系统自动两两组合扫描全网永续价差与资金费率差）：', 'Mesh Execution Accounts (Select >= 2 distinct exchange accounts for all-pairs cross-Perp scanning):');
        if (hintEl) hintEl.textContent = t('当前为【跨所双永续多所网格策略】：勾选 2~5 家交易所账户后，系统自动对任意两家交易所两两配对扫描永续价差、基差 Z-Score 回归或双向资金费率差，无需预先购买任何山寨币现货。', 'Multi-venue Perp mesh strategy: evaluates all N*(N-1) exchange pairs across your selected accounts using pure USDT margin.');
    } else {
        const sLbl = document.getElementById('inst-single-acc-label');
        if (sLbl) sLbl.textContent = t('运行交易所账户（单所内闭环完成全部买卖腿，不涉及跨所对手盘，可勾选 1 个或多个账户独立运行）：', 'Execution Accounts (All legs close inside the same exchange; select 1 or more accounts):');
        if (hintEl) hintEl.textContent = t('当前为【单交易所内闭环策略】（同所现货+永续吃资金费率、同所三币种循环或稳定币桥梁换币）：每笔交易均在同一交易所内部完成，无跨所主从对手盘。', 'Intra-exchange closed-loop strategy (same-venue Spot+Perp Funding Carry, Triangular, or Stablecoin Bridge FX): all legs execute within a single exchange.');
    }
    onPrimaryAccountChange();
}

/**
 * 当切换主交易所下拉框时，自动禁用与主交易所同属一家交易所的目标勾选框，防止主从选为同一交易所。
 */
function onPrimaryAccountChange() {
    const accounts = latestState?.accounts || [];
    const accMap = new Map(accounts.map(a => [a.account_id, a]));
    const primaryId = document.getElementById('inst-primary-acc')?.value || '';
    const primaryEx = accMap.get(primaryId)?.exchange;

    document.querySelectorAll('input[name="inst-target-cb"]').forEach(cb => {
        const cbEx = accMap.get(cb.value)?.exchange;
        const sameVenue = Boolean(primaryEx && cbEx && cbEx === primaryEx);
        cb.disabled = sameVenue;
        if (sameVenue) {
            cb.checked = false;
        }
        const pill = cb.closest('.check-pill');
        if (pill) {
            pill.style.opacity = sameVenue ? '0.45' : '1';
        }
    });
}

/**
 * 在策略编辑弹窗内渲染主交易所下拉框、套利从盘勾选组与单所账户勾选组。
 * @param {object|null} existing 既有策略实例
 * @param {Array<object>} accounts 排序后的账户列表
 * @param {Map<string, object>} accMap 账户映射表
 */
function populateInstanceAccountControls(existing, accounts, accMap) {
    const roles = existing
        ? resolveInstanceAccountRoles(existing, accMap)
        : {
            isCross: true,
            primaryId: accounts[0]?.account_id || '',
            targetIds: accounts.filter(a => a.exchange !== accounts[0]?.exchange).slice(0, 1).map(a => a.account_id),
            allIds: accounts.length ? [accounts[0].account_id] : []
        };
    const primarySel = document.getElementById('inst-primary-acc');
    if (primarySel) {
        const defaultPrimary = roles.primaryId || accounts[0]?.account_id || '';
        primarySel.innerHTML = accounts.map(a => `
            <option value="${a.account_id}" ${a.account_id === defaultPrimary ? 'selected' : ''}>
                ${a.exchange.toUpperCase()} · ${localizeName(a.label)} (${a.account_id})
            </option>`).join('');
    }
    const selTargets = new Set(
        roles.targetIds.length
            ? roles.targetIds
            : accounts.filter(a => a.exchange !== accMap.get(primarySel?.value)?.exchange).slice(0, 1).map(a => a.account_id)
    );
    const targetBox = document.getElementById('inst-target-acc-checkboxes');
    if (targetBox) {
        targetBox.innerHTML = accounts.map(a => `
            <label class="check-pill">
                <input type="checkbox" name="inst-target-cb" value="${a.account_id}" ${selTargets.has(a.account_id) ? 'checked' : ''} />
                <span><strong>${a.exchange.toUpperCase()}</strong> · ${localizeName(a.label)} (<span class="mono">${a.account_id}</span>)</span>
            </label>`).join('');
    }
    const selectedAccs = new Set(
        existing?.account_ids?.length ? existing.account_ids : (accounts.length ? [accounts[0].account_id] : [])
    );
    const accBox = document.getElementById('inst-acc-checkboxes');
    if (accBox) {
        accBox.innerHTML = accounts.map(a => `
            <label class="check-pill">
                <input type="checkbox" name="inst-acc-cb" value="${a.account_id}" ${selectedAccs.has(a.account_id) ? 'checked' : ''} />
                <span><strong>${a.exchange.toUpperCase()}</strong> · ${localizeName(a.label)} (<span class="mono">${a.account_id}</span>)</span>
            </label>`).join('');
    }
}

/**
 * 在策略编辑弹窗内渲染监控币对勾选组并清空搜索词与推荐芯片。
 * @param {object|null} existing 既有策略实例
 * @param {string} targetDefaultSym 默认首选币对
 */
function populateInstanceSymbolCheckboxes(existing, targetDefaultSym) {
    const ruleSyms = (latestState?.rules || []).map(r => r.symbol);
    const allSyms = Array.from(new Set([...ruleSyms, ...(existing ? existing.symbols : [targetDefaultSym])]));
    const selSyms = new Set(existing ? existing.symbols : [targetDefaultSym]);
    const searchEl = document.getElementById('inst-sym-search');
    if (searchEl) searchEl.value = '';
    const extraEl = document.getElementById('inst-sym-catalog-extra');
    if (extraEl) extraEl.innerHTML = '';
    document.getElementById('inst-sym-checkboxes').innerHTML = allSyms.map(sym => {
        const info = lookupSyncedPairVenues(sym);
        const subBadge = info.found
            ? ` <span class="muted" style="font-size:0.72rem;">(${info.spotSet.size}${t('现', 'S')}/${info.perpSet.size}${t('合', 'P')})</span>`
            : '';
        return `<label class="check-pill" data-inst-sym="${sym}">
            <input type="checkbox" name="inst-sym-cb" value="${sym}" ${selSyms.has(sym) ? 'checked' : ''} />
            <span class="mono">${sym}</span>${subBadge}
        </label>`;
    }).join('');
}

/**
 * 打开新建或编辑套利策略参数弹窗，回填策略核心参数与单策略独立亏损保护设置。
 * @param {string} [instanceId] 既有策略实例 ID（新建传空）
 * @param {string} [prefillSymbol] 预填币对
 */
function openInstanceModal(instanceId, prefillSymbol) {
    const existing = instanceId ? (latestState?.instances || []).find(i => i.instance_id === instanceId) : null;
    const accounts = [...(latestState?.accounts || [])].sort((a, b) => {
        const rA = EXCHANGE_ANCHOR_TIER_RANK[String(a.exchange || '').toLowerCase()] ?? 99;
        const rB = EXCHANGE_ANCHOR_TIER_RANK[String(b.exchange || '').toLowerCase()] ?? 99;
        return rA - rB;
    });
    const accMap = new Map(accounts.map(a => [a.account_id, a]));
    const targetDefaultSym = prefillSymbol ? String(prefillSymbol).trim().toUpperCase() : 'BTC/USDT';

    const titleEl = document.getElementById('modal-inst-title');
    if (titleEl) {
        titleEl.textContent = existing
            ? t('编辑套利策略参数', 'Edit Strategy Instance Parameters')
            : t('新建自定义套利策略', 'Create Custom Arbitrage Strategy');
    }

    document.getElementById('inst-id').value = existing ? existing.instance_id : '';
    document.getElementById('inst-name').value = existing
        ? localizeName(existing.name)
        : t(`自定义 ${targetDefaultSym} 套利策略`, `Custom ${targetDefaultSym} Strategy`);
    const archEl = document.getElementById('inst-archetype');
    if (archEl) archEl.value = existing ? existing.archetype : 'spatial_taker_taker';
    document.getElementById('inst-stage').value = existing ? existing.stage : 'shadow_paper';
    document.getElementById('inst-notional').value = existing ? existing.order_notional_usd : '1000';
    document.getElementById('inst-spread').value = existing ? existing.min_net_spread_bps : '4.0';
    document.getElementById('inst-depth').value = existing ? existing.depth_tier : 'l2_top5';
    document.getElementById('inst-enabled').value = existing ? String(existing.enabled) : 'true';
    const capEl = document.getElementById('inst-capital');
    if (capEl) capEl.value = existing ? existing.allocated_capital_usd : '15000';
    const maxLossEl = document.getElementById('inst-max-loss');
    if (maxLossEl) maxLossEl.value = existing ? (existing.max_loss_usd ?? '0') : '15';
    const lossActionEl = document.getElementById('inst-loss-action');
    if (lossActionEl) lossActionEl.value = existing?.loss_protection_action || 'stop_and_unwind';

    populateInstanceAccountControls(existing, accounts, accMap);
    updateInstSpreadHint();
    updateInstLossHint();
    onInstArchetypeChange();
    populateInstanceSymbolCheckboxes(existing, targetDefaultSym);
    openModal('modal-instance');
}

/**
 * 策略弹窗内实时筛选已添加币对，并检索全市场已同步币对支持一键追加进当前策略勾选框。
 */
async function onInstSymbolSearchInput() {
    const kw = (document.getElementById('inst-sym-search')?.value || '').trim().toUpperCase();
    document.querySelectorAll('#inst-sym-checkboxes .check-pill').forEach(pill => {
        const sym = String(pill.getAttribute('data-inst-sym') || '').toUpperCase();
        pill.style.display = (!kw || sym.includes(kw)) ? '' : 'none';
    });
    const extraEl = document.getElementById('inst-sym-catalog-extra');
    if (!extraEl) return;
    if (!kw) {
        extraEl.innerHTML = '';
        return;
    }
    try {
        const res = await apiFetch(`/api/admin/catalog/pairs?q=${encodeURIComponent(kw)}&min_venues=1&limit=6`);
        const existingVals = new Set(Array.from(document.querySelectorAll('input[name="inst-sym-cb"]')).map(el => el.value));
        const candidates = (res.aggregated_pairs || []).filter(it => !existingVals.has(it.symbol));
        extraEl.innerHTML = candidates.map(it => `<button type="button" class="pair-suggest-chip" onclick="appendSyncedSymbolToInstanceModal('${it.symbol}', ${it.spot_exchanges.length}, ${it.perp_exchanges.length})">+ <strong class="mono">${it.symbol}</strong> <span class="muted">(${it.spot_exchanges.length}${t('现', 'S')}/${it.perp_exchanges.length}${t('合', 'P')})</span></button>`).join('');
    } catch (err) {
        console.warn('Instance pair search failed:', err.message);
    }
}

/**
 * 将搜索到的全市场已同步交易对追加到当前策略弹窗的监控币对列表中并自动勾选。
 * @param {string} symbol 标准币对
 * @param {number} spotCnt 现货上架所数
 * @param {number} perpCnt 永续上架所数
 */
function appendSyncedSymbolToInstanceModal(symbol, spotCnt, perpCnt) {
    const box = document.getElementById('inst-sym-checkboxes');
    if (!box) return;
    if (!Array.from(box.querySelectorAll('input[name="inst-sym-cb"]')).some(el => el.value === symbol)) {
        const lbl = document.createElement('label');
        lbl.className = 'check-pill';
        lbl.setAttribute('data-inst-sym', symbol);
        lbl.innerHTML = `<input type="checkbox" name="inst-sym-cb" value="${symbol}" checked /><span class="mono">${symbol}</span> <span class="muted" style="font-size:0.72rem;">(${spotCnt}${t('现', 'S')}/${perpCnt}${t('合', 'P')})</span>`;
        box.appendChild(lbl);
    }
    onInstSymbolSearchInput();
}

/**
 * 校验并提取策略弹窗内绑定的主交易所与套利交易所（或单所闭环账户）集合。
 * @param {boolean} isCross 是否为跨所主从策略
 * @param {Map<string, string>} accMap account_id -> exchange 映射表
 * @returns {{ primaryAccountId: string|null, targetAccountIds: Array<string>, accountIds: Array<string> }}
 */
function collectModalBoundAccounts(isCross, accMap) {
    if (!isCross) {
        const accountIds = Array.from(document.querySelectorAll('input[name="inst-acc-cb"]:checked')).map(el => el.value);
        if (!accountIds.length) {
            throw new Error(t('请至少勾选 1 个运行的交易所账户', 'Select at least 1 bound exchange account'));
        }
        return { primaryAccountId: null, targetAccountIds: [], accountIds };
    }
    const primaryAccountId = (document.getElementById('inst-primary-acc')?.value || '').trim();
    if (!primaryAccountId) {
        throw new Error(t('请选择 1 个主交易所账户（定价基准与对冲盘）', 'Select 1 Primary Exchange account'));
    }
    const primaryEx = accMap.get(primaryAccountId);
    const targetAccountIds = Array.from(document.querySelectorAll('input[name="inst-target-cb"]:checked'))
        .map(el => el.value)
        .filter(id => id && id !== primaryAccountId && accMap.get(id) !== primaryEx);
    if (!targetAccountIds.length) {
        throw new Error(
            t(
                '请至少勾选 1 个与主交易所不同的【套利交易所账户】作为目标从盘',
                'Check at least 1 Target Exchange account on a different exchange than the Primary account'
            )
        );
    }
    return { primaryAccountId, targetAccountIds, accountIds: [primaryAccountId, ...targetAccountIds] };
}

/**
 * 组装策略保存请求载荷（保留历史累计盈亏与信号统计，覆盖更新用户编辑的策略与亏损保护参数）。
 * @param {object|null} existing 既有策略实例
 * @param {object} form 校验通过的表单参数对象
 * @returns {object}
 */
function buildSavedInstancePayload(existing, form) {
    const {
        instanceId, name, archetype, syms, primaryAccountId, targetAccountIds, accountIds, notionalStr, capitalStr
    } = form;
    const rawLoss = Number(document.getElementById('inst-max-loss')?.value || 0);
    if (!Number.isFinite(rawLoss) || rawLoss < 0) {
        throw new Error(t('单策略亏损保护阈值不能为负数', 'Max loss threshold cannot be negative'));
    }
    const maxLossStr = String(rawLoss);
    const lossAction = document.getElementById('inst-loss-action')?.value || 'stop_and_unwind';
    return Object.assign(
        {
            instance_id: instanceId,
            name,
            archetype,
            stage: 'shadow_paper',
            enabled: true,
            allocated_capital_usd: capitalStr,
            symbols: syms,
            account_ids: accountIds,
            primary_account_id: primaryAccountId,
            target_account_ids: targetAccountIds,
            depth_tier: 'l2_top5',
            min_net_spread_bps: '4.0',
            order_notional_usd: notionalStr,
            maker_timeout_ms: archetype === 'spatial_maker_taker' ? 2200 : 0,
            twap_slice_usd: notionalStr,
            max_breakeven_days: '2.0',
            daily_fee_budget_usd: archetype === 'vip_volume_rebalance_assist' ? '50' : '0',
            realized_pnl_usd: '0',
            trades_count: 0,
            shadow_signals_count: 0,
            alpha_decay_50ms_survival_pct: '90.0',
            max_loss_usd: '0',
            loss_protection_action: 'stop_and_unwind'
        },
        existing || {},
        {
            instance_id: instanceId,
            name,
            archetype,
            stage: document.getElementById('inst-stage').value,
            allocated_capital_usd: capitalStr,
            order_notional_usd: notionalStr,
            min_net_spread_bps: String(document.getElementById('inst-spread').value || '4.0'),
            depth_tier: document.getElementById('inst-depth').value,
            enabled: document.getElementById('inst-enabled').value === 'true',
            account_ids: accountIds,
            primary_account_id: primaryAccountId,
            target_account_ids: targetAccountIds,
            symbols: syms,
            max_loss_usd: maxLossStr,
            loss_protection_action: lossAction
        }
    );
}

/**
 * 校验并保存新建或编辑后的套利策略配置（含单策略独立亏损保护阈值与触发动作）。
 */
async function saveInstanceModal() {
    const rawId = document.getElementById('inst-id').value.trim();
    const existing = rawId ? (latestState?.instances || []).find(i => i.instance_id === rawId) : null;
    try {
        const name = document.getElementById('inst-name').value.trim();
        if (!name) throw new Error(t('请填写策略名称', 'Strategy name is required'));
        const archetype = document.getElementById('inst-archetype')?.value || (existing?.archetype || 'spatial_taker_taker');
        const syms = Array.from(document.querySelectorAll('input[name="inst-sym-cb"]:checked')).map(el => el.value);
        if (!syms.length) throw new Error(t('请至少勾选 1 个监控的交易币对', 'Select at least 1 monitored trading pair'));

        const isCross = isCrossExchangeArchetype(archetype);
        const accMap = new Map((latestState?.accounts || []).map(a => [a.account_id, a.exchange]));
        const { primaryAccountId, targetAccountIds, accountIds } = collectModalBoundAccounts(isCross, accMap);
        const notionalStr = String(document.getElementById('inst-notional').value || '1000');
        const capitalStr = String(document.getElementById('inst-capital')?.value || '15000');
        const instanceId = existing ? existing.instance_id : `inst-custom-${Date.now().toString(36)}`;
        const payload = buildSavedInstancePayload(existing, {
            instanceId, name, archetype, syms, primaryAccountId, targetAccountIds, accountIds, notionalStr, capitalStr
        });

        const res = await apiFetch('/api/admin/instances', { method: 'PUT', body: JSON.stringify(payload) });
        if (Array.isArray(res?.instances) && latestState) {
            latestState.instances = res.instances;
            renderAdminInstances(latestState.instances);
            applyRbacUiLocks();
        }
        closeModal('modal-instance');
        const roleSummary = isCross
            ? t(`主所: ${primaryAccountId} → 套利所: ${targetAccountIds.join(', ')}`, `Main: ${primaryAccountId} -> Targets: ${targetAccountIds.join(', ')}`)
            : accountIds.join(', ');
        showToast(t(
            `策略【${payload.name}】已保存（${roleSummary} · 币对: ${syms.join(', ')}）！`,
            `Strategy "${payload.name}" saved (${roleSummary} · Pairs: ${syms.join(', ')})!`
        ));
        refreshAdminExtras();
    } catch (e) { showToast(e.message, true); }
}

/** 删除指定策略，成功后从该策略的配置页回到列表。 */
async function deleteInstance(instanceId) {
    try {
        await apiFetch(`/api/admin/instances/${encodeURIComponent(instanceId)}`, { method: 'DELETE' });
        showToast(t(`已删除策略实例 ${instanceId}`, `Deleted strategy instance ${instanceId}`));
        if (strategyPage?.instanceId === instanceId) history.back();
        refreshAdminExtras();
    } catch (e) { showToast(e.message, true); }
}

// ================= ACTION HANDLERS =================

async function togglePause() {
    try {
        const next = !(latestState?.stats?.engine_paused);
        const r = await apiFetch('/api/control/pause', { method: 'POST', body: JSON.stringify({ paused: next }) });
        showToast(r.message);
    } catch (e) { showToast(e.message, true); }
}

async function tripCircuitBreaker() {
    try {
        await apiFetch('/api/control/circuit-breaker', {
            method: 'POST',
            body: JSON.stringify({ action: 'trip', reason: '管理员手动点击紧急停机' })
        });
        showToast('已触发紧急停机，所有自动发单已拦截');
    } catch (e) { showToast(e.message, true); }
}

async function resetCircuitBreaker() {
    try {
        await apiFetch('/api/control/circuit-breaker', {
            method: 'POST',
            body: JSON.stringify({ action: 'reset' })
        });
        showToast('已解除停机状态，恢复正常运行');
    } catch (e) { showToast(e.message, true); }
}

async function injectScenario(scenario) {
    try {
        const r = await apiFetch('/api/sim/inject', { method: 'POST', body: JSON.stringify({ scenario }) });
        showToast(r.message);
    } catch (e) { showToast(e.message, true); }
}

async function settleFundingCycle() {
    try {
        const r = await apiFetch('/api/admin/positions/settle-funding', { method: 'POST' });
        showToast(r.message);
    } catch (e) { showToast(e.message, true); }
}

async function closePosition(id) {
    try {
        const r = await apiFetch(`/api/admin/positions/${id}/close`, { method: 'POST' });
        showToast(r.message);
    } catch (e) { showToast(e.message, true); }
}

/**
 * 一键平掉 Binance 与 Hyperliquid 当前全部实盘永续持仓（reduceOnly 市价平仓），并同步归档本地持仓记录。
 */
async function closeAllPositions() {
    if (!confirm('确认立即向 Binance 和 Hyperliquid 发送 reduceOnly 市价平仓单，平掉当前全部实盘永续持仓吗？')) return;
    try {
        showToast('正在向交易所下发一键全部平仓指令...');
        const r = await apiFetch('/api/admin/positions/close-all', { method: 'POST' });
        showToast(r.message, !r.ok);
    } catch (e) { showToast(e.message, true); }
}

async function sweepDust() {
    try {
        const r = await apiFetch('/api/admin/oms/dust/sweep', { method: 'POST' });
        showToast(`碎币归集完成：共处理 ${r.swept_count} 项，换回 +$${r.recovered_usd} USDT`);
    } catch (e) { showToast(e.message, true); }
}

async function toggleVenueIsolation(exchange) {
    try {
        const cur = (latestState?.risk?.isolated_venues || []).includes(exchange);
        await apiFetch('/api/admin/risk/isolate-venue', {
            method: 'POST',
            body: JSON.stringify({ exchange, isolated: !cur })
        });
        showToast(`${exchange.toUpperCase()} 交易所已${!cur ? '临时隔离暂停下单' : '恢复正常参与套利'}`);
    } catch (e) { showToast(e.message, true); }
}

async function ackAllAlerts() {
    try {
        await apiFetch('/api/admin/alerts/ack', { method: 'POST' });
        showToast('所有告警通知已标为已读');
    } catch (e) { showToast(e.message, true); }
}

async function instantiatePreset(tplId) {
    try {
        const r = await apiFetch(`/api/admin/presets/${tplId}/instantiate`, {
            method: 'POST',
            body: JSON.stringify({ stage: 'shadow_paper' })
        });
        showToast(`已成功添加策略【${localizeName(r.instance.name)}】，当前处于「模拟试跑」模式！`);
        switchView('adm-instances');
    } catch (e) { showToast(e.message, true); }
}

async function diagnoseAccount(accountId) {
    try {
        const r = await apiFetch(`/api/admin/accounts/${encodeURIComponent(accountId)}/diagnostics`, { method: 'POST' });
        if (Array.isArray(r?.accounts) && latestState) {
            latestState.accounts = r.accounts;
            renderAccountsTable(latestState.accounts);
            applyRbacUiLocks();
        }
        const updatedAcc = (r?.accounts || []).find(x => x.account_id === accountId) || { exchange: r?.report?.exchange };
        const reg = resolveAccountRegionView(updatedAcc);
        showToast(t(
            `${accountId} 检测完成：推荐地区 ${reg.regionLabel} (${reg.utcOffset} · ${reg.timezone}) · 延迟 ${r.report.rtt_ms}ms · 时钟误差 ${r.report.server_clock_offset_ms}ms`,
            `${accountId} probed: ${reg.regionLabel} (${reg.utcOffset} · ${reg.timezone}) · RTT ${r.report.rtt_ms}ms · drift ${r.report.server_clock_offset_ms}ms`
        ));
    } catch (e) { showToast(e.message, true); }
}

/**
 * 在编辑/新增账户弹窗中测试当前填写（或已保存）的 API 密钥签名连通性、现货/合约权限与实时余额。
 */
async function testModalAccountCredentials() {
    const btn = document.getElementById('btn-test-acc-creds');
    const origLabel = btn ? btn.textContent : '';
    if (btn) {
        btn.disabled = true;
        btn.textContent = t('测试中...', 'Testing...');
    }
    renderModalCredentialTestResult(null, true);
    try {
        const payload = {
            account_id: editingAccountOriginalId || document.getElementById('acc-id')?.value.trim() || null,
            exchange: document.getElementById('acc-ex')?.value || 'binance',
            environment: document.getElementById('acc-env')?.value || 'mainnet',
            raw_api_key: document.getElementById('acc-key')?.value.trim() || null,
            raw_api_secret: document.getElementById('acc-sec')?.value.trim() || null,
            raw_passphrase: document.getElementById('acc-pass')?.value.trim() || null
        };
        const r = await apiFetch('/api/admin/accounts/test-credentials', {
            method: 'POST',
            body: JSON.stringify(payload)
        });
        if (Array.isArray(r?.accounts) && latestState) {
            latestState.accounts = r.accounts;
            renderAccountsTable(latestState.accounts);
            applyRbacUiLocks();
        }
        renderModalCredentialTestResult(r?.report, false);
        showToast(r?.report?.summary || t('密钥测试完成', 'Credential test finished'), !r?.report?.authenticated);
    } catch (e) {
        renderModalCredentialTestResult({
            authenticated: false,
            spot_ready: false,
            perp_ready: false,
            latency_ms: 0,
            summary: t('请求密钥验证接口失败', 'Credential verification request failed'),
            detail: e.message
        }, false);
        showToast(e.message, true);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.textContent = origLabel || t('测试密钥连通性', 'Test API Keys');
        }
    }
}

/**
 * 在交易所账户列表行直接一键测试该账户已加密保存的 API 密钥连通性、权限与实时余额。
 * @param {string} accountId 账户唯一标识
 * @param {HTMLButtonElement} [btnEl] 触发按钮元素
 */
async function testSavedAccountCredentials(accountId, btnEl) {
    const origText = btnEl ? btnEl.textContent : '';
    if (btnEl) {
        btnEl.disabled = true;
        btnEl.textContent = t('测试中...', 'Testing...');
    }
    try {
        const r = await apiFetch('/api/admin/accounts/test-credentials', {
            method: 'POST',
            body: JSON.stringify({ account_id: accountId })
        });
        if (Array.isArray(r?.accounts) && latestState) {
            latestState.accounts = r.accounts;
            renderAccountsTable(latestState.accounts);
            applyRbacUiLocks();
        }
        const rep = r?.report || {};
        const msg = rep.authenticated
            ? `${accountId}: ${rep.summary}（${rep.balance_summary || '0.00'} · ${rep.latency_ms}ms）`
            : `${accountId}: ${rep.summary} — ${rep.detail}`;
        showToast(msg, !rep.authenticated);
    } catch (e) {
        showToast(e.message, true);
    } finally {
        if (btnEl && btnEl.isConnected) {
            btnEl.disabled = false;
            btnEl.textContent = origText || t('测试密钥', 'Test Keys');
        }
    }
}

/**
 * 请求同步全部或指定交易所的目录，完成后恢复按钮状态。
 * @param {string} [exchangeOrAll='all'] `'all'` 或具体交易所标识（如 `'binance'`）
 */
async function syncLiveCatalog(exchangeOrAll = 'all') {
    const target = String(exchangeOrAll || 'all').toLowerCase();
    _syncingVenues.add(target);
    const allBtn = document.getElementById('btn-sync-all-venues');
    if (allBtn && target === 'all') {
        allBtn.disabled = true;
        allBtn.textContent = t('同步中…', 'Syncing…');
    }
    renderVenueSyncTable();
    try {
        const qs = target !== 'all' ? `?exchange=${encodeURIComponent(target)}` : '';
        const r = await apiFetch(`/api/admin/catalog/sync${qs}`, { method: 'POST' });
        ingestCatalogApiResponse(r, { refreshPairs: currentView === 'adm-catalog' });
        showToast(r.message || t(`已成功同步 ${r.synced_count} 项币对与币种规格`, `Synced ${r.synced_count} exchange pair & coin specs`));
    } catch (e) {
        showToast(e.message, true);
        refreshAdminExtras('adm-catalog');
    } finally {
        _syncingVenues.delete(target);
        if (allBtn && target === 'all') {
            allBtn.disabled = false;
            allBtn.textContent = t('全部同步', 'Sync all');
        }
        renderVenueSyncTable();
    }
}

async function setAssetWalletStatus(exchange, asset, depositEnabled, withdrawEnabled) {
    try {
        const r = await apiFetch('/api/admin/catalog/wallet-status', {
            method: 'POST',
            body: JSON.stringify({
                exchange,
                symbol_or_asset: asset,
                deposit_enabled: Boolean(depositEnabled),
                withdraw_enabled: Boolean(withdrawEnabled)
            })
        });
        ingestCatalogApiResponse(r);
        const depTxt = depositEnabled ? t('充币开放', 'Dep Open') : t('充币暂停', 'Dep Paused');
        const wdTxt = withdrawEnabled ? t('提币开放', 'Wd Open') : t('提币暂停', 'Wd Paused');
        showToast(t(
            `${String(exchange).toUpperCase()} 单一币种 ${asset} 已更新：${depTxt} · ${wdTxt}`,
            `${String(exchange).toUpperCase()} ${asset} updated: ${depTxt} · ${wdTxt}`
        ));
    } catch (e) { showToast(e.message, true); }
}

async function toggleWalletHealth(exchange, symbolOrAsset, open) {
    return setAssetWalletStatus(exchange, symbolOrAsset, open, open);
}

function focusPairWallets(exchange, baseAsset, quoteAsset) {
    const input = document.getElementById('search-wallet-asset');
    const statusSel = document.getElementById('filter-wallet-status');
    if (statusSel) statusSel.value = 'all';
    if (input) {
        const coins = [baseAsset, quoteAsset].filter(Boolean).join(' ');
        input.value = `${String(exchange).toUpperCase()} ${coins}`.trim();
    }
    renderAssetWalletsTable();
    const panel = document.getElementById('panel-asset-wallets');
    if (panel && typeof panel.scrollIntoView === 'function') {
        panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
}

function resetWalletFilter() {
    const input = document.getElementById('search-wallet-asset');
    const exSel = document.getElementById('filter-wallet-ex');
    const statusSel = document.getElementById('filter-wallet-status');
    if (input) input.value = '';
    if (exSel) exSel.value = 'all';
    if (statusSel) statusSel.value = 'all';
    onWalletFilterInput();
}

async function quickToggleRule(symbol, enabled) {
    const existing = (latestState?.rules || []).find(r => r.symbol === symbol);
    if (!existing) return;
    try {
        const next = Object.assign({}, existing, { enabled });
        const r = await apiFetch('/api/admin/rules', { method: 'PUT', body: JSON.stringify(next) });
        showToast(`${symbol} 已${enabled ? '启用并自动订阅行情' : '停用并退订行情释放带宽'} (+${r.topics_added} / -${r.topics_removed})`);
    } catch (e) { showToast(e.message, true); }
}

async function saveSubscriptionGovernor() {
    try {
        const payload = {
            default_depth_tier: document.getElementById('sub-tier').value,
            default_push_speed: document.getElementById('sub-speed').value,
            max_streams_per_ws_shard: Number(document.getElementById('sub-shard-max').value),
            subscribe_batch_size: Number(document.getElementById('sub-batch-sz').value),
            subscribe_batch_interval_ms: Number(document.getElementById('sub-batch-ms').value || 250),
            auto_prune_unused_topics: true
        };
        const r = await apiFetch('/api/admin/subscriptions/config', { method: 'PUT', body: JSON.stringify(payload) });
        showToast(`行情订阅设置已保存！当前共开启 ${r.subscriptions.total_ws_shards} 条连接，节省流量 ${r.subscriptions.bandwidth_saved_pct}%`);
    } catch (e) { showToast(e.message, true); }
}

async function promoteInstance(instanceId, nextStage) {
    const existing = (latestState?.instances || []).find(i => i.instance_id === instanceId);
    if (!existing) return;
    try {
        const updated = Object.assign({}, existing, { stage: nextStage });
        await apiFetch('/api/admin/instances', { method: 'PUT', body: JSON.stringify(updated) });
        showToast(`策略【${localizeName(existing.name)}】已切换为：${STAGE_LABELS[nextStage] || nextStage}`);
    } catch (e) { showToast(e.message, true); }
}

async function syncMacroHedge() {
    try {
        const r = await apiFetch('/api/admin/treasury/macro-hedge/sync', { method: 'POST' });
        showToast(`现货底仓保值对冲已开启：100% 覆盖 ($${r.macro_hedge.total_hedged_usd})`);
    } catch (e) { showToast(e.message, true); }
}

async function clearMacroHedge() {
    try {
        await apiFetch('/api/admin/treasury/macro-hedge', { method: 'DELETE' });
        showToast('已关闭现货底仓合约保值对冲');
    } catch (e) { showToast(e.message, true); }
}

async function initiateProtectedTransfer() {
    try {
        const payload = {
            from_exchange: document.getElementById('tx-from').value,
            to_exchange: document.getElementById('tx-to').value,
            asset: document.getElementById('tx-asset').value,
            amount: document.getElementById('tx-amt').value
        };
        const r = await apiFetch('/api/admin/treasury/transfer', { method: 'POST', body: JSON.stringify(payload) });
        showToast(`已自动优选【${r.transfer.chain}】网络转出（提币费 ${r.transfer.chain_fee}），在途资产受保护不会误触止损！`);
    } catch (e) { showToast(e.message, true); }
}

async function settleTransfer(id) {
    try {
        const r = await apiFetch(`/api/admin/treasury/transfer/${id}/settle`, { method: 'POST' });
        showToast(`资金已确认进入 ${r.transfer.to_exchange.toUpperCase()} 账户：+${r.transfer.net_arrival_amount} ${r.transfer.asset}`);
    } catch (e) { showToast(e.message, true); }
}

async function runLedgerReconcile() {
    try {
        const r = await apiFetch('/api/admin/treasury/reconcile', { method: 'POST' });
        showToast(t(
            `各交易所余额核对完成：${r.reconciliation.status === 'RECONCILED_OK' ? '账目完全一致 (零误差)' : '发现余额差异'}`,
            `Exchange ledger reconciliation complete: ${r.reconciliation.status === 'RECONCILED_OK' ? 'All balances matched (zero drift)' : 'Balance discrepancy detected'}`
        ));
    } catch (e) { showToast(e.message, true); }
}

/**
 * 切换 HLP 官方做市金库划转表单方向（存入 Deposit vs 赎回 Withdraw），并同步更新 4 天锁仓确认勾选框可见性与按钮文案。
 * @param {boolean} isDeposit `true` 为存入 USDC，`false` 为赎回 USDC
 */
function setHlpTransferDirection(isDeposit) {
    hlpTransferIsDeposit = Boolean(isDeposit);
    document.querySelectorAll('#seg-hlp-dir .inline-seg-btn').forEach(btn => {
        const active = (btn.getAttribute('data-dir') === 'deposit') === hlpTransferIsDeposit;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
    });
    const confirmWrap = document.getElementById('wrap-hlp-lockup-confirm');
    if (confirmWrap) {
        confirmWrap.classList.toggle('hidden', !hlpTransferIsDeposit);
    }
    const submitBtn = document.getElementById('btn-hlp-submit');
    if (submitBtn) {
        submitBtn.textContent = hlpTransferIsDeposit
            ? t('执行 HLP 存入', 'Deposit to HLP')
            : t('执行 HLP 赎回', 'Withdraw from HLP');
    }
}

/**
 * 手动向后端请求刷新 Hyperliquid 官方 HLP 做市金库的实时链上 APR、TVL 与当前钱包锁仓倒计时。
 */
async function refreshHlpVaultTelemetry() {
    try {
        const res = await apiFetch('/api/admin/treasury/hlp-vault/refresh', { method: 'POST' });
        if (res.hlp_vault) {
            if (latestState?.treasury) {
                latestState.treasury.hlp_vault = res.hlp_vault;
            }
            renderHlpVaultCard(res.hlp_vault);
        }
        showToast(t('HLP 官方金库链上 APR 与锁仓状态已同步', 'HLP Vault live APR & lockup status synced'));
    } catch (e) { showToast(e.message, true); }
}

/**
 * 校验 4 天锁定期确认勾选与最小金额门槛，向后端提交人工 HLP 金库 USDC 存入或赎回指令。
 */
async function submitHlpVaultTransfer() {
    try {
        const amtRaw = (document.getElementById('hlp-amt')?.value || '').trim();
        const amtNum = Number(amtRaw);
        if (!Number.isFinite(amtNum) || amtNum < HLP_MIN_TRANSFER_USDC) {
            throw new Error(t(`HLP 金库单笔划转金额不能低于 ${HLP_MIN_TRANSFER_USDC} USDC`, `Minimum HLP transfer is ${HLP_MIN_TRANSFER_USDC} USDC`));
        }
        const confirmed = Boolean(document.getElementById('hlp-confirm-lockup')?.checked);
        if (hlpTransferIsDeposit && !confirmed) {
            throw new Error(t('存入前请先勾选确认知晓官方 4 天（96 小时）赎回锁定期限制', 'Please check the 4-day (96h) redemption lockup confirmation first'));
        }
        const res = await apiFetch('/api/admin/treasury/hlp-vault/transfer', {
            method: 'POST',
            body: JSON.stringify({
                is_deposit: hlpTransferIsDeposit,
                amount_usdc: amtRaw,
                confirm_four_day_lockup: confirmed
            })
        });
        if (res.hlp_vault) {
            if (latestState?.treasury) {
                latestState.treasury.hlp_vault = res.hlp_vault;
            }
            renderHlpVaultCard(res.hlp_vault);
        }
        showToast(res.message || t('HLP 金库划转指令已执行', 'HLP Vault transfer executed'));
    } catch (e) { showToast(e.message, true); }
}

async function executeBacktest() {
    try {
        const payload = {
            symbol: document.getElementById('bt-sym').value,
            archetype: document.getElementById('bt-arch').value,
            initial_capital_usd: "50000",
            order_notional_usd: "1500",
            min_net_spread_bps: document.getElementById('bt-spread').value,
            network_latency_ms: Number(document.getElementById('bt-lat').value),
            fee_bps_per_leg: document.getElementById('bt-fee').value,
            ticks_count: Number(document.getElementById('bt-ticks').value)
        };
        const r = await apiFetch('/api/admin/backtest/run', { method: 'POST', body: JSON.stringify(payload) });
        const b = r.report;
        document.getElementById('bt-result-box').innerHTML =
            `<strong>回测结果报告（模拟延迟 ${b.network_latency_ms} 毫秒）：</strong><br/>` +
            `• 共发现机会 <strong>${b.total_signals}</strong> 次 → 成功抢到成交 <strong>${b.executed_trades}</strong> 笔（因网络延迟差价消失自动放弃 <strong>${b.missed_by_latency_decay}</strong> 笔）<br/>` +
            `• 交易胜率：<strong>${b.win_rate_pct}%</strong> ｜ 夏普比率：<strong>${b.sharpe_ratio}</strong> ｜ 最大回撤：<strong>$${b.max_drawdown_usd}</strong><br/>` +
            `• 扣除全部手续费后预计净赚：<strong class="${Number(b.net_pnl_usd) >= 0 ? 'pos' : 'neg'}">$${b.net_pnl_usd} (${b.return_pct}%)</strong>`;
        showToast('模拟回测计算完成');
    } catch (e) { showToast(e.message, true); }
}

async function saveMasterCeiling() {
    try {
        const payload = {
            ceiling_max_order_usd: document.getElementById('ceil-order').value,
            ceiling_max_exposure_usd: document.getElementById('ceil-exp').value,
            ceiling_max_daily_drawdown_usd: document.getElementById('ceil-dd').value,
            max_rational_spread_bps: document.getElementById('ceil-spread').value,
            max_stablecoin_depeg_bps: document.getElementById('ceil-depeg').value,
            max_volatility_bps_per_sec: document.getElementById('ceil-vol').value
        };
        await apiFetch('/api/admin/risk/ceiling', { method: 'PUT', body: JSON.stringify(payload) });
        showToast('最高安全红线设置已保存');
    } catch (e) { showToast(e.message, true); }
}

async function saveOperationalRisk() {
    try {
        const payload = {
            max_order_notional_usd: document.getElementById('rk-order').value,
            max_total_exposure_usd: document.getElementById('rk-exp').value,
            max_daily_drawdown_usd: document.getElementById('rk-dd').value,
            max_inventory_skew_pct: "78.0",
            max_book_staleness_ms: Number(document.getElementById('rk-stale').value),
            max_consecutive_failures: Number(document.getElementById('rk-fails').value),
            cooldown_ms_per_route: Number(document.getElementById('rk-cool').value),
            simulated_leg_failure_rate: 0.0
        };
        await apiFetch('/api/admin/config/risk', { method: 'PUT', body: JSON.stringify(payload) });
        showToast('日常风控限额已保存生效');
        refreshAdminExtras();
    } catch (e) { showToast(e.message, true); }
}

let _alertsFormDirty = false;
let _alertsDirtyBound = false;

/**
 * 监听通知设置表单输入变更，防止用户切换窗口复制 Token/Chat ID 时被后台定时刷新清空未保存内容。
 */
function bindAlertsDirtyWatcherOnce() {
    if (_alertsDirtyBound) return;
    const pane = document.getElementById('view-adm-alerts');
    if (!pane) return;
    _alertsDirtyBound = true;
    pane.addEventListener('input', () => { _alertsFormDirty = true; });
    pane.addEventListener('change', () => { _alertsFormDirty = true; });
}

/**
 * 从通知设置面板收集当前告警机器人配置载荷。
 * @returns {object} 告警配置对象
 */
function collectAlertsFormPayload() {
    return {
        enabled: true,
        feishu_webhook_url: document.getElementById('al-feishu').value.trim(),
        slack_webhook_url: document.getElementById('al-slack').value.trim(),
        telegram_bot_token: document.getElementById('al-tg-tok').value.trim(),
        telegram_chat_id: document.getElementById('al-tg-chat').value.trim(),
        notify_on_rollback: document.getElementById('al-on-rb').checked,
        notify_on_circuit_breaker: document.getElementById('al-on-cb').checked,
        notify_on_skew: document.getElementById('al-on-sk').checked
    };
}

async function saveAlertsConfig() {
    try {
        const payload = collectAlertsFormPayload();
        await apiFetch('/api/admin/config/alerts', { method: 'PUT', body: JSON.stringify(payload) });
        _alertsFormDirty = false;
        _adminConfigFetchedAtMs = Date.now();
        showToast('消息通知机器人设置已保存');
    } catch (e) { showToast(e.message, true); }
}

async function sendTestWebhook() {
    try {
        const payload = collectAlertsFormPayload();
        const r = await apiFetch('/api/admin/alerts/test', {
            method: 'POST',
            body: JSON.stringify(payload)
        });
        _alertsFormDirty = false;
        _adminConfigFetchedAtMs = Date.now();
        showToast(r.message || '测试通知已成功送达');
    } catch (e) { showToast(e.message, true); }
}

async function rollbackConfig(ver) {
    try {
        const r = await apiFetch(`/api/admin/config/rollback/${ver}`, { method: 'POST' });
        _adminConfigFetchedAtMs = 0;
        showToast(`已成功恢复到历史配置 v${ver}（生成新记录 v${r.version}）`);
        refreshAdminExtras();
    } catch (e) { showToast(e.message, true); }
}

async function resetFactoryDefaults() {
    try {
        await apiFetch('/api/admin/config/reset', { method: 'POST' });
        _adminConfigFetchedAtMs = 0;
        showToast(t('已恢复出厂默认配置', 'Factory default configuration restored'));
        refreshAdminExtras();
    } catch (e) { showToast(e.message, true); }
}

/**
 * 将后端当前生效的存储驱动类型格式化为可读标签。
 * @param {string} driver 驱动枚举名称
 * @param {boolean} usingFallback 是否处于 SQLite 兜底模式
 * @returns {string} 驱动展示标签
 */
function formatDbDriverLabel(driver, usingFallback) {
    if (driver === 'postgres') return 'PostgreSQL';
    if (driver === 'mysql') return 'MySQL';
    if (usingFallback) return t('SQLite (本地降级兜底)', 'SQLite (Local Fallback)');
    return 'SQLite';
}

/**
 * 同步更新侧边栏与配置备份面板的只读存储引擎徽章（由服务端启动环境变量决定）。
 * @param {object} st 后端返回的只读存储状态快照
 */
function renderDatabaseStatus(st) {
    if (!st) return;
    const activeLabel = formatDbDriverLabel(st.active_driver, st.using_sqlite_fallback);
    const sideBadge = document.getElementById('side-db-badge');
    if (sideBadge) {
        sideBadge.textContent = st.active_driver === 'postgres'
            ? 'PostgreSQL'
            : (st.active_driver === 'mysql' ? 'MySQL' : 'SQLite');
    }

    const sysBadge = document.getElementById('sys-storage-badge');
    if (sysBadge) {
        sysBadge.textContent = activeLabel;
        sysBadge.className = st.using_sqlite_fallback
            ? 'tag tag-warning'
            : (st.active_driver === 'postgres' || st.active_driver === 'mysql' ? 'tag tag-positive' : 'tag tag-cyan');
    }
}


function sandboxStatusBadge(status) {
    if (status === 'healthy') {
        return `<span class="tag tag-positive">${t('健康运行', 'HEALTHY')}</span>`;
    }
    if (status === 'quarantined_panic') {
        return `<span class="tag tag-negative">${t('已隔离 (捕获Panic)', 'QUARANTINED (PANIC)')}</span>`;
    }
    if (status === 'quarantined_latency_sla') {
        return `<span class="tag tag-warning">${t('已隔离 (耗时超限)', 'QUARANTINED (SLA)')}</span>`;
    }
    return `<span class="tag">${status}</span>`;
}

function formatBenchmarkReportHtml(rep) {
    if (!rep) return '';
    return t(
        `<strong>实测通过 (${rep.simulated_pairs} 币对 × ${rep.simulated_strategies} 策略 × ${fmtNum(rep.burst_ticks_injected, 0)} 条突发洪峰 / ${rep.worker_shards} 分片)：</strong><br/>` +
        `• 总耗时仅 <strong>${rep.elapsed_ms} ms</strong>，折合吞吐量 <strong>${fmtNum(rep.throughput_ticks_per_sec, 0)} Ticks/秒</strong>；<br/>` +
        `• O(1) 倒排索引裁剪了 <strong>${rep.inverted_index_pruned_pct}%</strong> 的无效全量扫描（传统单体需扫 ${fmtNum(rep.naive_monolith_evals, 0)} 次 → 实测仅精准唤醒 ${fmtNum(rep.actual_strategy_evals, 0)} 次）；<br/>` +
        `• 洪峰背压自动覆盖合并过时旧行情 <strong>${fmtNum(rep.conflated_stale_ticks, 0)} 条 (${rep.conflation_ratio_pct}%)</strong>，内存零暴涨；分片单批耗时 <strong>P50=${rep.p50_shard_eval_us} µs / P99=${rep.p99_shard_eval_us} µs</strong>。`,
        `<strong>Benchmark Passed (${rep.simulated_pairs} Pairs &times; ${rep.simulated_strategies} Strategies &times; ${fmtNum(rep.burst_ticks_injected, 0)} Burst Ticks across ${rep.worker_shards} Shards):</strong><br/>` +
        `• Completed in <strong>${rep.elapsed_ms} ms</strong> — sustained throughput <strong>${fmtNum(rep.throughput_ticks_per_sec, 0)} ticks/sec</strong>;<br/>` +
        `• O(1) Inverted Symbol Index pruned <strong>${rep.inverted_index_pruned_pct}%</strong> of redundant scans (Naive Monolith ${fmtNum(rep.naive_monolith_evals, 0)} evals &rarr; Sharded ${fmtNum(rep.actual_strategy_evals, 0)} evals);<br/>` +
        `• Latest-Tick Conflation coalesced <strong>${fmtNum(rep.conflated_stale_ticks, 0)} stale ticks (${rep.conflation_ratio_pct}%)</strong> with zero queue lag; Shard batch latency <strong>P50=${rep.p50_shard_eval_us} &micro;s / P99=${rep.p99_shard_eval_us} &micro;s</strong>.`
    );
}

function renderAdminClusterView(cl) {
    if (!cl) return;
    const shardSel = document.getElementById('adm-shard-count');
    if (shardSel && document.activeElement !== shardSel) {
        const strVal = String(cl.worker_shards_count);
        if ([...shardSel.options].some(o => o.value === strVal)) {
            shardSel.value = strVal;
        }
    }

    const wal = cl.wal_writer || {};
    const rcu = cl.rcu_broadcaster || {};
    setHtml('adm-wal-rcu-summary', t(
        `• <strong>Async WAL 批量写盘：</strong>已异步落盘 <strong>${wal.flushed_records_total || 0}</strong> 条 (${wal.flushed_batches_total || 0} 批，单批 ${wal.last_batch_flush_us || 0} µs，待写队列 ${wal.pending_queue_depth || 0}/${wal.queue_capacity || 8192})<br/>` +
        `• <strong>RCU 零锁共享广播：</strong>活跃前端连接 <strong>${rcu.active_ws_subscribers || 0}</strong> 个，共享 JSON 帧 ${(Number(rcu.last_payload_bytes || 0) / 1024).toFixed(1)} KB（盘口序列化上限保护 ${rcu.serialized_books_capped_at || 48} 本）`,
        `• <strong>Async Write-Behind WAL:</strong> Flushed <strong>${wal.flushed_records_total || 0}</strong> records (${wal.flushed_batches_total || 0} batches, last ${wal.last_batch_flush_us || 0} &micro;s, queue ${wal.pending_queue_depth || 0}/${wal.queue_capacity || 8192})<br/>` +
        `• <strong>RCU Shared JSON Broadcast:</strong> <strong>${rcu.active_ws_subscribers || 0}</strong> WS subscribers sharing ${(Number(rcu.last_payload_bytes || 0) / 1024).toFixed(1)} KB frame (capped at ${rcu.serialized_books_capped_at || 48} books)`
    ));

    if (cl.last_benchmark) {
        setHtml('bench-report-box', formatBenchmarkReportHtml(cl.last_benchmark));
    }

    setHtml('adm-sandboxes-tbody', (cl.sandboxes || []).map(sb => {
        const safeSid = escapeHtml(sb.strategy_id);
        const safeLabel = escapeHtml(sb.label);
        const safeErr = escapeHtml(sb.last_error || '--');
        const isQuarantined = sb.status !== 'healthy';
        const actions = isQuarantined
            ? `<button class="btn btn-xs btn-admin" onclick="resetSandbox('${safeSid}')">${t('解除隔离恢复运行', 'Reset & Restore')}</button>`
            : `<button class="btn btn-xs btn-danger" onclick="triggerSandboxFaultDrill('${safeSid}')">${t('注入 Panic 测试隔离', 'Inject Panic Drill')}</button>`;
        return `<tr>
            <td class="mono cyan-text"><strong>${safeSid}</strong></td>
            <td><strong>${safeLabel}</strong></td>
            <td>${sandboxStatusBadge(sb.status)}</td>
            <td class="num">${fmtNum(sb.evaluations_total, 0)}</td>
            <td class="num ${sb.panics_caught_total > 0 ? 'neg' : 'muted'}"><strong>${sb.panics_caught_total}</strong></td>
            <td class="num">${sb.sla_breaches_total}</td>
            <td class="num mono">${sb.last_eval_us} / ${sb.max_eval_us} / ${sb.sla_budget_us} µs</td>
            <td class="mono ${sb.last_error ? 'neg' : 'muted'}" style="max-width:240px;overflow:hidden;text-overflow:ellipsis;">${safeErr}</td>
            <td>${actions}</td>
        </tr>`;
    }).join(''));

    setHtml('adm-shards-tbody', (cl.shards || []).map(sh => `
        <tr>
            <td class="mono cyan-text"><strong>shard-${sh.shard_id}</strong></td>
            <td class="num">${sh.assigned_symbols_count}</td>
            <td class="num">${sh.pending_dirty_symbols}</td>
            <td class="num">${fmtNum(sh.batches_drained_total, 0)}</td>
            <td class="num">${fmtNum(sh.evaluated_ticks_total, 0)}</td>
            <td class="num pos"><strong>${fmtNum(sh.conflated_ticks_total, 0)}</strong></td>
            <td class="num mono">${sh.last_batch_eval_us} µs</td>
            <td class="num mono">${sh.max_batch_eval_us} µs</td>
        </tr>
    `).join(''));
}

async function applyClusterShardResize() {
    try {
        const count = Number(document.getElementById('adm-shard-count').value || 4);
        const r = await apiFetch('/api/admin/cluster/shards', {
            method: 'PUT',
            body: JSON.stringify({ worker_shards: count })
        });
        if (latestState && r.cluster) latestState.cluster = r.cluster;
        renderAdminClusterView(r.cluster);
        setText('badge-shards', r.worker_shards);
        showToast(t(
            `已完成零停机在线重分片：当前运行 ${r.worker_shards} 个一致性哈希策略 Worker 分片`,
            `Zero-downtime shard resize complete: running ${r.worker_shards} partitioned worker shards`
        ));
    } catch (e) { showToast(e.message, true); }
}

async function triggerSandboxFaultDrill(strategyId) {
    try {
        const r = await apiFetch('/api/admin/cluster/fault-drill', {
            method: 'POST',
            body: JSON.stringify({ strategy_id: strategyId })
        });
        if (latestState && r.cluster) latestState.cluster = r.cluster;
        renderAdminClusterView(r.cluster);
        showToast(t(
            `容灾演练成功：${strategyId} 崩溃已被 catch_unwind 瞬间隔离，其余策略与主线程零影响！`,
            `Fault drill verified: ${strategyId} panic isolated by catch_unwind — sibling strategies unaffected!`
        ));
    } catch (e) { showToast(e.message, true); }
}

async function resetSandbox(strategyId) {
    try {
        const r = await apiFetch(`/api/admin/cluster/sandbox/${encodeURIComponent(strategyId)}/reset`, {
            method: 'POST'
        });
        if (latestState && r.cluster) latestState.cluster = r.cluster;
        renderAdminClusterView(r.cluster);
        showToast(t(
            `已解除 ${strategyId} 沙箱隔离，策略恢复正常调度`,
            `Cleared quarantine for ${strategyId} — sandbox restored to HEALTHY`
        ));
    } catch (e) { showToast(e.message, true); }
}

async function runHighScaleBenchmark() {
    try {
        const num_pairs = Number(document.getElementById('bench-pairs').value || 500);
        const num_strategies = Number(document.getElementById('bench-strats').value || 60);
        const num_shards = Number(document.getElementById('bench-shards').value || 8);
        const burst_ticks = Number(document.getElementById('bench-ticks').value || 25000);
        const r = await apiFetch('/api/admin/cluster/benchmark', {
            method: 'POST',
            body: JSON.stringify({ num_pairs, num_strategies, num_shards, burst_ticks })
        });
        if (latestState && r.cluster) latestState.cluster = r.cluster;
        renderAdminClusterView(r.cluster);
        setHtml('bench-report-box', formatBenchmarkReportHtml(r.report));
        showToast(t(
            `压测完成：${fmtNum(r.report.throughput_ticks_per_sec, 0)} Ticks/秒，倒排索引裁剪 ${r.report.inverted_index_pruned_pct}% 无效扫描！`,
            `Benchmark complete: ${fmtNum(r.report.throughput_ticks_per_sec, 0)} ticks/s, ${r.report.inverted_index_pruned_pct}% redundant scans pruned!`
        ));
    } catch (e) { showToast(e.message, true); }
}

// ================= 120FPS SCROLL-SAFE WEBSOCKET SCHEDULER =================
// Pauses JSON parsing & DOM mutations during active scroll/wheel/touch gestures,
// and coalesces routine 250ms backend WS pushes onto requestAnimationFrame.
const WS_MIN_RENDER_INTERVAL_MS = 500;
let scrollIdleAtMs = 0;
let scrollResumeTimer = null;
let pendingWsRaw = null;
let wsRafId = 0;
let wsThrottleTimer = null;
let lastWsRenderMs = 0;

function ensureLatestStateParsed() {
    if (pendingWsRaw) {
        try {
            const incoming = JSON.parse(pendingWsRaw);
            if (incoming && incoming._partial && latestState) {
                latestState = Object.assign({}, latestState, incoming);
            } else {
                latestState = incoming;
            }
        } catch (_) {}
        pendingWsRaw = null;
    }
    return latestState;
}

/**
 * 在已建立的 WebSocket 连接上发送当前展示页面订阅指令，使后端仅按需推送当前页关注的数据切片。
 * @param {string} viewId 当前激活视图 ID
 */
function sendWsViewSubscription(viewId) {
    if (!viewId || !activeWs || activeWs.readyState !== WebSocket.OPEN) return;
    try {
        activeWs.send(JSON.stringify({ op: 'subscribe', view: viewId }));
    } catch (_) {}
}

function isEditingWorkspaceControl() {
    const active = document.activeElement;
    if (!active) return false;
    const tag = active.tagName;
    if (tag !== 'SELECT' && tag !== 'INPUT' && tag !== 'TEXTAREA') return false;
    const ws = document.querySelector('.workspace');
    return Boolean(ws && ws.contains(active));
}

function flushPendingWsRender() {
    if (!pendingWsRaw) return;
    if (performance.now() < scrollIdleAtMs || isEditingWorkspaceControl()) return;
    if (wsRafId) return;

    wsRafId = requestAnimationFrame(() => {
        wsRafId = 0;
        if (!pendingWsRaw || performance.now() < scrollIdleAtMs || isEditingWorkspaceControl()) return;
        const parsed = ensureLatestStateParsed();
        if (parsed) {
            lastWsRenderMs = performance.now();
            renderDashboard(parsed);
        }
    });
}

function handleScrollActivity() {
    scrollIdleAtMs = Math.max(scrollIdleAtMs, performance.now() + 220);
    if (scrollResumeTimer) clearTimeout(scrollResumeTimer);
    scrollResumeTimer = setTimeout(() => {
        scrollResumeTimer = null;
        flushPendingWsRender();
    }, 240);
}

// 按下鼠标/触控板或展开表格内下拉框期间暂停后台 innerHTML 重建，杜绝吞点击与下拉框闪退
window.addEventListener('pointerdown', () => {
    scrollIdleAtMs = Math.max(scrollIdleAtMs, performance.now() + 320);
    if (scrollResumeTimer) clearTimeout(scrollResumeTimer);
    scrollResumeTimer = setTimeout(() => {
        scrollResumeTimer = null;
        flushPendingWsRender();
    }, 340);
}, { passive: true, capture: true });
window.addEventListener('focusout', () => {
    setTimeout(flushPendingWsRender, 60);
}, { passive: true });
window.addEventListener('scroll', handleScrollActivity, { passive: true, capture: true });
window.addEventListener('wheel', handleScrollActivity, { passive: true });
window.addEventListener('touchmove', handleScrollActivity, { passive: true });

function scheduleWsRawUpdate(rawJson) {
    pendingWsRaw = rawJson;
    const now = performance.now();
    if (now < scrollIdleAtMs) {
        return;
    }
    const elapsed = now - lastWsRenderMs;
    if (elapsed >= WS_MIN_RENDER_INTERVAL_MS) {
        flushPendingWsRender();
    } else if (!wsThrottleTimer) {
        wsThrottleTimer = setTimeout(() => {
            wsThrottleTimer = null;
            flushPendingWsRender();
        }, WS_MIN_RENDER_INTERVAL_MS - elapsed);
    }
}

function workerStatusBadge(status) {
    if (status === 'online') {
        return `<span class="tag tag-positive">${t('在线运行', 'ONLINE')}</span>`;
    }
    if (status === 'draining') {
        return `<span class="tag tag-warning">${t('优雅排空中', 'DRAINING')}</span>`;
    }
    if (status === 'drained') {
        return `<span class="tag tag-warning">${t('已安全排空', 'DRAINED')}</span>`;
    }
    return `<span class="tag tag-negative">${t('失联已隔离', 'OFFLINE (FENCED)')}</span>`;
}

function formatVenueRttBadges(probes) {
    if (!probes || probes.length === 0) return '<span class="muted">--</span>';
    const sorted = [...probes].sort((a, b) => a.rtt_ms - b.rtt_ms);
    const minRtt = sorted[0]?.rtt_ms ?? 9999;
    return probes.map(p => {
        const cls = p.rtt_ms === minRtt ? 'tag-positive' : 'tag';
        return `<span class="tag ${cls} mono" style="margin-right:4px;">${String(p.exchange).toUpperCase()} ${p.rtt_ms}ms</span>`;
    }).join('');
}

function renderFailoverRows(events) {
    if (!events || events.length === 0) {
        return `<tr><td colspan="5" class="muted">${t('集群运行平稳，暂无节点故障漂移或策略迁移记录', 'Fleet healthy — no failover or lease migration events recorded yet')}</td></tr>`;
    }
    return events.map(ev => `
        <tr>
            <td class="mono muted">${fmtTime(ev.timestamp_ms)}</td>
            <td><strong>${localizeName(ev.strategy_name)}</strong><div class="mono muted" style="font-size:11px;">${ev.instance_id}</div></td>
            <td class="mono"><span class="neg">${ev.from_node_id}</span> &rarr; <span class="pos"><strong>${ev.to_node_id}</strong></span></td>
            <td class="num mono cyan-text"><strong>epoch #${ev.new_lease_epoch}</strong></td>
            <td>${ev.trigger_reason}</td>
        </tr>
    `).join('');
}

function renderAdminFleetView(fl) {
    if (!fl) return;
    setText('adm-fleet-summary-meta', t(
        `在线: ${fl.online_workers_count} 台 · 排空: ${fl.draining_workers_count} 台 · 失联隔离: ${fl.offline_workers_count} 台 · 管控接口 ${formatHostShort(adminApiOrigin)} / 观测只读接口 ${'Isolated :8081'}`,
        `Online: ${fl.online_workers_count} · Draining: ${fl.draining_workers_count} · Offline: ${fl.offline_workers_count} · Admin-API ${formatHostShort(adminApiOrigin)} / Desk-API ${'Isolated :8081'}`
    ));

    const chkFo = document.getElementById('chk-auto-failover');
    if (chkFo && document.activeElement !== chkFo) {
        chkFo.checked = Boolean(fl.auto_failover_enabled);
    }

    setHtml('adm-fleet-nodes-tbody', (fl.nodes || []).map(n => {
        const safeNid = escapeHtml(n.node_id);
        const pnl = Number(n.realized_pnl_usd || 0);
        let opsHtml = '';
        if (n.status === 'online') {
            opsHtml =
                `<button class="btn btn-xs" onclick="toggleWorkerDrain('${safeNid}', true)">${t('优雅排空维护', 'Graceful Drain')}</button> ` +
                `<button class="btn btn-xs btn-danger" onclick="triggerNodeFailoverDrill('${safeNid}')">${t('模拟宕机漂移', 'Crash Drill')}</button>`;
        } else {
            opsHtml =
                `<button class="btn btn-xs btn-admin" onclick="toggleWorkerDrain('${safeNid}', false)">${t('恢复上线接单', 'Resume Online')}</button>`;
        }

        return `<tr>
            <td>
                <strong class="mono cyan-text">${safeNid}</strong>
                <div class="muted" style="font-size:11px;">${escapeHtml(n.region)} (${escapeHtml(n.zone)}) · v${escapeHtml(n.binary_version)}</div>
            </td>
            <td class="mono muted">${escapeHtml(n.listen_addr)}</td>
            <td>${workerStatusBadge(n.status)}</td>
            <td class="num mono">epoch #${n.lease_epoch}</td>
            <td>${formatVenueRttBadges(n.venue_latencies)}</td>
            <td class="num mono">${n.cpu_usage_pct}% / ${n.memory_mb}MB / ${n.worker_shards}sh</td>
            <td class="num mono">$${fmtNum(n.risk_quota?.allocated_exposure_quota_usd || 0, 0)}</td>
            <td><span class="tag tag-cyan">${(n.assigned_instance_ids || []).length} ${t('个策略', 'strats')}</span></td>
            <td class="num ${pnl >= 0 ? 'pos' : 'neg'}"><strong>${n.fills_total}</strong> / ${pnl >= 0 ? '+' : ''}$${fmtNum(pnl, 2)}</td>
            <td><div style="display:flex;gap:6px;flex-wrap:wrap;">${opsHtml}</div></td>
        </tr>`;
    }).join('') || `<tr><td colspan="10" class="muted">${t('暂无已注册的 arb-worker 执行节点', 'No arb-worker execution nodes registered yet')}</td></tr>`);

    // Preserve active dropdown selection while operator is interacting with placement controls
    const assignBody = document.getElementById('adm-fleet-assign-tbody');
    const editingAssign = assignBody && assignBody.contains(document.activeElement);
    if (!editingAssign) {
        const nodes = fl.nodes || [];
        setHtml('adm-fleet-assign-tbody', (fl.assignments || []).map(a => {
            const curNode = a.assigned_node_id
                ? `<span class="tag tag-positive mono">${a.assigned_node_id}</span>`
                : `<span class="tag tag-warning">${t('等待在线节点', 'Pending Worker')}</span>`;
            const selectedTarget = a.pinned_node_id || a.assigned_node_id || (nodes[0]?.node_id || '');
            const nodeOptions = nodes.map(n => {
                const stMark = n.status === 'online' ? '' : ` [${n.status.toUpperCase()}]`;
                return `<option value="${n.node_id}" ${n.node_id === selectedTarget ? 'selected' : ''}>${n.node_id} (${n.region})${stMark}</option>`;
            }).join('');

            return `<tr>
                <td>
                    <strong>${localizeName(a.strategy_name)}</strong>
                    <div class="muted" style="font-size:11px;">${stageLabel(a.stage_key)} · ${(a.symbols || []).join(', ')}</div>
                </td>
                <td><span class="tag tag-cyan mono">${String(a.primary_venue_affinity).toUpperCase()}</span></td>
                <td>${curNode}</td>
                <td class="num mono cyan-text"><strong>epoch #${a.lease_epoch}</strong></td>
                <td>
                    <select id="sel-pol-${a.instance_id}" class="role-select" onchange="onPlacementPolicyChange('${a.instance_id}')">
                        <option value="latency_affinity" ${a.placement_policy === 'latency_affinity' ? 'selected' : ''}>${t('按交易所最低延迟自动亲和', 'Auto: Lowest Exchange RTT')}</option>
                        <option value="least_loaded" ${a.placement_policy === 'least_loaded' ? 'selected' : ''}>${t('按节点最低负载自动均衡', 'Auto: Least-Loaded Worker')}</option>
                        <option value="manual_pin" ${a.placement_policy === 'manual_pin' ? 'selected' : ''}>${t('手动固定到指定执行节点', 'Manual: Pin to Specific Node')}</option>
                    </select>
                </td>
                <td>
                    <select id="sel-node-${a.instance_id}" class="role-select" ${a.placement_policy !== 'manual_pin' ? 'disabled' : ''}>
                        ${nodeOptions}
                    </select>
                </td>
                <td>
                    <button type="button" class="btn btn-xs btn-tinted" onclick="applyStrategyPlacement('${a.instance_id}')">${t('应用调度 / 热迁移', 'Apply / Migrate')}</button>
                </td>
            </tr>`;
        }).join(''));
    }

    setHtml('adm-fleet-failovers-tbody', renderFailoverRows(fl.recent_failovers));
}

function onPlacementPolicyChange(instanceId) {
    const polSel = document.getElementById(`sel-pol-${instanceId}`);
    const nodeSel = document.getElementById(`sel-node-${instanceId}`);
    if (polSel && nodeSel) {
        nodeSel.disabled = polSel.value !== 'manual_pin';
    }
}

async function applyStrategyPlacement(instanceId) {
    try {
        const placement_policy = document.getElementById(`sel-pol-${instanceId}`)?.value || 'latency_affinity';
        const targetVal = document.getElementById(`sel-node-${instanceId}`)?.value || null;
        const payload = {
            instance_id: instanceId,
            placement_policy,
            target_node_id: placement_policy === 'manual_pin' ? targetVal : null
        };
        const r = await apiFetch('/api/admin/fleet/assign', {
            method: 'POST',
            body: JSON.stringify(payload)
        });
        if (document.activeElement && typeof document.activeElement.blur === 'function') {
            document.activeElement.blur();
        }
        if (latestState && r.fleet) latestState.fleet = r.fleet;
        renderAdminFleetView(r.fleet);
        showToast(t(
            `调度生效：策略已热迁移至节点 ${r.lease.assigned_node_id || '待定'}（新租约 epoch #${r.lease.lease_epoch}）`,
            `Scheduled: Strategy migrated to ${r.lease.assigned_node_id || 'pending'} (Fencing epoch #${r.lease.lease_epoch})`
        ));
    } catch (e) { showToast(e.message, true); }
}

async function toggleWorkerDrain(nodeId, drain) {
    try {
        const r = await apiFetch(`/api/admin/fleet/nodes/${encodeURIComponent(nodeId)}/drain`, {
            method: 'POST',
            body: JSON.stringify({ drain })
        });
        if (latestState && r.fleet) latestState.fleet = r.fleet;
        renderAdminFleetView(r.fleet);
        const migratedCount = (r.migrated_events || []).length;
        showToast(drain
            ? t(`节点 ${nodeId} 已进入优雅排空，${migratedCount} 个策略已零中断迁移至健康节点`, `Node ${nodeId} draining — migrated ${migratedCount} strategies seamlessly`)
            : t(`节点 ${nodeId} 已恢复上线接单并参与自动亲和调度`, `Node ${nodeId} resumed ONLINE and rejoined fleet scheduling`));
    } catch (e) { showToast(e.message, true); }
}

async function triggerNodeFailoverDrill(nodeId) {
    try {
        const r = await apiFetch(`/api/admin/fleet/nodes/${encodeURIComponent(nodeId)}/failover-drill`, {
            method: 'POST'
        });
        if (latestState && r.fleet) latestState.fleet = r.fleet;
        renderAdminFleetView(r.fleet);
        const migratedCount = (r.migrated_events || []).length;
        showToast(t(
            `宕机防脑裂演练完成：已吊销 ${nodeId} 旧租约并递增 Epoch，${migratedCount} 个策略自动漂移至存活节点！`,
            `Crash failover drill passed: fenced stale epoch on ${nodeId} and migrated ${migratedCount} strategies to surviving workers!`
        ));
    } catch (e) { showToast(e.message, true); }
}

async function saveFleetFailoverPolicy() {
    try {
        const auto_failover_enabled = Boolean(document.getElementById('chk-auto-failover')?.checked);
        const lease_ttl_ms = latestState?.fleet?.lease_ttl_ms || 10000;
        const heartbeat_timeout_ms = latestState?.fleet?.heartbeat_timeout_ms || 6000;
        const r = await apiFetch('/api/admin/fleet/policy', {
            method: 'PUT',
            body: JSON.stringify({ auto_failover_enabled, lease_ttl_ms, heartbeat_timeout_ms })
        });
        if (latestState && r.fleet) latestState.fleet = r.fleet;
        renderAdminFleetView(r.fleet);
        showToast(auto_failover_enabled
            ? t('已开启节点失联自动故障漂移与防脑裂租约锁', 'Enabled dead-node auto-failover & split-brain lease fencing')
            : t('已暂停节点失联自动漂移（保留当前固定绑定）', 'Paused dead-node auto-failover'));
    } catch (e) { showToast(e.message, true); }
}


const WS_BG_HIBERNATE_DELAY_MS = 10000;
let wsPausedByVisibility = false;
let wsVisibilityHibernateTimer = null;

/**
 * 标签页切入后台超过 10 秒时自动挂起 WebSocket 推送实现零后台带宽消耗，切回前台时毫秒级无缝恢复并拉取最新快照。
 */
function handleAdminVisibilityChange() {
    if (document.hidden) {
        if (wsVisibilityHibernateTimer) clearTimeout(wsVisibilityHibernateTimer);
        wsVisibilityHibernateTimer = setTimeout(() => {
            wsVisibilityHibernateTimer = null;
            if (!document.hidden || !sessionToken) return;
            wsPausedByVisibility = true;
            if (wsReconnectTimer) {
                clearTimeout(wsReconnectTimer);
                wsReconnectTimer = null;
            }
            if (activeWs) {
                const closing = activeWs;
                activeWs = null;
                wsConnected = false;
                try { closing.close(); } catch (_) {}
            }
            updateWsBadgeText();
        }, WS_BG_HIBERNATE_DELAY_MS);
    } else {
        if (wsVisibilityHibernateTimer) {
            clearTimeout(wsVisibilityHibernateTimer);
            wsVisibilityHibernateTimer = null;
        }
        if (wsPausedByVisibility) {
            wsPausedByVisibility = false;
            updateWsBadgeText();
            if (sessionToken && !activeWs) {
                connectWebSocket();
            }
        }
    }
}

/**
 * 先通过 Bearer 鉴权头换取 30 秒单次核销的临时票据再建立 WebSocket 连接，避免在 URL 查询串暴露长效会话令牌。
 * @returns {Promise<void>}
 */
async function connectWebSocket() {
    if (wsReconnectTimer) {
        clearTimeout(wsReconnectTimer);
        wsReconnectTimer = null;
    }
    if (!sessionToken || wsPausedByVisibility) return;
    let queryAuth = `token=${encodeURIComponent(sessionToken)}`;
    try {
        const tktRes = await apiFetch('/api/auth/ws-ticket', { method: 'POST' });
        if (tktRes && tktRes.ticket) {
            queryAuth = `ticket=${encodeURIComponent(tktRes.ticket)}`;
        }
    } catch (_) {
        // 滚动升级期间若旧后端尚未提供 ws-ticket 接口则平滑回退
    }
    if (!sessionToken) return;
    const viewParam = `view=${encodeURIComponent(currentView)}`;
    const wsUrl = `${adminApiOrigin.replace(/^http/i, 'ws')}/ws?${queryAuth}&${viewParam}`;
    let ws;
    try {
        ws = new WebSocket(wsUrl);
    } catch (_) {
        wsReconnectTimer = setTimeout(connectWebSocket, 1500);
        return;
    }
    activeWs = ws;

    ws.onopen = () => {
        wsConnected = true;
        updateWsBadgeText();
        sendWsViewSubscription(currentView);
    };
    ws.onmessage = ev => {
        scheduleWsRawUpdate(ev.data);
    };
    ws.onclose = () => {
        if (activeWs === ws) activeWs = null;
        wsConnected = false;
        updateWsBadgeText();
        if (sessionToken && !wsPausedByVisibility) {
            wsReconnectTimer = setTimeout(connectWebSocket, 1500);
        }
    };
}

async function loadInitialAdminState() {
    const init = await apiFetch('/api/state');
    lastWsRenderMs = performance.now();
    renderDashboard(init, true);
    connectWebSocket();
    refreshAdminExtras();
}

async function bootstrapAuthenticatedSession() {
    if (!sessionToken) {
        showLoginGate();
        return;
    }
    try {
        const me = await apiFetch('/api/auth/me');
        if (!me.authenticated || !me.permissions?.can_access_admin) {
            sessionToken = '';
            localStorage.removeItem(SESSION_STORAGE_KEY);
            showLoginGate();
            return;
        }
        enterAuthenticatedShell({
            session_id: me.session_id,
            username: me.username,
            display_name: me.display_name,
            role: me.role
        }, me.permissions);
        await loadInitialAdminState();
    } catch (_) {
        sessionToken = '';
        localStorage.removeItem(SESSION_STORAGE_KEY);
        showLoginGate();
    }
}

window.addEventListener('DOMContentLoaded', async () => {
    // 支持点击遮罩空白处及按 Escape 键快速退出模态 Sheet 与窄屏抽屉导航
    document.querySelectorAll('.modal-backdrop').forEach(backdrop => {
        backdrop.addEventListener('click', e => {
            if (e.target === backdrop) backdrop.classList.remove('open');
        });
    });
    document.addEventListener('click', e => {
        document.querySelectorAll('.topbar-menu[open]').forEach(menu => {
            if (!menu.contains(e.target)) menu.removeAttribute('open');
        });
    });
    document.addEventListener('keydown', e => {
        if (e.key === 'Escape') {
            document.querySelectorAll('.modal-backdrop.open').forEach(m => m.classList.remove('open'));
            closeTopbarMenus();
            closeMobileSidebar();
        }
    });

    window.addEventListener('popstate', navigateStrategyHistory);
    document.addEventListener('visibilitychange', handleAdminVisibilityChange);

    updateApiOriginBadge();
    applyAppearance();
    applyLanguage();
    await bootstrapAuthenticatedSession();
});
