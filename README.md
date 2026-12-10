# ArbitrageOS Admin Console Web (`cex-arbitrage-admin-web`)

**English** | **[简体中文](./README.zh-CN.md)**

Standalone **Enterprise System Administration & Distributed Worker Fleet Scheduling Web Console** (`:3000`) for the **ArbitrageOS Multi-Repository Quantitative Suite**.

Physically separated into its own frontend repository so internal governance code, `AES-256-GCM` vault forms, risk-ceiling controls, and worker scheduling UI are completely isolated from both the Rust core engine and the DMZ Read-Only Observation Desk.

---

## ArbitrageOS 5-Repository Commercial Suite

| Repository | Role | Default Port | Security Zone |
|------------|------|--------------|---------------|
| **[`cex-arbitrage-system`](https://github.com/dhlyf666666/cex-arbitrage-system)** | Core Rust Quant Engine & **`arb-admin-api`** Control-Plane | `:8080` | Private Control Network |
| **[`cex-arbitrage-worker`](https://github.com/dhlyf666666/cex-arbitrage-worker)** | Autonomous Headless Execution Node (**`arb-worker`**) | `:9091+` | Regional Exchange Colocation |
| **[`cex-arbitrage-desk-api`](https://github.com/dhlyf666666/cex-arbitrage-desk-api)** | Physically Isolated Read-Only **`arb-desk-api`** | `:8081` | Observer / Audit DMZ |
| **[`cex-arbitrage-admin-web`](https://github.com/dhlyf666666/cex-arbitrage-admin-web)** *(This Repo)* | Standalone **Admin Console Web** | `:3000` | Private Control Network |
| **[`cex-arbitrage-desk-web`](https://github.com/dhlyf666666/cex-arbitrage-desk-web)** | Standalone Read-Only **Observation Desk Web** | `:3001` | Observer / Audit DMZ |

---

## Core Enterprise Capabilities

- **Mandatory Cryptographic Session Login Gate**: Authenticates against `arb-admin-api (:8080)` (`POST /api/auth/login`) using salted `10,000`-round `PBKDF2-HMAC-SHA256` credentials. **`Viewer` (`auditor`) accounts are strictly rejected (`HTTP 403 Forbidden`)** from entering this console.
- **Dynamic Server-Driven RBAC UI Locks**: Automatically locks controls above the signed-in operator's clearance (`SuperAdmin`, `RiskOfficer`, `QuantOperator`) while enforcing server-side Bearer validation on every REST & `/ws?token=...` frame.
- **15 Standard 2-Level Enterprise Governance Modules** (Apple HIG Light/Dark + `EN / 中文` Bilingual):
  - Exchange Accounts & `AES-256-GCM` Vault (`Binance`, `OKX`, `Bybit`, `AstralX OpenAPI V10`), 4-Tier Market Depth (`BBO` / `L2-5` / `L2-20` / `L2-50`) & WS Sharding, Precision & Wallet Health Catalog
  - Granular Pair × Account × Depth Routing Matrix, 6-Archetype Strategy Canary Lifecycle, Latency Backtester
  - Cross-Exchange Treasury Transfers (In-Flight Protected NAV), 100% Spot Inventory Perp Hedge
  - 2-Tier Risk Limits & Master Ceilings, Feishu / Telegram / Slack Webhooks
  - **Distributed `arb-worker` Fleet Placement Scheduler** (`LatencyAffinity` / `LeastLoaded` / `ManualPin`, Graceful Drain & Split-Brain Failover Drills)
  - **Operator Account CRUD, Password Reset & Real-Time Active Session Revocation (`[Force Sign-Out]`)**
  - **Cloud Database Persistence (`PostgreSQL` Default + `MySQL / TiDB Serverless` + `SQLite` Fallback)**: 1-click TLS connection RTT probing and zero-downtime live hot-switching with automatic 9-table schema & `AES-256-GCM` vault replication.

## Screenshots

![Trading Pair Routing Matrix](./docs/assets/en/admin-routing-rules.png)
![4-Tier Market Depth & WS Sharding](./docs/assets/en/admin-ws-subscriptions.png)
![Strategy Lifecycle & Plain-Language Guide](./docs/assets/en/admin-strategy-guide.png)

---

## Quickstart

```bash
git clone https://github.com/dhlyf666666/cex-arbitrage-admin-web.git
cd cex-arbitrage-admin-web

# Run automated physical-isolation & syntax checks
npm test

# Start standalone Admin Console Web on :3000 -> arb-admin-api :8080
ARB_ADMIN_WEB_PORT=3000 ARB_ADMIN_API_URL="http://127.0.0.1:8080" npm start
```

### Container Deployment (Nginx)

```bash
docker build -t cex-arbitrage-admin-web .
docker run -d -p 3000:3000 --name arb-admin-web cex-arbitrage-admin-web
```

---

## Sponsor & License

- **TRON (TRC20) Sponsor**: `TAyjKbXhFkoiX3LfXjXXyiYJvs6tsq9uzu`
- Released under the [MIT License](./LICENSE).
