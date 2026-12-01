import { useEffect, useMemo, useRef, useState } from "react"
import {
  AlertTriangleIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  CandlestickChartIcon,
  RadioIcon,
  RefreshCwIcon,
  SearchIcon,
  ShieldAlertIcon,
  TrendingDownIcon,
  TrendingUpIcon,
} from "lucide-react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  ATEN_CORE_SYMBOLS,
  compactUsd,
  fetchAllTickers,
  fetchKlines,
  subscribeAllMiniTickers,
  type MarketKind,
  type MarketTicker,
  type StreamStatus,
} from "@/lib/binance"
import { pct, price } from "@/lib/format"
import { assessDailyQuant, type QuantAssessment } from "@/lib/indicators"

type FilterTab = "core" | "volume" | "gainers" | "losers" | "anomaly" | "funding"
type SortKey = "quoteVolume" | "changePercent" | "price" | "fundingRate"

const CORE_SET = new Set<string>(ATEN_CORE_SYMBOLS)

function isAnomaly(t: MarketTicker): boolean {
  const amp = t.low24h > 0 ? (t.high24h - t.low24h) / t.low24h : 0
  return (
    Math.abs(t.changePercent) >= 35 ||
    amp >= 0.45 ||
    (t.fundingRate != null && Math.abs(t.fundingRate) >= 0.001)
  )
}

function navigateToChart(sym: string, market: MarketKind) {
  window.location.hash = `#/chart?symbol=${encodeURIComponent(sym)}&market=${market}`
}

function SortIcon({ active, desc }: { active: boolean; desc: boolean }) {
  if (!active) return null
  return desc ? <ArrowDownIcon className="inline size-3" /> : <ArrowUpIcon className="inline size-3" />
}

export function MarketPage() {
  const [market, setMarket] = useState<MarketKind>("spot")
  const [tab, setTab] = useState<FilterTab>("volume")
  const [search, setSearch] = useState("")
  const [sortKey, setSortKey] = useState<SortKey>("quoteVolume")
  const [sortDesc, setSortDesc] = useState(true)

  const [tickers, setTickers] = useState<MarketTicker[]>([])
  const [loadedKey, setLoadedKey] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [streamStatus, setStreamStatus] = useState<StreamStatus>("connecting")
  const [nonce, setNonce] = useState(0)

  const [btcRegime, setBtcRegime] = useState<{ close: number; sma200: number; bull: boolean } | null>(null)
  const [coreAssessments, setCoreAssessments] = useState<Record<string, QuantAssessment>>({})
  const flashTimersRef = useRef<number | undefined>(undefined)

  const requestKey = `${market}:${nonce}`
  const loading = loadedKey !== requestKey

  // 拉取全市场 24h 行情
  useEffect(() => {
    const ac = new AbortController()
    fetchAllTickers(market, ac.signal)
      .then((list) => {
        if (ac.signal.aborted) return
        setError(null)
        setTickers(list)
        setLoadedKey(requestKey)
      })
      .catch((err: Error) => {
        if (ac.signal.aborted) return
        setError(err.message)
        setLoadedKey(requestKey)
      })
    return () => ac.abort()
  }, [market, nonce, requestKey])

  // 订阅全市场 WebSocket 实时推流，秒级更新价格与涨跌幅
  useEffect(() => {
    const unsub = subscribeAllMiniTickers(
      market,
      (updates) => {
        const map = new Map(updates.map((u) => [u.symbol, u]))
        setTickers((prev) => {
          if (prev.length === 0) return prev
          let changed = false
          const next = prev.map((t) => {
            const u = map.get(t.symbol)
            if (!u) return t
            changed = true
            const changePercent = u.open24h > 0 ? ((u.price - u.open24h) / u.open24h) * 100 : t.changePercent
            const flash: MarketTicker["flash"] =
              u.price > t.price ? "up" : u.price < t.price ? "down" : t.flash ?? null
            return {
              ...t,
              price: u.price,
              changePercent,
              high24h: u.high24h || t.high24h,
              low24h: u.low24h || t.low24h,
              quoteVolume: u.quoteVolume || t.quoteVolume,
              flash,
            }
          })
          return changed ? next : prev
        })
        if (flashTimersRef.current != null) window.clearTimeout(flashTimersRef.current)
        flashTimersRef.current = window.setTimeout(() => {
          setTickers((prev) => prev.map((t) => (t.flash ? { ...t, flash: null } : t)))
        }, 700)
      },
      setStreamStatus
    )
    return () => {
      unsub()
      if (flashTimersRef.current != null) window.clearTimeout(flashTimersRef.current)
    }
  }, [market])

  // 拉取核心 10 币种日线以计算实时 BTC 牛熊过滤与策略信号矩阵
  useEffect(() => {
    const ac = new AbortController()
    Promise.all(
      ATEN_CORE_SYMBOLS.map((sym) =>
        fetchKlines("spot", sym, "1d", 220, ac.signal)
          .then((bars) => ({ sym, bars }))
          .catch(() => null)
      )
    ).then((results) => {
      if (ac.signal.aborted) return
      const valid = results.filter((r): r is { sym: (typeof ATEN_CORE_SYMBOLS)[number]; bars: Awaited<ReturnType<typeof fetchKlines>> } => r != null)
      const btcBars = valid.find((v) => v.sym === "BTCUSDT")?.bars
      let bull: boolean | null = null
      if (btcBars && btcBars.length >= 200) {
        const closed = btcBars.filter((k) => k.closed !== false)
        const src = closed.length >= 200 ? closed : btcBars
        const sma200 = src.slice(-200).reduce((a, b) => a + b.close, 0) / 200
        const close = src.at(-1)!.close
        bull = close > sma200
        setBtcRegime({ close, sma200, bull })
      }
      const next: Record<string, QuantAssessment> = {}
      for (const v of valid) {
        next[v.sym] = assessDailyQuant(v.bars, bull)
      }
      setCoreAssessments(next)
    })
    return () => ac.abort()
  }, [nonce])

  const breadth = useMemo(() => {
    let up = 0
    let down = 0
    let totalVol = 0
    let anomalyCount = 0
    let fundingSum = 0
    let fundingCnt = 0
    for (const t of tickers) {
      if (t.changePercent > 0) up += 1
      else if (t.changePercent < 0) down += 1
      totalVol += t.quoteVolume
      if (isAnomaly(t)) anomalyCount += 1
      if (t.fundingRate != null) {
        fundingSum += t.fundingRate
        fundingCnt += 1
      }
    }
    return {
      up,
      down,
      total: tickers.length,
      upRatio: tickers.length ? (up / tickers.length) * 100 : 50,
      totalVol,
      anomalyCount,
      avgFunding: fundingCnt ? fundingSum / fundingCnt : null,
    }
  }, [tickers])

  const coreCards = useMemo(() => {
    const map = new Map(tickers.map((t) => [t.symbol, t]))
    return ATEN_CORE_SYMBOLS.map((sym) => ({
      symbol: sym,
      ticker: map.get(sym),
      assess: coreAssessments[sym],
    }))
  }, [tickers, coreAssessments])

  const rows = useMemo(() => {
    const q = search.trim().toUpperCase()
    let list = tickers
    if (q) {
      list = list.filter((t) => t.symbol.includes(q) || t.base.includes(q))
    } else if (tab === "core") {
      list = list.filter((t) => CORE_SET.has(t.symbol))
    } else if (tab === "anomaly") {
      list = list.filter(isAnomaly)
    } else if (tab === "gainers") {
      list = [...list].filter((t) => t.quoteVolume >= 1_000_000).sort((a, b) => b.changePercent - a.changePercent)
    } else if (tab === "losers") {
      list = [...list].filter((t) => t.quoteVolume >= 1_000_000).sort((a, b) => a.changePercent - b.changePercent)
    } else if (tab === "funding" && market === "futures") {
      list = [...list].sort((a, b) => Math.abs(b.fundingRate ?? 0) - Math.abs(a.fundingRate ?? 0))
    }

    if (q || tab === "volume" || tab === "core" || tab === "anomaly") {
      list = [...list].sort((a, b) => {
        const av = sortKey === "fundingRate" ? (a.fundingRate ?? -999) : a[sortKey]
        const bv = sortKey === "fundingRate" ? (b.fundingRate ?? -999) : b[sortKey]
        return sortDesc ? bv - av : av - bv
      })
    }

    return list.slice(0, 80)
  }, [tickers, search, tab, sortKey, sortDesc, market])

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDesc((d) => !d)
    else {
      setSortKey(key)
      setSortDesc(true)
    }
  }

  const openChart = (sym: string) => {
    navigateToChart(sym, market)
  }

  return (
    <div className="flex flex-col gap-6">
      {/* 顶部宏观状态与市场脉搏 */}
      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>BTC 牛熊总开关（200日均线）</CardDescription>
            <CardTitle className="flex items-center gap-2 text-lg">
              {btcRegime ? (
                <>
                  <Badge className={btcRegime.bull ? "bg-up-soft text-up" : "bg-down-soft text-down"}>
                    {btcRegime.bull ? "牛市 · 允许开多" : "熊市 · 空仓保护"}
                  </Badge>
                  <span className="text-sm font-medium tabular-nums text-muted-foreground">
                    {pct(btcRegime.close / btcRegime.sma200 - 1, 1)}
                  </span>
                </>
              ) : (
                <Skeleton className="h-6 w-32" />
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground tabular-nums">
            {btcRegime ? `BTC 日收 ${price(btcRegime.close)} / SMA200 ${price(btcRegime.sma200)}` : "正在计算日线均线…"}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>市场涨跌广度（{market === "spot" ? "现货" : "永续"}）</CardDescription>
            <CardTitle className="flex items-baseline gap-2 text-lg tabular-nums">
              <span className="text-up">{breadth.up} 涨</span>
              <span className="text-muted-foreground">/</span>
              <span className="text-down">{breadth.down} 跌</span>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-down-soft">
              <div className="h-full bg-up transition-all" style={{ width: `${breadth.upRatio.toFixed(1)}%` }} />
            </div>
            <div className="mt-1 text-xs text-muted-foreground tabular-nums">
              上涨占比 {breadth.upRatio.toFixed(1)}% · 共 {breadth.total} 个 USDT 交易对
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>24h 聚合流动性</CardDescription>
            <CardTitle className="text-lg tabular-nums">{compactUsd(breadth.totalVol)}</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground tabular-nums">
            {market === "futures" && breadth.avgFunding != null
              ? `全市场平均资金费率 ${(breadth.avgFunding * 100).toFixed(4)}%`
              : "已剔除稳定币与杠杆代币"}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardDescription>实时异动与流状态</CardDescription>
            <CardTitle className="flex items-center gap-2 text-lg">
              {streamStatus === "live" ? (
                <Badge className="bg-up-soft text-up">
                  <RadioIcon className="animate-pulse" />
                  实时推流
                </Badge>
              ) : (
                <Badge variant="secondary">轮询 / 连接中</Badge>
              )}
              {breadth.anomalyCount > 0 && (
                <Badge className="bg-warn-soft text-warn">
                  <AlertTriangleIcon />
                  {breadth.anomalyCount} 异动
                </Badge>
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">
            单日涨跌 ≥ 35% 或振幅 ≥ 45% 自动标红警示
          </CardContent>
        </Card>
      </section>

      {error && (
        <Alert variant="destructive">
          <AlertTitle>币安行情拉取失败</AlertTitle>
          <AlertDescription className="flex items-center gap-3">
            <span>{error}</span>
            <Button size="sm" variant="outline" onClick={() => setNonce((n) => n + 1)}>
              重试
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {/* Aten 核心 10 币种实时看板 */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">Aten 核心 10 币种实时行情与策略信号</h2>
            <p className="text-xs text-muted-foreground">点击任意卡片直达多周期实时 K 线涨跌图</p>
          </div>
          <Button variant="ghost" size="sm" onClick={() => setNonce((n) => n + 1)}>
            <RefreshCwIcon data-icon="inline-start" />
            刷新因子
          </Button>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {coreCards.map(({ symbol, ticker, assess }) => {
            const up = (ticker?.changePercent ?? 0) >= 0
            const flashCls =
              ticker?.flash === "up"
                ? "ring-1 ring-up/40"
                : ticker?.flash === "down"
                  ? "ring-1 ring-down/40"
                  : ""
            return (
              <button
                key={symbol}
                type="button"
                onClick={() => openChart(symbol)}
                className={`group flex flex-col gap-2 rounded-xl border bg-card p-3 text-left transition-all hover:border-primary/40 hover:shadow-xs ${flashCls}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold tracking-tight">{symbol.slice(0, -4)}</span>
                  {assess ? (
                    <Badge className={assess.atenState === "入场" ? "bg-up-soft text-up" : "bg-muted text-muted-foreground"}>
                      {assess.atenState}
                    </Badge>
                  ) : (
                    <span className="text-[11px] text-muted-foreground">…</span>
                  )}
                </div>
                <div className="flex items-baseline justify-between gap-2 tabular-nums">
                  <span className="text-base font-semibold">
                    {ticker ? price(ticker.price) : <Skeleton className="h-5 w-16" />}
                  </span>
                  {ticker && (
                    <span className={`text-xs font-medium ${up ? "text-up" : "text-down"}`}>
                      {up ? "+" : ""}
                      {ticker.changePercent.toFixed(2)}%
                    </span>
                  )}
                </div>
                <div className="flex items-center justify-between border-t pt-1.5 text-[11px] text-muted-foreground tabular-nums">
                  <span>30日 {assess ? pct(assess.ret30, 1) : "—"}</span>
                  <span>评分 {assess ? `${assess.score}` : "—"}</span>
                </div>
              </button>
            )
          })}
        </div>
      </section>

      {/* 全市场币安实时涨跌表 */}
      <Card>
        <CardHeader className="gap-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle>全市场实时涨跌与异动扫描</CardTitle>
              <CardDescription>
                直连币安 {market === "spot" ? "现货" : "U 本位永续合约"} 行情，支持搜索任意山寨币查看实时 K 线与风险提示
              </CardDescription>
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
                    onClick={() => {
                      setMarket(m.id)
                      if (m.id === "spot" && tab === "funding") setTab("volume")
                    }}
                    className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                      market === m.id ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              <div className="relative w-48 sm:w-56">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="搜索币种如 SOL / EVAA"
                  className="h-8 pl-8 text-xs"
                  aria-label="筛选币种"
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: "volume", label: "成交额榜" },
                { id: "core", label: "核心 10 币" },
                { id: "gainers", label: "24h 涨幅榜", icon: TrendingUpIcon },
                { id: "losers", label: "24h 跌幅榜", icon: TrendingDownIcon },
                { id: "anomaly", label: `高波动异动 (${breadth.anomalyCount})`, icon: ShieldAlertIcon },
                ...(market === "futures" ? [{ id: "funding" as const, label: "资金费率极值" }] : []),
              ] as const
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                  tab === t.id
                    ? "border-primary/40 bg-primary/10 text-primary"
                    : "border-border text-muted-foreground hover:text-foreground"
                }`}
              >
                {"icon" in t && t.icon && <t.icon className="size-3.5" />}
                {t.label}
              </button>
            ))}
          </div>
        </CardHeader>

        <CardContent>
          {loading && tickers.length === 0 ? (
            <Skeleton className="h-96 w-full" />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>交易对</TableHead>
                    <TableHead className="cursor-pointer text-right" onClick={() => toggleSort("price")}>
                      最新价 <SortIcon active={sortKey === "price"} desc={sortDesc} />
                    </TableHead>
                    <TableHead className="cursor-pointer text-right" onClick={() => toggleSort("changePercent")}>
                      24h 涨跌 <SortIcon active={sortKey === "changePercent"} desc={sortDesc} />
                    </TableHead>
                    <TableHead className="hidden text-right md:table-cell">24h 区间 / 振幅</TableHead>
                    <TableHead className="cursor-pointer text-right" onClick={() => toggleSort("quoteVolume")}>
                      24h 成交额 <SortIcon active={sortKey === "quoteVolume"} desc={sortDesc} />
                    </TableHead>
                    {market === "futures" && (
                      <TableHead className="cursor-pointer text-right" onClick={() => toggleSort("fundingRate")}>
                        资金费率 <SortIcon active={sortKey === "fundingRate"} desc={sortDesc} />
                      </TableHead>
                    )}
                    <TableHead className="text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((t) => {
                    const up = t.changePercent >= 0
                    const amp = t.low24h > 0 ? ((t.high24h - t.low24h) / t.low24h) * 100 : 0
                    const warn = isAnomaly(t)
                    return (
                      <TableRow
                        key={t.symbol}
                        className="cursor-pointer hover:bg-muted/40"
                        onClick={() => openChart(t.symbol)}
                      >
                        <TableCell>
                          <div className="flex items-center gap-2">
                            <span className="font-medium">{t.base}/USDT</span>
                            {CORE_SET.has(t.symbol) && <Badge variant="secondary">核心</Badge>}
                            {warn && (
                              <Badge className="bg-warn-soft text-warn" title="高波动或资金费率异常，谨防插针与多空双杀">
                                高波动
                              </Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell
                          className={`text-right font-medium tabular-nums transition-colors ${
                            t.flash === "up" ? "text-up" : t.flash === "down" ? "text-down" : ""
                          }`}
                        >
                          {price(t.price)}
                        </TableCell>
                        <TableCell className={`text-right font-medium tabular-nums ${up ? "text-up" : "text-down"}`}>
                          {up ? "+" : ""}
                          {t.changePercent.toFixed(2)}%
                        </TableCell>
                        <TableCell className="hidden text-right text-xs text-muted-foreground tabular-nums md:table-cell">
                          {price(t.low24h)} ~ {price(t.high24h)} ({amp.toFixed(1)}%)
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{compactUsd(t.quoteVolume)}</TableCell>
                        {market === "futures" && (
                          <TableCell
                            className={`text-right tabular-nums ${
                              (t.fundingRate ?? 0) >= 0.001 || (t.fundingRate ?? 0) <= -0.001
                                ? "font-semibold text-warn"
                                : (t.fundingRate ?? 0) >= 0
                                  ? "text-up"
                                  : "text-down"
                            }`}
                          >
                            {t.fundingRate != null ? `${(t.fundingRate * 100).toFixed(4)}%` : "—"}
                          </TableCell>
                        )}
                        <TableCell className="text-right">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={(e) => {
                              e.stopPropagation()
                              openChart(t.symbol)
                            }}
                          >
                            <CandlestickChartIcon data-icon="inline-start" />
                            K 线
                          </Button>
                        </TableCell>
                      </TableRow>
                    )
                  })}
                  {rows.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={market === "futures" ? 7 : 6} className="py-10 text-center text-muted-foreground">
                        没有匹配的交易对
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
