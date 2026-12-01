/**
 * 币安（Binance）实时行情与 K 线客户端（支持现货 + U 本位永续合约）。
 *
 * 传输策略：
 * 1. REST 优先走同源代理（/bn-spot、/bn-fapi，由 Vite 开发代理或生产 Nginx 反代），避免浏览器跨域或地区网络差异；
 *    若同源代理不可用（例如纯静态预览），自动回退直连 Binance 官方公开接口。
 * 2. 实时推流通过 Binance WebSocket 订阅（@kline / !miniTicker@arr），断线自动指数退避重连，
 *    无法建立 WS 时无缝降级为轻量 REST 轮询。
 */

import type { Ohlcv } from "@/lib/indicators"

export type MarketKind = "spot" | "futures"

export type Interval = "1m" | "5m" | "15m" | "1h" | "4h" | "1d" | "1w"

export const INTERVALS: { value: Interval; label: string }[] = [
  { value: "1m", label: "1分" },
  { value: "5m", label: "5分" },
  { value: "15m", label: "15分" },
  { value: "1h", label: "1时" },
  { value: "4h", label: "4时" },
  { value: "1d", label: "日线" },
  { value: "1w", label: "周线" },
]

/** Aten 默认监控的核心白名单交易对 */
export const ATEN_CORE_SYMBOLS = [
  "BTCUSDT",
  "ETHUSDT",
  "SOLUSDT",
  "BNBUSDT",
  "XRPUSDT",
  "DOGEUSDT",
  "ADAUSDT",
  "AVAXUSDT",
  "LINKUSDT",
  "LTCUSDT",
] as const

const EXCLUDED_BASES = new Set([
  "USDC",
  "FDUSD",
  "TUSD",
  "USDP",
  "DAI",
  "EUR",
  "USDE",
  "USD1",
  "BFUSD",
  "XUSD",
  "EURI",
  "BUSD",
  "USTC",
  "RLUSD",
  "USDG",
  "PYUSD",
  "AEUR",
  "U",
])

export type MarketTicker = {
  symbol: string
  base: string
  price: number
  changePercent: number
  high24h: number
  low24h: number
  volume: number
  quoteVolume: number
  fundingRate?: number | null
  markPrice?: number | null
  nextFundingTime?: number | null
  /** 上一次跳动方向，用于前端价格闪烁高亮 */
  flash?: "up" | "down" | null
}

export type StreamStatus = "connecting" | "live" | "polling" | "error"

const REST_BASES: Record<MarketKind, [string, string]> = {
  spot: ["/bn-spot", "https://api.binance.com"],
  futures: ["/bn-fapi", "https://fapi.binance.com"],
}

const WS_BASES: Record<MarketKind, string> = {
  spot: "wss://stream.binance.com:9443/ws",
  futures: "wss://fstream.binance.com/ws",
}

let preferDirect: Record<MarketKind, boolean> = { spot: false, futures: false }

async function fetchBinanceJson<T>(market: MarketKind, path: string, signal?: AbortSignal): Promise<T> {
  const [proxyBase, directBase] = REST_BASES[market]
  const bases = preferDirect[market] ? [directBase, proxyBase] : [proxyBase, directBase]
  let lastErr: unknown = null

  for (let i = 0; i < bases.length; i++) {
    const base = bases[i]
    try {
      // 首选线路卡住时 6 秒内放弃，回退另一条线路
      const sig = i === 0 ? AbortSignal.any([signal ?? new AbortController().signal, AbortSignal.timeout(6000)]) : signal
      const res = await fetch(`${base}${path}`, { signal: sig })
      const ct = res.headers.get("content-type") ?? ""
      if (!res.ok) {
        // 400 / 404 属于业务参数错误（例如现货无某合约币种），直接抛出不切线路
        if (res.status === 400 || res.status === 404) {
          throw new Error(`交易对不存在或参数无效 (${res.status})`)
        }
        throw new Error(`HTTP ${res.status}`)
      }
      // 防止 SPA fallback 把 index.html 返回成 200
      if (!ct.includes("application/json")) {
        throw new Error("非 JSON 响应")
      }
      if (base === directBase) preferDirect = { ...preferDirect, [market]: true }
      return (await res.json()) as T
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err
      lastErr = err
      if (String((err as Error).message).includes("交易对不存在")) throw err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("无法连接币安行情接口")
}

export function isTradableUsdtSymbol(symbol: string): boolean {
  if (!symbol.endsWith("USDT")) return false
  const base = symbol.slice(0, -4)
  if (!base || EXCLUDED_BASES.has(base)) return false
  if (/(UP|DOWN|BULL|BEAR)$/.test(base) && base.length > 4) return false
  return true
}

type RawTicker = {
  symbol: string
  lastPrice: string
  priceChangePercent: string
  highPrice: string
  lowPrice: string
  volume: string
  quoteVolume: string
}

type RawPremiumIndex = {
  symbol: string
  markPrice: string
  lastFundingRate: string
  nextFundingTime: number
}

/** 获取指定市场全部 USDT 交易对 24h 行情（按 24h 成交额降序） */
export async function fetchAllTickers(market: MarketKind, signal?: AbortSignal): Promise<MarketTicker[]> {
  const path = market === "spot" ? "/api/v3/ticker/24hr" : "/fapi/v1/ticker/24hr"
  const [raw, fundingList] = await Promise.all([
    fetchBinanceJson<RawTicker[]>(market, path, signal),
    market === "futures"
      ? fetchBinanceJson<RawPremiumIndex[]>("futures", "/fapi/v1/premiumIndex", signal).catch(() => [])
      : Promise.resolve<RawPremiumIndex[]>([]),
  ])

  const fundingMap = new Map<string, RawPremiumIndex>()
  for (const f of fundingList) fundingMap.set(f.symbol, f)

  const out: MarketTicker[] = []
  for (const r of raw) {
    if (!isTradableUsdtSymbol(r.symbol)) continue
    const price = Number(r.lastPrice)
    const quoteVolume = Number(r.quoteVolume)
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(quoteVolume)) continue
    const f = fundingMap.get(r.symbol)
    out.push({
      symbol: r.symbol,
      base: r.symbol.slice(0, -4),
      price,
      changePercent: Number(r.priceChangePercent) || 0,
      high24h: Number(r.highPrice) || price,
      low24h: Number(r.lowPrice) || price,
      volume: Number(r.volume) || 0,
      quoteVolume,
      fundingRate: f ? Number(f.lastFundingRate) : null,
      markPrice: f ? Number(f.markPrice) : null,
      nextFundingTime: f ? f.nextFundingTime : null,
    })
  }
  out.sort((a, b) => b.quoteVolume - a.quoteVolume)
  return out
}

export async function fetchSymbolTicker(
  market: MarketKind,
  symbol: string,
  signal?: AbortSignal
): Promise<MarketTicker> {
  const sym = symbol.toUpperCase()
  const path = market === "spot" ? `/api/v3/ticker/24hr?symbol=${sym}` : `/fapi/v1/ticker/24hr?symbol=${sym}`
  const [r, f] = await Promise.all([
    fetchBinanceJson<RawTicker>(market, path, signal),
    market === "futures"
      ? fetchBinanceJson<RawPremiumIndex>("futures", `/fapi/v1/premiumIndex?symbol=${sym}`, signal).catch(() => null)
      : Promise.resolve(null),
  ])
  return {
    symbol: r.symbol,
    base: r.symbol.endsWith("USDT") ? r.symbol.slice(0, -4) : r.symbol,
    price: Number(r.lastPrice),
    changePercent: Number(r.priceChangePercent) || 0,
    high24h: Number(r.highPrice) || 0,
    low24h: Number(r.lowPrice) || 0,
    volume: Number(r.volume) || 0,
    quoteVolume: Number(r.quoteVolume) || 0,
    fundingRate: f ? Number(f.lastFundingRate) : null,
    markPrice: f ? Number(f.markPrice) : null,
    nextFundingTime: f ? f.nextFundingTime : null,
  }
}

type RawKline = [number, string, string, string, string, string, number, string, ...unknown[]]

/** 拉取 K 线数据（自动标记最新一根是否已收盘） */
export async function fetchKlines(
  market: MarketKind,
  symbol: string,
  interval: Interval,
  limit = 300,
  signal?: AbortSignal
): Promise<Ohlcv[]> {
  const sym = symbol.toUpperCase()
  const prefix = market === "spot" ? "/api/v3/klines" : "/fapi/v1/klines"
  const raw = await fetchBinanceJson<RawKline[]>(
    market,
    `${prefix}?symbol=${encodeURIComponent(sym)}&interval=${interval}&limit=${limit}`,
    signal
  )
  const now = Date.now()
  return raw.map((k) => ({
    time: Math.floor(k[0] / 1000),
    open: Number(k[1]),
    high: Number(k[2]),
    low: Number(k[3]),
    close: Number(k[4]),
    volume: Number(k[5]),
    quoteVolume: Number(k[7]),
    closed: k[6] < now,
  }))
}

/** 订阅单个币种的实时 K 线 WebSocket 推流（断线自动重连 + 轮询兜底） */
export function subscribeKline(
  market: MarketKind,
  symbol: string,
  interval: Interval,
  onBar: (bar: Ohlcv) => void,
  onStatus?: (status: StreamStatus) => void
): () => void {
  let closed = false
  let ws: WebSocket | null = null
  let reconnectTimer: number | undefined
  let pollTimer: number | undefined
  let attempts = 0

  const startPollFallback = () => {
    if (closed || pollTimer != null) return
    onStatus?.("polling")
    const tick = async () => {
      if (closed) return
      try {
        const bars = await fetchKlines(market, symbol, interval, 2)
        const latest = bars.at(-1)
        if (latest && !closed) onBar(latest)
      } catch {
        // 忽略单次轮询失败
      }
      if (!closed) pollTimer = window.setTimeout(tick, 4000)
    }
    pollTimer = window.setTimeout(tick, 2000)
  }

  const stopPoll = () => {
    if (pollTimer != null) {
      window.clearTimeout(pollTimer)
      pollTimer = undefined
    }
  }

  const connect = () => {
    if (closed) return
    onStatus?.("connecting")
    try {
      ws = new WebSocket(`${WS_BASES[market]}/${symbol.toLowerCase()}@kline_${interval}`)
    } catch {
      startPollFallback()
      return
    }

    ws.onopen = () => {
      attempts = 0
      stopPoll()
      onStatus?.("live")
    }

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          k?: { t: number; o: string; h: string; l: string; c: string; v: string; q: string; x: boolean }
        }
        const k = msg.k
        if (!k) return
        onBar({
          time: Math.floor(k.t / 1000),
          open: Number(k.o),
          high: Number(k.h),
          low: Number(k.l),
          close: Number(k.c),
          volume: Number(k.v),
          quoteVolume: Number(k.q),
          closed: k.x,
        })
      } catch {
        // 忽略畸形包
      }
    }

    ws.onerror = () => {
      // onclose 会接管重连或降级
    }

    ws.onclose = () => {
      if (closed) return
      attempts += 1
      if (attempts >= 2) startPollFallback()
      const delay = Math.min(20_000, 1500 * 2 ** Math.min(attempts, 4))
      reconnectTimer = window.setTimeout(connect, delay)
    }
  }

  connect()

  return () => {
    closed = true
    stopPoll()
    if (reconnectTimer != null) window.clearTimeout(reconnectTimer)
    if (ws) {
      ws.onclose = null
      ws.onerror = null
      ws.close()
    }
  }
}

export type MiniTickerUpdate = {
  symbol: string
  price: number
  open24h: number
  high24h: number
  low24h: number
  quoteVolume: number
}

/** 订阅全市场实时价格推流（!miniTicker@arr，节流批量回调避免过度重渲染） */
export function subscribeAllMiniTickers(
  market: MarketKind,
  onBatch: (updates: MiniTickerUpdate[]) => void,
  onStatus?: (status: StreamStatus) => void
): () => void {
  let closed = false
  let ws: WebSocket | null = null
  let reconnectTimer: number | undefined
  let flushTimer: number | undefined
  let attempts = 0
  const pending = new Map<string, MiniTickerUpdate>()

  const flush = () => {
    flushTimer = undefined
    if (closed || pending.size === 0) return
    const batch = [...pending.values()]
    pending.clear()
    onBatch(batch)
  }

  const connect = () => {
    if (closed) return
    onStatus?.("connecting")
    try {
      ws = new WebSocket(`${WS_BASES[market]}/!miniTicker@arr`)
    } catch {
      onStatus?.("polling")
      return
    }

    ws.onopen = () => {
      attempts = 0
      onStatus?.("live")
    }

    ws.onmessage = (ev) => {
      try {
        const arr = JSON.parse(String(ev.data)) as Array<{
          s: string
          c: string
          o: string
          h: string
          l: string
          q: string
        }>
        if (!Array.isArray(arr)) return
        for (const it of arr) {
          if (!isTradableUsdtSymbol(it.s)) continue
          pending.set(it.s, {
            symbol: it.s,
            price: Number(it.c),
            open24h: Number(it.o),
            high24h: Number(it.h),
            low24h: Number(it.l),
            quoteVolume: Number(it.q),
          })
        }
        if (flushTimer == null && pending.size > 0) {
          flushTimer = window.setTimeout(flush, 600)
        }
      } catch {
        // 忽略异常消息
      }
    }

    ws.onclose = () => {
      if (closed) return
      attempts += 1
      onStatus?.("polling")
      const delay = Math.min(25_000, 2000 * 2 ** Math.min(attempts, 4))
      reconnectTimer = window.setTimeout(connect, delay)
    }
  }

  connect()

  return () => {
    closed = true
    if (flushTimer != null) window.clearTimeout(flushTimer)
    if (reconnectTimer != null) window.clearTimeout(reconnectTimer)
    if (ws) {
      ws.onclose = null
      ws.onerror = null
      ws.close()
    }
  }
}

/** 格式化成交额：$1.25B / $304.7M / $820K */
export function compactUsd(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "—"
  const abs = Math.abs(v)
  if (abs >= 1e9) return `$${(v / 1e9).toFixed(2)}B`
  if (abs >= 1e6) return `$${(v / 1e6).toFixed(2)}M`
  if (abs >= 1e3) return `$${(v / 1e3).toFixed(1)}K`
  return `$${v.toFixed(0)}`
}

export type DepthLevel = { price: number; qty: number; total: number }
export type OrderBook = { bids: DepthLevel[]; asks: DepthLevel[]; updatedAt: number }

function parseLevels(raw: [string, string][], limit: number): DepthLevel[] {
  let acc = 0
  return raw.slice(0, limit).map(([p, q]) => {
    const px = Number(p)
    const qty = Number(q)
    acc += qty
    return { price: px, qty, total: acc }
  })
}

/** 获取实时盘口深度（买/卖挂单） */
export async function fetchOrderBook(
  market: MarketKind,
  symbol: string,
  limit = 10,
  signal?: AbortSignal
): Promise<OrderBook> {
  const sym = symbol.toUpperCase()
  const prefix = market === "spot" ? "/api/v3/depth" : "/fapi/v1/depth"
  const raw = await fetchBinanceJson<{ bids: [string, string][]; asks: [string, string][] }>(
    market,
    `${prefix}?symbol=${encodeURIComponent(sym)}&limit=${Math.max(5, Math.min(20, limit))}`,
    signal
  )
  return {
    bids: parseLevels(raw.bids ?? [], limit),
    asks: parseLevels(raw.asks ?? [], limit),
    updatedAt: Date.now(),
  }
}

export type PublicTrade = {
  id: number
  price: number
  qty: number
  time: number
  isBuyerMaker: boolean
}

/** 获取实时最近逐笔成交 */
export async function fetchRecentTrades(
  market: MarketKind,
  symbol: string,
  limit = 24,
  signal?: AbortSignal
): Promise<PublicTrade[]> {
  const sym = symbol.toUpperCase()
  const prefix = market === "spot" ? "/api/v3/trades" : "/fapi/v1/trades"
  const raw = await fetchBinanceJson<
    Array<{ id: number; price: string; qty: string; time: number; isBuyerMaker: boolean }>
  >(market, `${prefix}?symbol=${encodeURIComponent(sym)}&limit=${limit}`, signal)
  return raw
    .map((t) => ({
      id: t.id,
      price: Number(t.price),
      qty: Number(t.qty),
      time: t.time,
      isBuyerMaker: Boolean(t.isBuyerMaker),
    }))
    .reverse()
}

/** 获取永续合约未平仓量（OI）与多空账号比 */
export async function fetchFuturesSentiment(
  symbol: string,
  signal?: AbortSignal
): Promise<{ openInterest: number | null; longShortRatio: number | null }> {
  const sym = symbol.toUpperCase()
  const [oiRes, lsRes] = await Promise.all([
    fetchBinanceJson<{ openInterest: string }>("futures", `/fapi/v1/openInterest?symbol=${encodeURIComponent(sym)}`, signal).catch(
      () => null
    ),
    fetchBinanceJson<Array<{ longShortRatio: string }>>(
      "futures",
      `/futures/data/globalLongShortAccountRatio?symbol=${encodeURIComponent(sym)}&period=1h&limit=1`,
      signal
    ).catch(() => null),
  ])
  return {
    openInterest: oiRes ? Number(oiRes.openInterest) : null,
    longShortRatio: lsRes?.[0] ? Number(lsRes[0].longShortRatio) : null,
  }
}

/** 订阅实时盘口深度与逐笔成交（WebSocket 优先，断线退回定时轮询） */
export function subscribeBookAndTrades(
  market: MarketKind,
  symbol: string,
  onBook: (book: OrderBook) => void,
  onTrade: (trade: PublicTrade) => void
): () => void {
  let closed = false
  let ws: WebSocket | null = null
  let pollTimer: number | undefined

  const startPoll = () => {
    if (closed || pollTimer != null) return
    const tick = async () => {
      if (closed) return
      try {
        const [book, trades] = await Promise.all([
          fetchOrderBook(market, symbol, 10),
          fetchRecentTrades(market, symbol, 18),
        ])
        if (!closed) {
          onBook(book)
          if (trades[0]) onTrade(trades[0])
        }
      } catch {
        // 忽略单次轮询失败
      }
      if (!closed) pollTimer = window.setTimeout(tick, 2500)
    }
    pollTimer = window.setTimeout(tick, 1500)
  }

  const sym = symbol.toLowerCase()
  const streamBase =
    market === "spot"
      ? `wss://stream.binance.com:9443/stream?streams=${sym}@depth10@1000ms/${sym}@aggTrade`
      : `wss://fstream.binance.com/stream?streams=${sym}@depth10@500ms/${sym}@aggTrade`

  try {
    ws = new WebSocket(streamBase)
    ws.onmessage = (ev) => {
      if (closed) return
      try {
        const payload = JSON.parse(String(ev.data)) as {
          stream?: string
          data?: Record<string, unknown>
        }
        const stream = payload.stream ?? ""
        const d = payload.data
        if (!d) return
        if (stream.includes("@depth")) {
          const bids = (d.bids ?? d.b) as [string, string][] | undefined
          const asks = (d.asks ?? d.a) as [string, string][] | undefined
          if (bids && asks) {
            onBook({
              bids: parseLevels(bids, 10),
              asks: parseLevels(asks, 10),
              updatedAt: Date.now(),
            })
          }
        } else if (stream.includes("@aggTrade")) {
          onTrade({
            id: Number(d.a ?? Date.now()),
            price: Number(d.p),
            qty: Number(d.q),
            time: Number(d.T ?? Date.now()),
            isBuyerMaker: Boolean(d.m),
          })
        }
      } catch {
        // 忽略异常消息
      }
    }
    ws.onerror = () => startPoll()
    ws.onclose = () => {
      if (!closed) startPoll()
    }
  } catch {
    startPoll()
  }

  return () => {
    closed = true
    if (pollTimer != null) window.clearTimeout(pollTimer)
    if (ws) {
      ws.onclose = null
      ws.onerror = null
      ws.close()
    }
  }
}
