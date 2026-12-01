# Aten 量化能力与实时行情终端升级说明

本次升级在不改动原有生产策略 `AtenMomentum`（[research.py](../user_data/strategies/research.py)）与 Freqtrade 官方镜像架构的前提下，结合加密货币量化经典论文与开源框架实践，补齐了**实时行情与交互式涨跌图表**、**论文级多策略研究库**与**增强回测评估指标**。

## 1. Web 量化终端升级

- **免强制登录的混合架构**：未启动/未登录 Freqtrade 机器人时，打开网站直接进入「实时行情」「实时 K 线」「量化实验室」；需要管理实盘/模拟盘持仓与启停机器人时，可随时登录 Freqtrade 控制台。
- **实时行情大厅（`#/market`）**：
  - 直连币安现货与 U 本位永续合约公开接口，通过 WebSocket (`!miniTicker@arr`) 实时推送秒级价格跳动。
  - 顶部聚合 BTC 200 日均线牛熊总开关、全市场涨跌广度、24h 成交额与异动计数。
  - 内置高波动/极端资金费率异动标签（如单日涨跌 ≥ 35%、振幅 ≥ 45% 或资金费率绝对值 ≥ 0.1%），快速识别高风险妖币。
- **专业交互式实时 K 线涨跌图（`#/chart`）**：
  - 支持币安**现货 / 永续全币种搜索**（不局限于白名单 10 币），支持 `1m / 5m / 15m / 1h / 4h / 1d / 1w` 多周期切换。
  - 基于 `lightweight-charts` v5 多窗格渲染 + Binance `@kline` WebSocket 增量实时更新（断线自动降级为轮询），内置十字光标实时 OHLCV 读数栏。
  - 可交互叠加主图指标（`EMA20`、`EMA50`、`EMA200`、布林带 `BOLL(20,2)`、`ATR 追踪止损轨`）与副图（`成交量`、`MACD`、`RSI(14)`），并实时计算当前币种的 `AtenMomentum` 日线体检结果与高风险警示。
  - 保留「机器人策略复盘」标签页，登录后仍可在 K 线上查看实际开平仓箭头与平仓圆点。
- **量化实验室（`#/quant`）**：
  - 交互式波动率风险平价 & ATR 止损计算器：接入币安实时日线计算 30 日年化波动率、建议仓位、币安最小下单额校验、2.5×ATR 动态止损价与 -15% 灾难止损价。
  - 核心 10 币多周期（14d / 30d / 60d）动量横截面对比柱状图。

## 2. 论文驱动策略研究库（`user_data/strategies/aten_pro.py`）

| 策略 | 学术/开源参考 | 核心机制 |
|---|---|---|
| `AtenMultiFactor` | Moskowitz TSMOM · Liu-Tsyvinski (JF 2022) · Barroso & Santa-Clara (2015) | 14/30/60 日加权复合动量 + 相对 BTC 强度过滤 + 双层牛熊状态机（强牛满配/弱牛半仓）+ 浮盈后 3×ATR Chandelier 动态追踪止损 |
| `AtenFundingCarryGuard` | Perpetual Carry & Liquidation Crowding Literature | 在多因子框架上增加年化波动 > 160%、14 日暴涨 > 100%、单日振幅 > 22% 熔断，高波动非线性减仓 |
| `AtenMeanReversion` | Short-Term Reversal & Liquidity Provision | 4h 周期布林下轨 + RSI(14) < 28 + 放量止跌入场，回归中轨或 72h 超时退出，2×ATR 硬止损 |

> 生产实盘切换任何新策略前，仍须按 [strategy-research.md](strategy-research.md) 执行训练期 + 样本外逐日盯市回测（`scripts/bt-export.sh`）并先经模拟盘验证。

## 3. 代理与安全配置变更

- 本地开发 [web/vite.config.ts](../web/vite.config.ts) 与生产 [deploy/nginx/aten.conf](../deploy/nginx/aten.conf) 新增 `/bn-spot/` 与 `/bn-fapi/` 公开行情只读反代（生产 Nginx 限制仅 `GET`/`HEAD`），并更新 CSP 允许直连币安行情 WebSocket。
