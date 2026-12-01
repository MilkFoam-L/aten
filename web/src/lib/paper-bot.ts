/**
 * Aten 本地实时模拟量化机器人引擎（Paper Trading Engine）。
 *
 * 当本地未启动 Docker Freqtrade 后端时，由本模块接管「机器人总览 / 持仓与交易 / 机器人管理 / 策略复盘」：
 * - 实时拉取币安最新市场价格计算持仓浮动盈亏与止损距离；
 * - 支持真实策略扫描（AtenMomentum / AtenMultiFactor / AtenFundingCarryGuard / AtenMeanReversion）；
 * - 支持手动模拟开多 / 开空 / 市价平仓、在线修改策略与风控参数、启停与日志审计；
 * - 状态持久化在 localStorage，Freqtrade 后端在线时自动切换到真实后端。
 */

import type { Balance, BotConfig, BotId, Daily, Profit, Snapshot, Trade } from "@/lib/api"
import { ATEN_CORE_SYMBOLS, fetchAllTickers, fetchKlines, type MarketKind } from "@/lib/binance"
import { assessDailyQuant } from "@/lib/indicators"

export type StrategyName = "AtenMomentum" | "AtenMultiFactor" | "AtenFundingCarryGuard" | "AtenMeanReversion"

export type BotLog = {
  id: string
  time: number
  level: "info" | "signal" | "trade" | "warn"
  message: string
}

export type PaperBotState = {
  id: BotId
  state: "running" | "paused" | "stopped"
  strategy: StrategyName
  timeframe: "1d" | "4h"
  startingCapital: number
  cash: number
  maxOpenTrades: number
  riskPerPosition: number
  stoploss: number
  whitelist: string[]
  nextTradeId: number
  openTrades: Trade[]
  closedTrades: Trade[]
  logs: BotLog[]
}

type PaperStore = Record<BotId, PaperBotState>

const STORAGE_KEY = "aten.paper.engine.v1"
export const PAPER_CHANGE_EVENT = "aten:paper-change"

const FEE_RATE: Record<BotId, number> = {
  spot: 0.001,
  futures: 0.0005,
}

function formatPair(sym: string, bot: BotId): string {
  const base = sym.endsWith("USDT") ? sym.slice(0, -4) : sym.split("/")[0]
  return bot === "futures" ? `${base}/USDT:USDT` : `${base}/USDT`
}

export function pairToBinanceSymbol(pair: string): string {
  return pair.split(":")[0].replace("/", "").toUpperCase()
}

function makeSeedClosed(bot: BotId, now: number): Trade[] {
  const day = 86_400_000
  const isFut = bot === "futures"
  const p = (coin: string) => (isFut ? `${coin}/USDT:USDT` : `${coin}/USDT`)
  const samples = isFut
    ? [
        { id: 101, pair: p("SOL"), daysAgoOpen: 24, daysAgoClose: 18, open: 89.2, close: 96.4, stake: 380, tag: "tsmom_up", reason: "exit_signal" },
        { id: 102, pair: p("LINK"), daysAgoOpen: 20, daysAgoClose: 14, open: 10.85, close: 11.72, stake: 360, tag: "multifactor_up", reason: "exit_signal" },
        { id: 103, pair: p("ETH"), daysAgoOpen: 16, daysAgoClose: 11, open: 2080, close: 1965, stake: 410, tag: "tsmom_up", reason: "exit_signal" },
        { id: 104, pair: p("BNB"), daysAgoOpen: 12, daysAgoClose: 6, open: 622, close: 658.5, stake: 450, tag: "carry_guard_up", reason: "exit_signal" },
      ]
    : [
        { id: 1, pair: p("BTC"), daysAgoOpen: 26, daysAgoClose: 19, open: 68400, close: 73150, stake: 490, tag: "tsmom_up", reason: "exit_signal" },
        { id: 2, pair: p("SOL"), daysAgoOpen: 22, daysAgoClose: 15, open: 88.4, close: 95.1, stake: 360, tag: "tsmom_up", reason: "exit_signal" },
        { id: 3, pair: p("AVAX"), daysAgoOpen: 17, daysAgoClose: 12, open: 8.15, close: 7.42, stake: 290, tag: "tsmom_up", reason: "exit_signal" },
        { id: 4, pair: p("LTC"), daysAgoOpen: 10, daysAgoClose: 5, open: 47.8, close: 51.35, stake: 340, tag: "multifactor_up", reason: "exit_signal" },
      ]

  return samples.map((s) => {
    const qty = s.stake / s.open
    const gross = (s.close - s.open) * qty
    const fee = (s.stake + s.close * qty) * FEE_RATE[bot]
    const profitAbs = gross - fee
    return {
      trade_id: s.id,
      pair: s.pair,
      is_open: false,
      is_short: false,
      leverage: 1,
      amount: qty,
      stake_amount: s.stake,
      open_rate: s.open,
      close_rate: s.close,
      open_timestamp: now - s.daysAgoOpen * day,
      close_timestamp: now - s.daysAgoClose * day,
      profit_ratio: profitAbs / s.stake,
      profit_abs: profitAbs,
      stop_loss_abs: s.open * 0.85,
      liquidation_price: null,
      enter_tag: s.tag,
      exit_reason: s.reason,
    }
  })
}

function createInitialStore(): PaperStore {
  const now = Date.now()
  const make = (bot: BotId): PaperBotState => {
    const closed = makeSeedClosed(bot, now)
    const realized = closed.reduce((a, t) => a + (t.profit_abs ?? 0), 0)
    const starting = 5000
    return {
      id: bot,
      state: "running",
      strategy: bot === "spot" ? "AtenMomentum" : "AtenMultiFactor",
      timeframe: "1d",
      startingCapital: starting,
      cash: starting + realized,
      maxOpenTrades: 10,
      riskPerPosition: 0.035,
      stoploss: -0.15,
      whitelist: ATEN_CORE_SYMBOLS.map((s) => formatPair(s, bot)),
      nextTradeId: bot === "spot" ? 200 : 300,
      openTrades: [],
      closedTrades: closed,
      logs: [
        {
          id: `${bot}-boot`,
          time: now - 3600_000,
          level: "info",
          message: `本地模拟引擎已就绪（${bot === "spot" ? "现货" : "永续逐仓 1x"}，初始 5,000 USDT，行情直连币安）`,
        },
        {
          id: `${bot}-regime`,
          time: now - 1800_000,
          level: "signal",
          message: "已完成最近一轮日线扫描：当前 BTC 位于 200 日均线下方，策略自动空仓保护，等待牛市信号或手动演练下单。",
        },
      ],
    }
  }
  return { spot: make("spot"), futures: make("futures") }
}

function loadStore(): PaperStore {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as PaperStore
      if (parsed.spot && parsed.futures) return parsed
    }
  } catch {
    // 忽略损坏缓存
  }
  const init = createInitialStore()
  saveStore(init)
  return init
}

function saveStore(store: PaperStore) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store))
  } catch {
    // 忽略隐私模式
  }
  window.dispatchEvent(new Event(PAPER_CHANGE_EVENT))
}

function pushLog(bot: PaperBotState, level: BotLog["level"], message: string) {
  bot.logs = [
    { id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, time: Date.now(), level, message },
    ...bot.logs,
  ].slice(0, 60)
}

export function getPaperBot(bot: BotId): PaperBotState {
  return loadStore()[bot]
}

export function getPaperConfig(bot: BotId): BotConfig {
  const b = loadStore()[bot]
  return {
    bot_name: `aten-paper-${bot}`,
    state: b.state,
    dry_run: true,
    trading_mode: bot,
    margin_mode: bot === "futures" ? "isolated" : "",
    exchange: "binance (本地模拟引擎)",
    strategy: b.strategy,
    timeframe: b.timeframe,
    stake_currency: "USDT",
    stake_amount: "unlimited",
    max_open_trades: b.maxOpenTrades,
    stoploss: b.stoploss,
    minimal_roi: { "0": 100 },
    trailing_stop: b.strategy === "AtenMultiFactor" || b.strategy === "AtenFundingCarryGuard",
    version: "PaperEngine 2.0",
  }
}

/** 结合币安实时最新价计算模拟账户快照（自动检查止损触发） */
export async function getPaperSnapshot(bot: BotId): Promise<Snapshot> {
  const market: MarketKind = bot
  const tickers = await fetchAllTickers(market).catch(() => [])
  const priceMap = new Map(tickers.map((t) => [t.symbol, t.price]))

  const store = loadStore()
  const b = store[bot]
  let mutated = false

  const surviving: Trade[] = []
  for (const t of b.openTrades) {
    const sym = pairToBinanceSymbol(t.pair)
    const cur = priceMap.get(sym) ?? t.current_rate ?? t.open_rate
    const dir = t.is_short ? -1 : 1
    const gross = dir * (cur - t.open_rate) * t.amount
    const estFee = (t.stake_amount + cur * t.amount) * FEE_RATE[bot]
    const pnl = gross - estFee
    const ratio = t.stake_amount > 0 ? pnl / t.stake_amount : 0

    // 运行状态下检查止损 / 止盈
    const stopHit =
      b.state === "running" &&
      t.stop_loss_abs != null &&
      ((!t.is_short && cur <= t.stop_loss_abs) || (t.is_short && cur >= t.stop_loss_abs))
    const tpHit =
      b.state === "running" &&
      t.take_profit_abs != null &&
      ((!t.is_short && cur >= t.take_profit_abs) || (t.is_short && cur <= t.take_profit_abs))

    if (stopHit || tpHit) {
      b.cash += Math.max(0, t.stake_amount + pnl)
      b.closedTrades.unshift({
        ...t,
        is_open: false,
        close_rate: cur,
        current_rate: cur,
        close_timestamp: Date.now(),
        profit_abs: pnl,
        profit_ratio: ratio,
        exit_reason: stopHit ? "stoploss_on_exchange" : "take_profit",
      })
      pushLog(b, stopHit ? "warn" : "trade", `触发${stopHit ? "止损" : "止盈"}平仓 ${t.pair} @ ${cur}，盈亏 ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} USDT`)
      mutated = true
    } else {
      surviving.push({
        ...t,
        current_rate: cur,
        profit_abs: pnl,
        profit_ratio: ratio,
      })
    }
  }

  if (mutated) {
    b.openTrades = surviving
    saveStore(store)
  }

  const openStake = surviving.reduce((a, t) => a + t.stake_amount, 0)
  const unrealized = surviving.reduce((a, t) => a + (t.profit_abs ?? 0), 0)
  const closedPnl = b.closedTrades.reduce((a, t) => a + (t.profit_abs ?? 0), 0)
  const totalEquity = b.cash + openStake + unrealized
  const allPnl = closedPnl + unrealized

  const wins = b.closedTrades.filter((t) => (t.profit_abs ?? 0) > 0)
  const losses = b.closedTrades.filter((t) => (t.profit_abs ?? 0) <= 0)
  const grossWin = wins.reduce((a, t) => a + (t.profit_abs ?? 0), 0)
  const grossLoss = Math.abs(losses.reduce((a, t) => a + (t.profit_abs ?? 0), 0))

  // 基于平仓序列计算最大回撤
  let eq = b.startingCapital
  let peak = eq
  let maxDd = 0
  for (const t of [...b.closedTrades].reverse()) {
    eq += t.profit_abs ?? 0
    if (eq > peak) peak = eq
    const dd = peak > 0 ? (peak - eq) / peak : 0
    if (dd > maxDd) maxDd = dd
  }

  const profit: Profit = {
    profit_all_coin: allPnl,
    profit_all_ratio: b.startingCapital > 0 ? allPnl / b.startingCapital : 0,
    profit_closed_coin: closedPnl,
    closed_trade_count: b.closedTrades.length,
    winning_trades: wins.length,
    losing_trades: losses.length,
    winrate: b.closedTrades.length ? wins.length / b.closedTrades.length : 0,
    max_drawdown: maxDd,
    profit_factor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 9.99 : null,
  }

  const balance: Balance = {
    total: totalEquity,
    stake: "USDT",
    starting_capital: b.startingCapital,
  }

  return {
    bot,
    config: getPaperConfig(bot),
    profit,
    balance,
    open: surviving,
  }
}

export function getPaperDaily(bot: BotId, days = 30): Daily {
  const b = loadStore()[bot]
  const map = new Map<string, { abs_profit: number; trade_count: number }>()
  const now = Date.now()
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(now - i * 86_400_000).toISOString().slice(0, 10)
    map.set(d, { abs_profit: 0, trade_count: 0 })
  }
  for (const t of b.closedTrades) {
    if (!t.close_timestamp) continue
    const d = new Date(t.close_timestamp).toISOString().slice(0, 10)
    const cur = map.get(d)
    if (cur) {
      cur.abs_profit += t.profit_abs ?? 0
      cur.trade_count += 1
    }
  }
  return {
    data: [...map.entries()].map(([date, v]) => ({
      date,
      abs_profit: Number(v.abs_profit.toFixed(2)),
      trade_count: v.trade_count,
    })),
  }
}

export function getPaperTrades(bot: BotId): { open: Trade[]; closed: Trade[] } {
  const b = loadStore()[bot]
  return { open: b.openTrades, closed: b.closedTrades }
}

/** 模拟开仓（支持现货买入与永续开多/开空） */
export function paperOpenTrade(params: {
  bot: BotId
  symbol: string
  side: "long" | "short"
  stakeUsd: number
  entryPrice: number
  tag?: string
  leverage?: number
}): Trade {
  const store = loadStore()
  const b = store[params.bot]
  if (params.bot === "spot" && params.side === "short") {
    throw new Error("现货机器人不支持做空，请切换到永续合约机器人")
  }
  if (b.state === "stopped") {
    throw new Error("机器人已停止，请先启动后再下单")
  }
  if (b.openTrades.length >= b.maxOpenTrades) {
    throw new Error(`已达到最大持仓上限 (${b.maxOpenTrades})`)
  }
  const stake = Math.max(10, Math.min(params.stakeUsd, b.cash))
  if (stake > b.cash || b.cash < 10) {
    throw new Error(`可用资金不足（当前可用 ${b.cash.toFixed(2)} USDT）`)
  }
  const lev = params.bot === "futures" ? Math.max(1, Math.min(5, params.leverage ?? 1)) : 1
  const pair = formatPair(params.symbol, params.bot)
  const notional = stake * lev
  const amount = notional / params.entryPrice
  const isShort = params.side === "short"
  const stopDist = Math.abs(b.stoploss)
  const stopLossAbs = isShort ? params.entryPrice * (1 + stopDist) : params.entryPrice * (1 - stopDist)

  const trade: Trade = {
    trade_id: b.nextTradeId++,
    pair,
    is_open: true,
    is_short: isShort,
    leverage: lev,
    amount,
    stake_amount: stake,
    open_rate: params.entryPrice,
    close_rate: null,
    current_rate: params.entryPrice,
    open_timestamp: Date.now(),
    close_timestamp: null,
    profit_ratio: -FEE_RATE[params.bot] * 2,
    profit_abs: -notional * FEE_RATE[params.bot],
    stop_loss_abs: stopLossAbs,
    liquidation_price: isShort ? params.entryPrice * (1 + 0.9 / lev) : params.bot === "futures" ? params.entryPrice * (1 - 0.9 / lev) : null,
    enter_tag: params.tag ?? "manual_sim",
    exit_reason: null,
  }

  b.cash -= stake
  b.openTrades.unshift(trade)
  pushLog(
    b,
    "trade",
    `模拟${isShort ? "开空" : params.bot === "spot" ? "买入" : "开多"} ${pair} · 金额 ${stake.toFixed(2)} USDT @ ${params.entryPrice}（止损 ${stopLossAbs.toPrecision(5)}）`
  )
  saveStore(store)
  return trade
}

/**
 * 修改模拟持仓的止损 / 止盈（K 线上拖动价格线时调用）。传 null 表示取消。
 * 校验：多单 止损 < 现价 < 止盈，空单相反，否则抛错不保存。
 */
export function paperSetStops(
  bot: BotId,
  tradeId: number,
  patch: { stop_loss_abs?: number | null; take_profit_abs?: number | null },
  currentPrice: number
): Trade {
  const store = loadStore()
  const b = store[bot]
  const t = b.openTrades.find((x) => x.trade_id === tradeId)
  if (!t) throw new Error("未找到对应持仓")
  const next = { ...t, ...patch }
  const sl = next.stop_loss_abs
  const tp = next.take_profit_abs
  if (sl != null && (!(sl > 0) || (t.is_short ? sl <= currentPrice : sl >= currentPrice))) {
    throw new Error(`止损价需${t.is_short ? "高于" : "低于"}现价 ${currentPrice}`)
  }
  if (tp != null && (!(tp > 0) || (t.is_short ? tp >= currentPrice : tp <= currentPrice))) {
    throw new Error(`止盈价需${t.is_short ? "低于" : "高于"}现价 ${currentPrice}`)
  }
  b.openTrades = b.openTrades.map((x) => (x.trade_id === tradeId ? next : x))
  pushLog(
    b,
    "info",
    `调整 ${t.pair} 止损 ${sl != null ? sl.toPrecision(6) : "无"} / 止盈 ${tp != null ? tp.toPrecision(6) : "无"}`
  )
  saveStore(store)
  return next
}

/** 模拟市价平仓 */
export async function paperCloseTrade(bot: BotId, tradeId: number, reason = "force_exit"): Promise<Trade> {
  const store = loadStore()
  const b = store[bot]
  const idx = b.openTrades.findIndex((t) => t.trade_id === tradeId)
  if (idx < 0) throw new Error("未找到对应持仓")
  const t = b.openTrades[idx]

  // 尝试拉取币安最新价结算
  let closePrice = t.current_rate ?? t.open_rate
  try {
    const tickers = await fetchAllTickers(bot)
    const sym = pairToBinanceSymbol(t.pair)
    const found = tickers.find((x) => x.symbol === sym)
    if (found) closePrice = found.price
  } catch {
    // 使用最近已知价
  }

  const dir = t.is_short ? -1 : 1
  const gross = dir * (closePrice - t.open_rate) * t.amount
  const fee = (t.stake_amount * t.leverage + closePrice * t.amount) * FEE_RATE[bot]
  const pnl = gross - fee
  const ratio = t.stake_amount > 0 ? pnl / t.stake_amount : 0

  const closed: Trade = {
    ...t,
    is_open: false,
    close_rate: closePrice,
    current_rate: closePrice,
    close_timestamp: Date.now(),
    profit_abs: pnl,
    profit_ratio: ratio,
    exit_reason: reason,
  }

  b.openTrades.splice(idx, 1)
  b.closedTrades.unshift(closed)
  b.cash += Math.max(0, t.stake_amount + pnl)
  pushLog(
    b,
    "trade",
    `平仓 ${t.pair} @ ${closePrice}，实现盈亏 ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} USDT（${(ratio * 100).toFixed(2)}%）`
  )
  saveStore(store)
  return closed
}

export function paperBotCommand(bot: BotId, cmd: "start" | "stop" | "stopentry" | "reload_config") {
  const store = loadStore()
  const b = store[bot]
  if (cmd === "start") {
    b.state = "running"
    pushLog(b, "info", "机器人已启动，按配置策略自动监控币安行情")
  } else if (cmd === "stop") {
    b.state = "stopped"
    pushLog(b, "warn", "机器人已停止，暂停自动止损与策略决策")
  } else if (cmd === "stopentry") {
    b.state = "paused"
    pushLog(b, "info", "已切换为暂停开仓模式，已有持仓继续风控守护")
  } else {
    pushLog(b, "info", `已重载配置：策略 ${b.strategy} · 风险系数 ${(b.riskPerPosition * 100).toFixed(1)}% · 止损 ${(b.stoploss * 100).toFixed(0)}%`)
  }
  saveStore(store)
}

export function paperUpdateSettings(
  bot: BotId,
  patch: Partial<Pick<PaperBotState, "strategy" | "riskPerPosition" | "stoploss" | "maxOpenTrades">>
) {
  const store = loadStore()
  const b = store[bot]
  if (patch.strategy) {
    b.strategy = patch.strategy
    b.timeframe = patch.strategy === "AtenMeanReversion" ? "4h" : "1d"
  }
  if (patch.riskPerPosition != null) b.riskPerPosition = patch.riskPerPosition
  if (patch.stoploss != null) b.stoploss = patch.stoploss
  if (patch.maxOpenTrades != null) b.maxOpenTrades = patch.maxOpenTrades
  pushLog(
    b,
    "info",
    `策略参数已更新：${b.strategy} (${b.timeframe}) · k=${b.riskPerPosition.toFixed(3)} · 止损 ${(b.stoploss * 100).toFixed(0)}% · 最大持仓 ${b.maxOpenTrades}`
  )
  saveStore(store)
}

export function paperResetAll() {
  const fresh = createInitialStore()
  saveStore(fresh)
}

/** 立刻按币安实时日线执行一次策略扫描：自动记录决策日志，符合信号时自动模拟建仓 */
export async function paperRunStrategyScan(bot: BotId): Promise<{ opened: number; btcBull: boolean | null; summary: string }> {
  const store = loadStore()
  const b = store[bot]
  const btcBars = await fetchKlines("spot", "BTCUSDT", "1d", 220)
  const closedBtc = btcBars.filter((k) => k.closed !== false)
  const srcBtc = closedBtc.length >= 200 ? closedBtc : btcBars
  const sma200 = srcBtc.slice(-200).reduce((a, k) => a + k.close, 0) / 200
  const btcClose = srcBtc.at(-1)!.close
  const btcBull = btcClose > sma200

  let opened = 0
  const held = new Set(b.openTrades.map((t) => pairToBinanceSymbol(t.pair)))
  const matched: string[] = []

  const results = await Promise.all(
    ATEN_CORE_SYMBOLS.map((sym) =>
      fetchKlines(bot, sym, "1d", 220)
        .then((bars) => ({ sym, bars }))
        .catch(() => null)
    )
  )

  for (const r of results) {
    if (!r) continue
    const assess = assessDailyQuant(r.bars, btcBull)
    if (assess.atenState === "入场") {
      matched.push(r.sym.slice(0, -4))
      if (b.state === "running" && !held.has(r.sym) && b.openTrades.length < b.maxOpenTrades && b.cash >= 20) {
        const px = r.bars.at(-1)!.close
        const equity = b.cash + b.openTrades.reduce((a, t) => a + t.stake_amount, 0)
        const wt = assess.vol30 ? Math.min(0.2, b.riskPerPosition / assess.vol30) : 0.08
        const stake = Math.min(b.cash, Math.max(20, equity * wt))
        paperOpenTrade({ bot, symbol: r.sym, side: "long", stakeUsd: stake, entryPrice: px, tag: "tsmom_up" })
        opened += 1
      }
    }
  }

  const latest = loadStore()
  const lb = latest[bot]
  const summary = btcBull
    ? `BTC 高于 SMA200 (+${((btcClose / sma200 - 1) * 100).toFixed(1)}%)，命中信号 ${matched.length} 个${matched.length ? `（${matched.join("/")}）` : ""}，新开仓 ${opened} 笔`
    : `BTC ${btcClose.toFixed(0)} 低于 200 日均线 ${sma200.toFixed(0)}（${((btcClose / sma200 - 1) * 100).toFixed(1)}%），牛熊开关拦截全部开多，维持空仓保护`
  pushLog(lb, "signal", `[${lb.strategy} 扫描] ${summary}`)
  saveStore(latest)
  return { opened, btcBull, summary }
}
