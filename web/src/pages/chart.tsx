import { useEffect, useMemo, useState } from "react"
import {
  ActivityIcon,
  AlertTriangleIcon,
  LayersIcon,
  RadioIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldCheckIcon,
  ZapIcon,
} from "lucide-react"
import { toast } from "sonner"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { RealtimeCandleChart, type IndicatorPrefs, type StopsPatch } from "@/components/realtime-candle-chart"
import type { Trade } from "@/lib/api"
import {
  ATEN_CORE_SYMBOLS,
  compactUsd,
  fetchAllTickers,
  fetchFuturesSentiment,
  fetchKlines,
  fetchOrderBook,
  fetchRecentTrades,
  fetchSymbolTicker,
  INTERVALS,
  subscribeBookAndTrades,
  subscribeKline,
  type Interval,
  type MarketKind,
  type MarketTicker,
  type OrderBook,
  type PublicTrade,
  type StreamStatus,
} from "@/lib/binance"
import { money, pct, price } from "@/lib/format"
import { assessDailyQuant, ema, macd, rsi, type Ohlcv, type QuantAssessment } from "@/lib/indicators"
import {
  getPaperBot,
  getPaperTrades,
  pairToBinanceSymbol,
  PAPER_CHANGE_EVENT,
  paperOpenTrade,
  paperSetStops,
} from "@/lib/paper-bot"

// 切周期秒出图：按 市场:币种:周期 缓存 K 线，先显示缓存再后台刷新
const klineCache = new Map<string, Ohlcv[]>()
const prefetching = new Set<string>()

function readHashQuery(): { symbol?: string; market?: MarketKind } {
  const raw = location.hash.split("?")[1]
  if (!raw) return {}
  const sp = new URLSearchParams(raw)
  const sym = sp.get("symbol")?.toUpperCase()
  const m = sp.get("market")
  return {
    symbol: sym && /^[A-Z0-9]{2,20}$/.test(sym) ? sym : undefined,
    market: m === "futures" || m === "spot" ? m : undefined,
  }
}

function StreamBadge({ status }: { status: StreamStatus }) {
  if (status === "live") {
    return (
      <Badge className="bg-up-soft text-up">
        <RadioIcon className="animate-pulse" />
        WebSocket 实时
      </Badge>
    )
  }
  if (status === "polling") {
    return (
      <Badge variant="secondary">
        <RefreshCwIcon />
        轮询更新
      </Badge>
    )
  }
  return <Badge variant="outline">连接中…</Badge>
}

type MtfItem = {
  tf: Interval
  label: string
  trend: "多头" | "空头" | "震荡"
  emaGap: number | null
  rsi14: number | null
  macdPos: boolean | null
}

const MTF_LIST: { tf: Interval; label: string }[] = [
  { tf: "15m", label: "15 分钟" },
  { tf: "1h", label: "1 小时" },
  { tf: "4h", label: "4 小时" },
  { tf: "1d", label: "日线" },
]

function analyzeMtf(tf: Interval, label: string, bars: Ohlcv[]): MtfItem {
  const closes = bars.map((b) => b.close)
  const last = closes.at(-1) ?? 0
  const e20 = ema(closes, 20).at(-1) ?? null
  const e50 = ema(closes, 50).at(-1) ?? null
  const r = rsi(closes, 14).at(-1) ?? null
  const h = macd(closes, 12, 26, 9).hist.at(-1) ?? null
  const emaGap = e50 && e50 > 0 ? last / e50 - 1 : null
  let trend: MtfItem["trend"] = "震荡"
  if (e20 != null && e50 != null) {
    if (last > e20 && e20 > e50) trend = "多头"
    else if (last < e20 && e20 < e50) trend = "空头"
  }
  return { tf, label, trend, emaGap, rsi14: r, macdPos: h != null ? h >= 0 : null }
}

function fmtClock(ms: number) {
  return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false })
}

export function ChartPage() {
  const initial = useMemo(() => readHashQuery(), [])
  const [market, setMarket] = useState<MarketKind>(initial.market ?? "spot")
  const [symbol, setSymbol] = useState<string>(initial.symbol ?? "BTCUSDT")
  const [interval, setInterval] = useState<Interval>("1h")
  const [searchText, setSearchText] = useState("")
  const [searchOpen, setSearchOpen] = useState(false)

  // 独立优先渲染主 K 线，绝不被次要接口阻塞
  const [bars, setBars] = useState<Ohlcv[]>([])
  const [liveBar, setLiveBar] = useState<Ohlcv | null>(null)
  const [klineLoadedKey, setKlineLoadedKey] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [streamStatus, setStreamStatus] = useState<StreamStatus>("connecting")
  const [reloadNonce, setReloadNonce] = useState(0)

  // 24h 行情、永续情绪、盘口、逐笔成交、多周期共振、日线体检
  const [ticker, setTicker] = useState<MarketTicker | null>(null)
  const [allSymbols, setAllSymbols] = useState<MarketTicker[]>([])
  const [sentiment, setSentiment] = useState<{ openInterest: number | null; longShortRatio: number | null }>({
    openInterest: null,
    longShortRatio: null,
  })
  const [orderBook, setOrderBook] = useState<OrderBook | null>(null)
  const [recentTrades, setRecentTrades] = useState<PublicTrade[]>([])
  const [mtf, setMtf] = useState<MtfItem[]>([])
  const [quant, setQuant] = useState<QuantAssessment | null>(null)
  const [btcBull, setBtcBull] = useState<boolean | null>(null)

  // 模拟快捷下单状态
  const [orderStake, setOrderStake] = useState("400")
  const [paperTick, setPaperTick] = useState(0)

  const [indicators, setIndicators] = useState<IndicatorPrefs>({
    ema20: true,
    ema50: true,
    ema200: false,
    boll: false,
    chandelier: false,
    volume: true,
    oscillator: "macd",
  })

  const klineKey = `${market}:${symbol}:${interval}:${reloadNonce}`
  const cachedBars = klineCache.get(`${market}:${symbol}:${interval}`)
  // 请求未回来时先画缓存，没缓存才显示加载态
  const loading = klineLoadedKey !== klineKey && !cachedBars
  const shownBars = klineLoadedKey !== klineKey && cachedBars ? cachedBars : bars

  useEffect(() => {
    const onPaper = () => setPaperTick((n) => n + 1)
    window.addEventListener(PAPER_CHANGE_EVENT, onPaper)
    return () => window.removeEventListener(PAPER_CHANGE_EVENT, onPaper)
  }, [])

  // 响应从行情大厅点击跳转带来的 hash 参数更新
  useEffect(() => {
    const onHash = () => {
      const q = readHashQuery()
      if (q.market) setMarket(q.market)
      if (q.symbol) setSymbol(q.symbol)
    }
    window.addEventListener("hashchange", onHash)
    return () => window.removeEventListener("hashchange", onHash)
  }, [])

  // 当前市场全部交易对（用于搜索自动补全）
  useEffect(() => {
    const ac = new AbortController()
    fetchAllTickers(market, ac.signal)
      .then((list) => setAllSymbols(list))
      .catch(() => {})
    return () => ac.abort()
  }, [market])

  // 1. 最优先拉取主 K 线（不等待其他任何请求，秒出图！）
  useEffect(() => {
    const ac = new AbortController()
    const cacheKey = `${market}:${symbol}:${interval}`
    fetchKlines(market, symbol, interval, 300, ac.signal)
      .then((klines) => {
        if (ac.signal.aborted) return
        klineCache.set(cacheKey, klines)
        setError(null)
        setLiveBar(null)
        setBars(klines)
        setKlineLoadedKey(klineKey)
        // 后台预取其余周期，之后切换直接命中缓存
        for (const iv of INTERVALS) {
          const k = `${market}:${symbol}:${iv.value}`
          if (klineCache.has(k) || prefetching.has(k)) continue
          prefetching.add(k)
          // 不挂 ac.signal：用户快速连点周期时预取也要跑完
          fetchKlines(market, symbol, iv.value, 300)
            .then((list) => klineCache.set(k, list))
            .catch(() => {})
            .finally(() => prefetching.delete(k))
        }
      })
      .catch((err: Error) => {
        if (ac.signal.aborted) return
        // 如果在现货搜索到仅上永续的币（如 EVAAUSDT），自动切永续
        if (market === "spot" && err.message.includes("交易对不存在")) {
          toast.info(`${symbol} 仅上线永续合约，已自动切换至币安永续`)
          setMarket("futures")
          return
        }
        setError(err.message)
        setKlineLoadedKey(klineKey)
      })
    return () => ac.abort()
  }, [market, symbol, interval, reloadNonce, klineKey])

  // 2. 并行拉取 24h 行情、盘口初始快照、逐笔成交与永续情绪
  useEffect(() => {
    const ac = new AbortController()
    fetchSymbolTicker(market, symbol, ac.signal)
      .then((tk) => {
        if (!ac.signal.aborted) setTicker(tk)
      })
      .catch(() => {})

    fetchOrderBook(market, symbol, 10, ac.signal)
      .then((ob) => {
        if (!ac.signal.aborted) setOrderBook(ob)
      })
      .catch(() => {})

    fetchRecentTrades(market, symbol, 20, ac.signal)
      .then((list) => {
        if (!ac.signal.aborted) setRecentTrades(list)
      })
      .catch(() => {})

    if (market === "futures") {
      fetchFuturesSentiment(symbol, ac.signal)
        .then((s) => {
          if (!ac.signal.aborted) setSentiment(s)
        })
        .catch(() => {})
    }
    return () => ac.abort()
  }, [market, symbol, reloadNonce])

  // 3. 并行拉取多周期共振（15m / 1h / 4h / 1d）与日线量化因子体检
  useEffect(() => {
    const ac = new AbortController()
    Promise.all([
      ...MTF_LIST.map((m) =>
        fetchKlines(market, symbol, m.tf, m.tf === "1d" ? 220 : 120, ac.signal)
          .then((list) => ({ ...m, list }))
          .catch(() => null)
      ),
      fetchKlines("spot", "BTCUSDT", "1d", 220, ac.signal).catch(() => null),
    ]).then((res) => {
      if (ac.signal.aborted) return
      const btcDaily = res[res.length - 1] as Ohlcv[] | null
      const tfResults = res.slice(0, MTF_LIST.length) as Array<{ tf: Interval; label: string; list: Ohlcv[] } | null>

      const validMtf: MtfItem[] = []
      let dailyBars: Ohlcv[] | null = null
      for (const item of tfResults) {
        if (!item || item.list.length < 30) continue
        validMtf.push(analyzeMtf(item.tf, item.label, item.list))
        if (item.tf === "1d") dailyBars = item.list
      }
      setMtf(validMtf)

      let bull: boolean | null = null
      if (btcDaily && btcDaily.length >= 200) {
        const closed = btcDaily.filter((k) => k.closed !== false)
        const src = closed.length >= 200 ? closed : btcDaily
        const sma200 = src.slice(-200).reduce((a, b) => a + b.close, 0) / 200
        bull = src.at(-1)!.close > sma200
      }
      setBtcBull(bull)
      setQuant(dailyBars ? assessDailyQuant(dailyBars, bull) : null)
    })
    return () => ac.abort()
  }, [market, symbol, reloadNonce])

  // 4. WebSocket 实时订阅 K 线 + 盘口 + 逐笔成交
  useEffect(() => {
    const unsubKline = subscribeKline(
      market,
      symbol,
      interval,
      (bar) => {
        setLiveBar(bar)
        setTicker((prev) =>
          prev
            ? {
                ...prev,
                price: bar.close,
                high24h: Math.max(prev.high24h, bar.high),
                low24h: prev.low24h > 0 ? Math.min(prev.low24h, bar.low) : bar.low,
              }
            : prev
        )
      },
      setStreamStatus
    )
    const unsubBook = subscribeBookAndTrades(
      market,
      symbol,
      (book) => setOrderBook(book),
      (tr) => setRecentTrades((prev) => [tr, ...prev.filter((x) => x.id !== tr.id)].slice(0, 24))
    )
    return () => {
      unsubKline()
      unsubBook()
    }
  }, [market, symbol, interval])

  // 叠加当前币种的模拟持仓/历史标记
  const symbolTrades = useMemo<Trade[]>(() => {
    void paperTick
    const { open, closed } = getPaperTrades(market)
    return [...open, ...closed].filter((t) => pairToBinanceSymbol(t.pair) === symbol)
  }, [market, symbol, paperTick])

  const paperBot = useMemo(() => {
    void paperTick
    return getPaperBot(market)
  }, [market, paperTick])

  const filteredMatches = useMemo(() => {
    const q = searchText.trim().toUpperCase()
    if (!q) return allSymbols.slice(0, 12)
    return allSymbols.filter((t) => t.symbol.includes(q) || t.base.includes(q)).slice(0, 12)
  }, [allSymbols, searchText])

  const toggle = (k: keyof Omit<IndicatorPrefs, "oscillator">) =>
    setIndicators((p) => ({ ...p, [k]: !p[k] }))

  const pickSymbol = (sym: string) => {
    const normalized = sym.toUpperCase().endsWith("USDT") ? sym.toUpperCase() : `${sym.toUpperCase()}USDT`
    setSymbol(normalized)
    setSearchText("")
    setSearchOpen(false)
  }

  const displayPrice = liveBar?.close ?? ticker?.price ?? bars.at(-1)?.close ?? null
  const isUp = (ticker?.changePercent ?? 0) >= 0

  // 买卖盘压力比例
  const bookStats = useMemo(() => {
    if (!orderBook) return null
    const bidSum = orderBook.bids.reduce((a, b) => a + b.qty, 0)
    const askSum = orderBook.asks.reduce((a, b) => a + b.qty, 0)
    const total = bidSum + askSum
    const maxLevel = Math.max(
      ...orderBook.bids.map((b) => b.total),
      ...orderBook.asks.map((a) => a.total),
      1e-9
    )
    return {
      bidRatio: total > 0 ? (bidSum / total) * 100 : 50,
      maxLevel,
    }
  }, [orderBook])

  const handleQuickOrder = (side: "long" | "short") => {
    if (!displayPrice) {
      toast.error("等待最新成交价加载完成")
      return
    }
    const stake = Number(orderStake)
    if (!Number.isFinite(stake) || stake < 10) {
      toast.error("请输入不低于 10 USDT 的下单金额")
      return
    }
    try {
      paperOpenTrade({
        bot: market,
        symbol,
        side,
        stakeUsd: stake,
        entryPrice: displayPrice,
        tag: side === "short" ? "manual_short" : "manual_long",
      })
      toast.success(`已模拟${side === "short" ? "开空" : market === "spot" ? "买入" : "开多"} ${symbol.replace(/USDT$/, "")} (${money(stake)} USDT)`)
    } catch (e) {
      toast.error((e as Error).message)
    }
  }

  const changeStops = (t: Trade, patch: StopsPatch) => {
    if (displayPrice == null) return false
    try {
      paperSetStops(market, t.trade_id, patch, displayPrice)
      const [k, v] = Object.entries(patch)[0]
      toast.success(`${k === "take_profit_abs" ? "止盈" : "止损"}已设为 ${price(v as number)}`)
      return true
    } catch (e) {
      toast.error((e as Error).message)
      return false
    }
  }

  const fillRecommendedStake = () => {
    const equity = paperBot.cash + paperBot.openTrades.reduce((a, t) => a + t.stake_amount, 0)
    const wt = quant?.targetWeight ?? 0.08
    const amt = Math.min(paperBot.cash, Math.max(20, Math.round(equity * wt)))
    setOrderStake(String(amt))
  }

  return (
    <div className="flex flex-col gap-4">
      {/* 顶部品种栏 + 关键指标 */}
      <Card>
        <CardHeader className="gap-3 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-baseline gap-3">
              <CardTitle className="text-xl tracking-tight">{symbol.replace(/USDT$/, "/USDT")}</CardTitle>
              <Badge variant="outline">{market === "spot" ? "币安现货" : "币安永续"}</Badge>
              {displayPrice != null && (
                <span className={`text-2xl font-semibold tabular-nums ${isUp ? "text-up" : "text-down"}`}>
                  {price(displayPrice)}
                </span>
              )}
              {ticker && (
                <Badge className={isUp ? "bg-up-soft text-up" : "bg-down-soft text-down"}>
                  {ticker.changePercent >= 0 ? "+" : ""}
                  {ticker.changePercent.toFixed(2)}%
                </Badge>
              )}
              <StreamBadge status={streamStatus} />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg bg-muted p-0.5 text-xs">
                {(
                  [
                    { id: "spot", label: "现货" },
                    { id: "futures", label: "永续合约" },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setMarket(m.id)}
                    className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                      market === m.id ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              <div className="relative w-44 sm:w-52">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchText}
                  onFocus={() => setSearchOpen(true)}
                  onBlur={() => window.setTimeout(() => setSearchOpen(false), 180)}
                  onChange={(e) => {
                    setSearchText(e.target.value)
                    setSearchOpen(true)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && searchText.trim()) {
                      pickSymbol(filteredMatches[0]?.symbol ?? searchText.trim())
                    }
                  }}
                  placeholder="搜索任意币如 SOL / EVAA"
                  className="h-8 pl-8 text-xs"
                  aria-label="搜索币安交易对"
                />
                {searchOpen && filteredMatches.length > 0 && (
                  <div className="absolute right-0 left-0 z-30 mt-1 max-h-64 overflow-y-auto rounded-md border bg-popover p-1 shadow-md">
                    {filteredMatches.map((m) => (
                      <button
                        key={m.symbol}
                        type="button"
                        onMouseDown={() => pickSymbol(m.symbol)}
                        className="flex w-full items-center justify-between rounded-sm px-2 py-1.5 text-left text-xs hover:bg-accent"
                      >
                        <span className="font-medium">{m.base}/USDT</span>
                        <span className={m.changePercent >= 0 ? "tabular-nums text-up" : "tabular-nums text-down"}>
                          {price(m.price)} ({m.changePercent >= 0 ? "+" : ""}
                          {m.changePercent.toFixed(1)}%)
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <Button variant="outline" size="sm" onClick={() => setReloadNonce((n) => n + 1)} aria-label="刷新K线">
                <RefreshCwIcon />
              </Button>
            </div>
          </div>

          {/* 快捷币种 + 24h 指标 + 永续持仓/多空比 */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {ATEN_CORE_SYMBOLS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setSymbol(s)}
                  className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                    symbol === s
                      ? "bg-primary text-primary-foreground"
                      : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground"
                  }`}
                >
                  {s.slice(0, -4)}
                </button>
              ))}
            </div>

            {ticker && (
              <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs tabular-nums">
                <div>
                  <span className="text-muted-foreground">24h高 </span>
                  {price(ticker.high24h)}
                </div>
                <div>
                  <span className="text-muted-foreground">24h低 </span>
                  {price(ticker.low24h)}
                </div>
                <div>
                  <span className="text-muted-foreground">24h额 </span>
                  {compactUsd(ticker.quoteVolume)}
                </div>
                {market === "futures" && ticker.fundingRate != null && (
                  <div>
                    <span className="text-muted-foreground">费率 </span>
                    <span className={ticker.fundingRate >= 0 ? "text-up" : "text-down"}>
                      {(ticker.fundingRate * 100).toFixed(4)}%
                    </span>
                  </div>
                )}
                {market === "futures" && sentiment.openInterest != null && displayPrice != null && (
                  <div>
                    <span className="text-muted-foreground">OI </span>
                    {compactUsd(sentiment.openInterest * displayPrice)}
                  </div>
                )}
                {market === "futures" && sentiment.longShortRatio != null && (
                  <div>
                    <span className="text-muted-foreground">多空比 </span>
                    {sentiment.longShortRatio.toFixed(2)}
                  </div>
                )}
              </dl>
            )}
          </div>
        </CardHeader>
      </Card>

      {/* 核心交易看盘双栏工作台：左侧 K 线+共振雷达，右侧盘口+成交+快捷模拟下单 */}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex min-w-0 flex-col gap-4">
          <Card>
            <CardHeader className="pb-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1">
                  {INTERVALS.map((iv) => (
                    <button
                      key={iv.value}
                      type="button"
                      onClick={() => setInterval(iv.value)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                        interval === iv.value
                          ? "bg-accent text-accent-foreground ring-1 ring-primary/30"
                          : "text-muted-foreground hover:bg-muted hover:text-foreground"
                      }`}
                    >
                      {iv.label}
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  {(
                    [
                      ["ema20", "EMA20"],
                      ["ema50", "EMA50"],
                      ["ema200", "EMA200"],
                      ["boll", "布林带"],
                      ["chandelier", "ATR止损"],
                      ["volume", "成交量"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => toggle(key)}
                      className={`rounded-full border px-2.5 py-0.5 transition-colors ${
                        indicators[key]
                          ? "border-primary/40 bg-primary/10 font-medium text-primary"
                          : "border-border text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                  <div className="inline-flex rounded-full border p-0.5">
                    {(
                      [
                        ["macd", "MACD"],
                        ["rsi", "RSI"],
                        ["none", "关"],
                      ] as const
                    ).map(([v, label]) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setIndicators((p) => ({ ...p, oscillator: v }))}
                        className={`rounded-full px-2 py-0.5 transition-colors ${
                          indicators.oscillator === v
                            ? "bg-primary text-primary-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </CardHeader>

            <CardContent className="flex flex-col gap-3">
              {error ? (
                <Alert variant="destructive">
                  <AlertTitle>无法加载 {symbol} 行情</AlertTitle>
                  <AlertDescription className="flex flex-wrap items-center gap-2">
                    <span>{error}</span>
                    {market === "spot" && (
                      <Button size="sm" variant="outline" onClick={() => setMarket("futures")}>
                        切换到永续合约
                      </Button>
                    )}
                  </AlertDescription>
                </Alert>
              ) : loading && bars.length === 0 ? (
                <Skeleton className="h-[540px] w-full" />
              ) : (
                <div className="relative">
                  {/* 新周期数据回来前不画推流，避免把上一周期的实时 K 线画到这张图上 */}
                  <RealtimeCandleChart
                    bars={shownBars}
                    liveBar={klineLoadedKey === klineKey ? liveBar : null}
                    indicators={indicators}
                    trades={symbolTrades}
                    onStopsChange={changeStops}
                  />
                  {loading && (
                    <div className="absolute inset-0 grid place-items-center bg-background/40" aria-live="polite">
                      <Spinner className="size-6" aria-label="正在加载 K 线" />
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          {/* 多周期趋势共振雷达 + 日线量化体检 */}
          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-2 text-sm">
                  <LayersIcon className="size-4 text-primary" />
                  多周期趋势共振雷达（{symbol.replace(/USDT$/, "")}）
                </CardTitle>
                <CardDescription>15m / 1h / 4h / 日线 四周期均线结构与动量同步扫描</CardDescription>
              </CardHeader>
              <CardContent>
                {mtf.length === 0 ? (
                  <Skeleton className="h-32 w-full" />
                ) : (
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    {mtf.map((m) => (
                      <button
                        key={m.tf}
                        type="button"
                        onClick={() => setInterval(m.tf)}
                        className={`flex flex-col gap-1.5 rounded-lg border p-2.5 text-left transition-colors hover:border-primary/40 ${
                          interval === m.tf ? "border-primary/50 bg-accent/40" : "bg-muted/20"
                        }`}
                      >
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-medium">{m.label}</span>
                          <Badge
                            className={
                              m.trend === "多头"
                                ? "bg-up-soft text-up"
                                : m.trend === "空头"
                                  ? "bg-down-soft text-down"
                                  : "bg-muted text-muted-foreground"
                            }
                          >
                            {m.trend}
                          </Badge>
                        </div>
                        <div className="text-[11px] text-muted-foreground tabular-nums">
                          EMA50 {pct(m.emaGap, 1)}
                        </div>
                        <div className="flex items-center justify-between text-[11px] tabular-nums">
                          <span className="text-muted-foreground">RSI {m.rsi14?.toFixed(0) ?? "—"}</span>
                          <span className={m.macdPos ? "text-up" : "text-down"}>
                            {m.macdPos == null ? "—" : m.macdPos ? "MACD+" : "MACD-"}
                          </span>
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center justify-between gap-2 text-sm">
                  <span className="flex items-center gap-2">
                    <ActivityIcon className="size-4 text-primary" />
                    日线量化因子体检
                  </span>
                  {quant && <Badge variant="outline">动量分 {quant.score}/100</Badge>}
                </CardTitle>
                <CardDescription className="flex items-center gap-1.5">
                  <ShieldCheckIcon className="size-3.5" />
                  BTC 牛熊开关：{btcBull == null ? "加载中…" : btcBull ? "牛市（允许开多）" : "熊市（空仓保护）"}
                </CardDescription>
              </CardHeader>
              <CardContent>
                {quant ? (
                  <div className="flex flex-col gap-2.5">
                    <dl className="grid grid-cols-3 gap-2 text-xs tabular-nums">
                      <div>
                        <dt className="text-muted-foreground">30 日动量</dt>
                        <dd className={`font-semibold ${(quant.ret30 ?? 0) >= 0 ? "text-up" : "text-down"}`}>
                          {pct(quant.ret30, 1)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">相对 EMA50</dt>
                        <dd className={`font-semibold ${(quant.ema50Gap ?? 0) >= 0 ? "text-up" : "text-down"}`}>
                          {pct(quant.ema50Gap, 1)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">建议仓位</dt>
                        <dd className="font-semibold">
                          {quant.targetWeight != null ? `${(quant.targetWeight * 100).toFixed(1)}% 权益` : "—"}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">年化波动</dt>
                        <dd className="font-medium">{quant.vol30 != null ? `${(quant.vol30 * 100).toFixed(1)}%` : "—"}</dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">策略判定</dt>
                        <dd className="font-medium">{quant.atenState}</dd>
                      </div>
                      <div>
                        <dt className="text-muted-foreground">原因</dt>
                        <dd className="truncate font-medium" title={quant.atenReason}>
                          {quant.atenReason}
                        </dd>
                      </div>
                    </dl>
                    {quant.anomalyWarning && (
                      <div className="flex items-center gap-1.5 rounded-md bg-warn-soft px-2.5 py-1.5 text-xs text-warn">
                        <AlertTriangleIcon className="size-3.5 shrink-0" />
                        <span>{quant.anomalyWarning}</span>
                      </div>
                    )}
                  </div>
                ) : (
                  <Skeleton className="h-28 w-full" />
                )}
              </CardContent>
            </Card>
          </div>
        </div>

        {/* 右侧专业栏：快捷模拟下单 + 实时盘口深度 / 逐笔成交 */}
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="flex items-center justify-between text-sm">
                <span className="flex items-center gap-1.5">
                  <ZapIcon className="size-4 text-primary" />
                  快捷模拟下单
                </span>
                <Badge variant="secondary">{market === "spot" ? "现货模拟" : "永续 1x"}</Badge>
              </CardTitle>
              <CardDescription className="tabular-nums">
                可用 {money(paperBot.cash)} USDT · 止损 {(paperBot.stoploss * 100).toFixed(0)}%
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={10}
                  step={50}
                  value={orderStake}
                  onChange={(e) => setOrderStake(e.target.value)}
                  className="h-8 text-xs tabular-nums"
                  aria-label="下单金额 USDT"
                />
                <span className="text-xs text-muted-foreground">USDT</span>
              </div>
              <div className="flex flex-wrap gap-1.5 text-[11px]">
                <button
                  type="button"
                  onClick={fillRecommendedStake}
                  className="rounded border px-2 py-0.5 text-primary hover:bg-accent"
                >
                  Aten 建议仓位
                </button>
                {[0.1, 0.25, 0.5].map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => setOrderStake(String(Math.max(10, Math.round(paperBot.cash * r))))}
                    className="rounded border px-2 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    {r * 100}%
                  </button>
                ))}
              </div>
              <div className={market === "futures" ? "grid grid-cols-2 gap-2" : "grid grid-cols-1"}>
                <Button size="sm" className="bg-up text-white hover:bg-up/90" onClick={() => handleQuickOrder("long")}>
                  {market === "spot" ? "模拟买入" : "模拟开多"}
                </Button>
                {market === "futures" && (
                  <Button
                    size="sm"
                    className="bg-down text-white hover:bg-down/90"
                    onClick={() => handleQuickOrder("short")}
                  >
                    模拟开空
                  </Button>
                )}
              </div>
              <p className="text-[11px] text-muted-foreground">
                成交后在 K 线上标注成本线与止损线；拖动成本线可设止盈/止损，拖动止损、止盈线可改价。
              </p>
            </CardContent>
          </Card>

          <Card className="flex-1">
            <Tabs defaultValue="book">
              <CardHeader className="pb-2">
                <TabsList className="w-full">
                  <TabsTrigger value="book" className="flex-1 text-xs">
                    实时盘口深度
                  </TabsTrigger>
                  <TabsTrigger value="trades" className="flex-1 text-xs">
                    实时逐笔成交
                  </TabsTrigger>
                </TabsList>
              </CardHeader>
              <CardContent className="text-xs tabular-nums">
                <TabsContent value="book" className="flex flex-col gap-2">
                  {orderBook && bookStats ? (
                    <>
                      <div className="grid grid-cols-3 text-[11px] text-muted-foreground">
                        <span>价格 (USDT)</span>
                        <span className="text-right">数量</span>
                        <span className="text-right">累计</span>
                      </div>

                      {/* 卖盘（从高到低展示，靠近买一在最下方） */}
                      <div className="flex flex-col gap-0.5">
                        {[...orderBook.asks].slice(0, 8).reverse().map((a, i) => (
                          <div key={`a-${i}`} className="relative grid grid-cols-3 items-center py-0.5">
                            <div
                              className="pointer-events-none absolute inset-y-0 right-0 bg-down-soft/80"
                              style={{ width: `${Math.min(100, (a.total / bookStats.maxLevel) * 100)}%` }}
                            />
                            <span className="relative text-down">{price(a.price)}</span>
                            <span className="relative text-right">{a.qty.toFixed(3)}</span>
                            <span className="relative text-right text-muted-foreground">{a.total.toFixed(2)}</span>
                          </div>
                        ))}
                      </div>

                      {/* 中间最新价与买卖盘比例 */}
                      <div className="my-1 flex flex-col gap-1 border-y py-1.5">
                        <div className="flex items-baseline justify-between">
                          <span className={`text-base font-semibold ${isUp ? "text-up" : "text-down"}`}>
                            {price(displayPrice)}
                          </span>
                          <span className="text-[11px] text-muted-foreground">
                            买盘 {bookStats.bidRatio.toFixed(0)}% / 卖盘 {(100 - bookStats.bidRatio).toFixed(0)}%
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-down-soft">
                          <div className="h-full bg-up transition-all" style={{ width: `${bookStats.bidRatio}%` }} />
                        </div>
                      </div>

                      {/* 买盘 */}
                      <div className="flex flex-col gap-0.5">
                        {orderBook.bids.slice(0, 8).map((b, i) => (
                          <div key={`b-${i}`} className="relative grid grid-cols-3 items-center py-0.5">
                            <div
                              className="pointer-events-none absolute inset-y-0 right-0 bg-up-soft/80"
                              style={{ width: `${Math.min(100, (b.total / bookStats.maxLevel) * 100)}%` }}
                            />
                            <span className="relative text-up">{price(b.price)}</span>
                            <span className="relative text-right">{b.qty.toFixed(3)}</span>
                            <span className="relative text-right text-muted-foreground">{b.total.toFixed(2)}</span>
                          </div>
                        ))}
                      </div>
                    </>
                  ) : (
                    <Skeleton className="h-80 w-full" />
                  )}
                </TabsContent>

                <TabsContent value="trades" className="flex flex-col gap-1">
                  <div className="grid grid-cols-3 pb-1 text-[11px] text-muted-foreground">
                    <span>成交价</span>
                    <span className="text-right">数量</span>
                    <span className="text-right">时间</span>
                  </div>
                  <div className="flex max-h-[360px] flex-col gap-0.5 overflow-y-auto">
                    {recentTrades.map((t) => (
                      <div key={t.id} className="grid grid-cols-3 py-0.5">
                        <span className={t.isBuyerMaker ? "text-down" : "text-up"}>{price(t.price)}</span>
                        <span className="text-right">{t.qty.toFixed(4)}</span>
                        <span className="text-right text-muted-foreground">{fmtClock(t.time)}</span>
                      </div>
                    ))}
                    {recentTrades.length === 0 && <Skeleton className="h-64 w-full" />}
                  </div>
                </TabsContent>
              </CardContent>
            </Tabs>
          </Card>
        </div>
      </div>
    </div>
  )
}
