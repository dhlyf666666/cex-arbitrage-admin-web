# ArbitrageOS 独立系统管理后台前端 (`cex-arbitrage-admin-web`)

**[English](./README.md)** | **简体中文**

**ArbitrageOS 五仓库商业级量化套利套件**中的 **独立企业级系统管理与分布式节点调度后台前端仓库**（默认监听 `:3000`，对接后端 [`arb-admin-api (:8080)`](https://github.com/dhlyf666666/cex-arbitrage-system)）。

本仓库在物理代码层与只读实时观测台完全隔离：**零观测端视图、零门户切换开关、零客户端模拟角色下拉框**，仅限通过服务端密码学认证的管理员、风控总监与授权交易员访问。

---

## ArbitrageOS 五大物理独立 Git 仓库全景

| 独立仓库 | 服务职责 | 默认端口 | 部署安全分区 |
|----------|---------|---------|-------------|
| **[`cex-arbitrage-system`](https://github.com/dhlyf666666/cex-arbitrage-system)** | Rust 核心量化引擎与 **`arb-admin-api`** 管控调度后端 | `:8080` | 内网核心管控区 |
| **[`cex-arbitrage-worker`](https://github.com/dhlyf666666/cex-arbitrage-worker)** | 跨机房纯血无头高频执行节点 (**`arb-worker`**) | `:9091+` | 交易所就近机房 (东京/香港/新加坡) |
| **[`cex-arbitrage-desk-api`](https://github.com/dhlyf666666/cex-arbitrage-desk-api)** | 物理只读脱敏观测后端 (**`arb-desk-api`**，零策略/密钥代码) | `:8081` | 办公 / 审计隔离区 (DMZ) |
| **[`cex-arbitrage-admin-web`](https://github.com/dhlyf666666/cex-arbitrage-admin-web)** *(本仓库)* | **独立系统管理后台前端** | `:3000` | 内网核心管控区 |
| **[`cex-arbitrage-desk-web`](https://github.com/dhlyf666666/cex-arbitrage-desk-web)** | **独立只读实时观测台前端** | `:3001` | 办公 / 审计隔离区 (DMZ) |

---

## 核心特性

- **强制企业级登录认证门禁**：对接 `arb-admin-api` 的加盐 `10,000` 轮 `PBKDF2-HMAC-SHA256` 账号体系；**只读观察员 (`Viewer` / `auditor`) 在协议层直接拒绝登录 (`HTTP 403`)**。
- **服务端权限驱动的动态 UI 锁定**：根据登录会话返回的真实角色（`SuperAdmin` / `RiskOfficer` / `QuantOperator`）自动锁定越权按钮与风控红线输入框，全量 REST 与 `/ws?token=...` 均携带 Bearer 会话令牌。
- **6 大一级分组 · 15 个标准企业后台页面**（Apple HIG 浅色/深色主题 + 中英双语实时切换）：
  - 交易所多子账户与 `AES-256-GCM` 密钥金库、4 档行情深度 (`BBO` / `5档` / `20档` / `50档`) 与自动省流分片、币种精度与充提维护开关
  - 精细化币对 × 账户 × 深度路由矩阵、6 大套利策略灰度生命周期与通俗策略详解、网络延迟历史回测
  - 跨所资金调拨（在途净值保护防误触止损）、100% 现货底仓永续合约保值对冲
  - 双层风控限额与风控总监最高红线、飞书 / Telegram / Slack 机器人告警
  - **分布式 `arb-worker` 节点集群亲和调度中心**（最低交易所 RTT 自动亲和 / 最低负载 / 手动指定机器热迁移、优雅排空维护、防脑裂宕机演练）
  - **系统账号增删改、重置密码与在线会话实时强踢下线**
  - **云端关系型数据库持久化（默认 `PostgreSQL`，支持 `MySQL / TiDB Cloud Serverless` 与本地 `SQLite` 兜底）**：支持一键探测 TLS 连通性与 RTT 延迟、免重启在线热切换及 9 张核心治理与加密金库表自动同步。

## 界面预览

![套利币对路由规则矩阵](./docs/assets/admin-routing-rules.png)
![4档行情深度与连接分片](./docs/assets/admin-ws-subscriptions.png)
![套利策略管理与通俗策略详解](./docs/assets/admin-strategy-guide.png)

---

## 快速启动

```bash
git clone https://github.com/dhlyf666666/cex-arbitrage-admin-web.git
cd cex-arbitrage-admin-web

# 运行自动化语法与物理隔离安全校验
npm test

# 启动独立管理后台前端 (:3000 -> 对接 arb-admin-api :8080)
ARB_ADMIN_WEB_PORT=3000 ARB_ADMIN_API_URL="http://127.0.0.1:8080" npm start
```

### Nginx 容器化独立部署

```bash
docker build -t cex-arbitrage-admin-web .
docker run -d -p 3000:3000 --name arb-admin-web cex-arbitrage-admin-web
```

---

## 赞助与开源协议

- **TRON (TRC20) 赞助地址**：`TAyjKbXhFkoiX3LfXjXXyiYJvs6tsq9uzu`
- 基于 [MIT License](./LICENSE) 开源发布。
