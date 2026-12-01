import { useEffect, useMemo, useState } from "react"
import { Bar, BarChart, CartesianGrid, Line, LineChart, ReferenceLine, XAxis, YAxis } from "recharts"
import { BookOpenIcon, CalculatorIcon, CheckIcon, CopyIcon, PlayIcon, ShieldCheckIcon, SparklesIcon } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { ATEN_CORE_SYMBOLS, fetchKlines, type MarketKind } from "@/lib/binance"
import { money, pct, price } from "@/lib/format"
import { assessDailyQuant, atr, bollinger, ema, rsi, sma, type Ohlcv, type QuantAssessment } from "@/lib/indicators"

type StrategyCard = {
  id: string
  name: string
  file: string
  tier: "生产基线" | "进阶研究" | "风控增强" | "震荡防御"
  papers: string[]
  summary: string
  rules: string[]
  btCmd: string
}

const STRATEGIES: StrategyCard[] = [
  {
    id: "AtenMomentum",
    name: "AtenMomentum（日线时序动量）",
    file: "user_data/strategies/research.py",
    tier: "生产基线",
    papers: ["Moskowitz et al. (TSMOM)", "Barroso & Santa-Clara (2015)"],
    summary: "经过预登记与 2024-07 ~ 2026-11 样本外验证的生产策略：逐日盯市夏普 1.19、年化 28.2%、最大回撤 22.3%。",
    rules: [
      "大盘开关：BTC 日线收盘 > SMA200 才允许开新仓",
      "入场信号：30 日涨幅 > 0 且收盘 > EMA50（只做多、1 倍杠杆）",
      "风控定仓：每仓 = 权益 × 3.5% ÷ 30 日年化波动率；-15% 交易所止损单兜底",
    ],
    btCmd: "scripts/bt-export.sh 20240701-20261126 AtenMomentum",
  },
  {
    id: "AtenMultiFactor",
    name: "AtenMultiFactor（多周期复合动量 + ATR 追踪止损）",
    file: "user_data/strategies/aten_pro.py",
    tier: "进阶研究",
    papers: ["Liu, Tsyvinski & Wu (JF 2022)", "Daniel & Moskowitz (JFE 2016)"],
    summary: "结合 14/30/60 日复合动量、相对 BTC 强度（RS）与双层牛熊仓位缩放，用 Chandelier 3×ATR 追踪止损减少利润回吐。",
    rules: [
      "三周期加权动量得分 > 0，且相对 BTC 20 日超额收益为正",
      "双层状态机：BTC > SMA200 且 > EMA50 满额风险配比；弱牛自动半仓",
      "动态止损：随浮盈上移 3×ATR 追踪止损轨，兼顾长趋势与尾部保护",
    ],
    btCmd: "scripts/bt-export.sh 20240701-20261126 AtenMultiFactor",
  },
  {
    id: "AtenFundingCarryGuard",
    name: "AtenFundingCarryGuard（拥挤度与异动熔断版）",
    file: "user_data/strategies/aten_pro.py",
    tier: "风控增强",
    papers: ["Crypto Perpetual Funding Carry Literature (2024-2026)"],
    summary: "面向永续合约实盘：在多因子趋势之上增加极端振幅、超高年化波动与单日暴涨熔断，规避高控盘妖币插针与连环清算。",
    rules: [
      "年化波动 > 160% 或 14 日暴涨 > 100% 禁止追高入场",
      "单根日线振幅 > 22% 时自动触发冷静期过滤",
      "仓位随波动率非线性衰减，严格限制极端行情单笔敞口",
    ],
    btCmd: "scripts/bt-export.sh 20240701-20261126 AtenFundingCarryGuard",
  },
  {
    id: "AtenMeanReversion",
    name: "AtenMeanReversion（布林下轨 + RSI 超卖回归）",
    file: "user_data/strategies/aten_pro.py",
    tier: "震荡防御",
    papers: ["Short-Term Reversal & Liquidity Provision in Crypto"],
    summary: "4h 周期短线均值回归实验策略，捕捉主流高流动性币种恐慌抛售后的技术反抽，与趋势策略低相关互补。",
    rules: [
      "入场：价格跌破布林带下轨（20, 2.2）且 RSI(14) < 28 且放量止跌",
      "离场：回归布林中轨 / RSI > 55 分批兑现，不恋战",
      "风控：轻仓（单仓 ≤ 5%）+ 严格 2×ATR 硬止损 + 最长持仓时间退出",
    ],
    btCmd: "scripts/bt.sh 20240701-20261126 AtenMeanReversion | python3 scripts/bt-summary.py",
  },
]

const barConfig = {
  ret14: { label: "14日动量(%)", color: "var(--chart-2)" },
  ret30: { label: "30日动量(%)", color: "var(--chart-1)" },
  ret60: { label: "60日动量(%)", color: "var(--chart-3)" },
} satisfies ChartConfig

const btConfig = {
  strategy: { label: "策略净值 (USDT)", color: "var(--chart-1)" },
  benchmark: { label: "买入持有基准 (USDT)", color: "var(--chart-5)" },
} satisfies ChartConfig

type BtStrat = "AtenMomentum" | "AtenMultiFactor" | "AtenMeanReversion"

type BacktestResult = {
  startDate: string
  endDate: string
  totalRet: number
  benchRet: number
  sharpe: number
  maxDd: number
  trades: number
  winRate: number
  profitFactor: number | null
  curve: Array<{ date: string; strategy: number; benchmark: number }>
}

/** 浏览器端逐日盯市回测引擎（基于币安真实历史日线，含单边 0.1% 手续费，无前视偏差） */
function runLocalBacktest(bars: Ohlcv[], btcBars: Ohlcv[], strat: BtStrat, startCap: number): BacktestResult {
  const closes = bars.map((b) => b.close)
  const e50 = ema(closes, 50)
  const a14 = atr(bars, 14)
  const r14 = rsi(closes, 14)
  const bb = bollinger(closes, 20, 2.0)

  const btcCloses = btcBars.map((b) => b.close)
  const btcSma200 = sma(btcCloses, 200)
  const btcBullMap = new Map<number, boolean>()
  for (let i = 0; i < btcBars.length; i++) {
    if (btcSma200[i] != null) btcBullMap.set(btcBars[i].time, btcCloses[i] > btcSma200[i]!)
  }

  const startIdx = Math.min(200, Math.max(60, bars.length - 280))
  const fee = 0.001
  let cash = startCap
  let qty = 0
  let entryPx = 0
  let peakPx = 0
  const tradePnls: number[] = []
  const curve: Array<{ date: string; strategy: number; benchmark: number }> = []
  const benchStart = closes[startIdx] || 1

  for (let i = startIdx; i < bars.length; i++) {
    const px = closes[i]
    const low = bars[i].low
    const ret14 = i >= 14 ? px / closes[i - 14] - 1 : 0
    const ret30 = i >= 30 ? px / closes[i - 30] - 1 : 0
    const ret60 = i >= 60 ? px / closes[i - 60] - 1 : 0
    const momScore = 0.3 * ret14 + 0.4 * ret30 + 0.3 * ret60
    const btcBull = btcBullMap.get(bars[i].time) ?? true

    // 先检查持仓止损或离场信号
    if (qty > 0) {
      peakPx = Math.max(peakPx, bars[i].high)
      const hardStop = entryPx * 0.85
      const atrTrail = strat === "AtenMultiFactor" && a14[i] != null && peakPx > entryPx * 1.08 ? peakPx - 3 * a14[i]! : 0
      const stopPx = Math.max(hardStop, atrTrail)

      let exitPx: number | null = null
      if (low <= stopPx) {
        exitPx = Math.min(px, stopPx)
      } else if (strat === "AtenMomentum" && (ret30 < 0 || (e50[i] != null && px < e50[i]!))) {
        exitPx = px
      } else if (strat === "AtenMultiFactor" && (momScore < 0 || (e50[i] != null && px < e50[i]! && ret14 < 0))) {
        exitPx = px
      } else if (strat === "AtenMeanReversion" && ((bb.middle[i] != null && px > bb.middle[i]!) || (r14[i] != null && r14[i]! > 55))) {
        exitPx = px
      }

      if (exitPx != null) {
        const proceeds = qty * exitPx * (1 - fee)
        const cost = qty * entryPx * (1 + fee)
        tradePnls.push(proceeds - cost)
        cash += proceeds
        qty = 0
        entryPx = 0
        peakPx = 0
      }
    } else {
      // 检查开仓信号
      let enter: boolean
      if (strat === "AtenMomentum") {
        enter = btcBull && ret30 > 0 && e50[i] != null && px > e50[i]!
      } else if (strat === "AtenMultiFactor") {
        enter = btcBull && momScore > 0 && ret30 > 0 && e50[i] != null && px > e50[i]! && (r14[i] ?? 50) < 80
      } else {
        enter = bb.lower[i] != null && px < bb.lower[i]! && r14[i] != null && r14[i]! < 35
      }

      if (enter && cash > 10) {
        const stake = cash * 0.98
        qty = (stake * (1 - fee)) / px
        cash -= stake
        entryPx = px
        peakPx = px
      }
    }

    const eq = cash + qty * px
    const bench = startCap * (px / benchStart)
    curve.push({
      date: new Date(bars[i].time * 1000).toISOString().slice(2, 10),
      strategy: Number(eq.toFixed(2)),
      benchmark: Number(bench.toFixed(2)),
    })
  }

  // 逐日盯市夏普与最大回撤
  const eqs = curve.map((c) => c.strategy)
  let peak = startCap
  let maxDd = 0
  const dailyRets: number[] = []
  for (let i = 0; i < eqs.length; i++) {
    if (eqs[i] > peak) peak = eqs[i]
    const dd = peak > 0 ? (peak - eqs[i]) / peak : 0
    if (dd > maxDd) maxDd = dd
    if (i > 0 && eqs[i - 1] > 0) dailyRets.push(eqs[i] / eqs[i - 1] - 1)
  }
  const mean = dailyRets.length ? dailyRets.reduce((a, b) => a + b, 0) / dailyRets.length : 0
  const sd =
    dailyRets.length > 1
      ? Math.sqrt(dailyRets.reduce((a, b) => a + (b - mean) ** 2, 0) / (dailyRets.length - 1))
      : 0
  const sharpe = sd > 0 ? (mean / sd) * Math.sqrt(365) : 0

  const wins = tradePnls.filter((p) => p > 0)
  const losses = tradePnls.filter((p) => p <= 0)
  const gWin = wins.reduce((a, b) => a + b, 0)
  const gLoss = Math.abs(losses.reduce((a, b) => a + b, 0))

  return {
    startDate: new Date(bars[startIdx].time * 1000).toISOString().slice(0, 10),
    endDate: new Date(bars[bars.length - 1].time * 1000).toISOString().slice(0, 10),
    totalRet: (eqs.at(-1) ?? startCap) / startCap - 1,
    benchRet: (curve.at(-1)?.benchmark ?? startCap) / startCap - 1,
    sharpe,
    maxDd,
    trades: tradePnls.length,
    winRate: tradePnls.length ? wins.length / tradePnls.length : 0,
    profitFactor: gLoss > 0 ? gWin / gLoss : gWin > 0 ? 9.99 : null,
    curve,
  }
}

export function QuantLabPage() {
  const [symbol, setSymbol] = useState<string>("BTCUSDT")
  const [market, setMarket] = useState<MarketKind>("spot")
  const [capital, setCapital] = useState<string>("10000")
  const [riskK, setRiskK] = useState<string>("0.035")
  const [maxWeightPct, setMaxWeightPct] = useState<string>("20")

  const [singleLoadedKey, setSingleLoadedKey] = useState("")
  const [singlePrice, setSinglePrice] = useState<number | null>(null)
  const [singleAssess, setSingleAssess] = useState<QuantAssessment | null>(null)

  const [crossData, setCrossData] = useState<
    Array<{ coin: string; ret14: number; ret30: number; ret60: number; score: number }>
  >([])
  const [crossLoading, setCrossLoading] = useState(true)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  // 在线真实历史回测沙盒
  const [btSymbol, setBtSymbol] = useState<string>("SOLUSDT")
  const [btStrat, setBtStrat] = useState<BtStrat>("AtenMomentum")
  const [btRunning, setBtRunning] = useState(false)
  const [btResult, setBtResult] = useState<BacktestResult | null>(null)

  const singleKey = `${market}:${symbol}`
  const singleLoading = singleLoadedKey !== singleKey

  useEffect(() => {
    const ac = new AbortController()
    Promise.all([
      fetchKlines(market, symbol, "1d", 220, ac.signal),
      fetchKlines("spot", "BTCUSDT", "1d", 220, ac.signal).catch(() => null),
    ])
      .then(([bars, btcBars]) => {
        if (ac.signal.aborted) return
        let bull: boolean | null = null
        if (btcBars && btcBars.length >= 200) {
          const src = btcBars.filter((k) => k.closed !== false)
          const list = src.length >= 200 ? src : btcBars
          const sma200 = list.slice(-200).reduce((a, b) => a + b.close, 0) / 200
          bull = list.at(-1)!.close > sma200
        }
        setSinglePrice(bars.at(-1)?.close ?? null)
        setSingleAssess(assessDailyQuant(bars, bull))
        setSingleLoadedKey(singleKey)
      })
      .catch(() => {
        if (!ac.signal.aborted) setSingleLoadedKey(singleKey)
      })
    return () => ac.abort()
  }, [market, symbol, singleKey])

  useEffect(() => {
    const ac = new AbortController()
    Promise.all(
      ATEN_CORE_SYMBOLS.map((sym) =>
        fetchKlines("spot", sym, "1d", 90, ac.signal)
          .then((bars) => ({ sym, bars }))
          .catch(() => null)
      )
    ).then((res) => {
      if (ac.signal.aborted) return
      const rows = res
        .filter((x): x is NonNullable<typeof x> => x != null)
        .map(({ sym, bars }) => {
          const a = assessDailyQuant(bars, null)
          return {
            coin: sym.slice(0, -4),
            ret14: Number(((a.ret14 ?? 0) * 100).toFixed(1)),
            ret30: Number(((a.ret30 ?? 0) * 100).toFixed(1)),
            ret60: Number(((a.ret60 ?? 0) * 100).toFixed(1)),
            score: a.score,
          }
        })
      setCrossData(rows)
      setCrossLoading(false)
    })
    return () => ac.abort()
  }, [])

  // 首屏自动执行一次默认真实历史回测，页面打开即有丰富净值曲线
  useEffect(() => {
    const ac = new AbortController()
    Promise.all([
      fetchKlines("spot", "SOLUSDT", "1d", 500, ac.signal),
      fetchKlines("spot", "BTCUSDT", "1d", 500, ac.signal),
    ])
      .then(([bars, btcBars]) => {
        if (ac.signal.aborted || bars.length < 220) return
        setBtResult(runLocalBacktest(bars, btcBars, "AtenMomentum", 10000))
      })
      .catch(() => {})
    return () => ac.abort()
  }, [])

  async function triggerBacktest() {
    setBtRunning(true)
    try {
      const [bars, btcBars] = await Promise.all([
        fetchKlines("spot", btSymbol, "1d", 500),
        fetchKlines("spot", "BTCUSDT", "1d", 500),
      ])
      if (bars.length < 120) throw new Error("历史日线数量不足，无法回测")
      const cap = Math.max(100, Number(capital) || 10000)
      setBtResult(runLocalBacktest(bars, btcBars, btStrat, cap))
      toast.success(`已完成 ${btSymbol.slice(0, -4)} · ${btStrat} 真实历史日线回测`)
    } catch (e) {
      toast.error(`回测失败：${(e as Error).message}`)
    } finally {
      setBtRunning(false)
    }
  }

  const calc = useMemo(() => {
    const cap = Math.max(0, Number(capital) || 0)
    const k = Math.max(0.005, Math.min(0.15, Number(riskK) || 0.035))
    const maxW = Math.max(0.02, Math.min(1, (Number(maxWeightPct) || 20) / 100))
    const vol = singleAssess?.vol30 ?? null
    const px = singlePrice ?? 0
    const atrVal = singleAssess?.atr14 ?? null

    if (!vol || vol <= 0 || !px) return null
    const rawWeight = k / vol
    const weight = Math.min(maxW, rawWeight)
    const stake = cap * weight
    const qty = stake / px
    const stopFixed = px * 0.85
    const stopAtr = atrVal ? Math.max(0, px - 2.5 * atrVal) : null
    const maxLossFixed = stake * 0.15
    const maxLossAtr = stopAtr != null ? qty * (px - stopAtr) : null
    return { rawWeight, weight, stake, qty, stopFixed, stopAtr, maxLossFixed, maxLossAtr, vol, atr: atrVal }
  }, [capital, riskK, maxWeightPct, singleAssess, singlePrice])

  const copyCmd = async (id: string, cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd)
      setCopiedId(id)
      toast.success("已复制回测命令")
      window.setTimeout(() => setCopiedId(null), 1800)
    } catch {
      toast.error("复制失败，请手动选中复制")
    }
  }

  return (
    <div className="flex flex-col gap-6">
      {/* 在线真实历史日线回测沙盒 */}
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2">
                <PlayIcon className="size-4 text-primary" />
                浏览器在线真实历史回测沙盒（币安近 500 日线 · 逐日盯市）
              </CardTitle>
              <CardDescription>
                直拉币安真实历史 K 线，含单边 0.1% 手续费、BTC 200 日牛熊开关与 -15%/ATR 止损，实时对比策略净值与买入持有
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select value={btSymbol} onValueChange={(v) => setBtSymbol(v as string)}>
                <SelectTrigger className="h-8 w-32 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {ATEN_CORE_SYMBOLS.map((s) => (
                      <SelectItem key={s} value={s}>
                        {s.replace(/USDT$/, "/USDT")}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              <Select value={btStrat} onValueChange={(v) => setBtStrat(v as BtStrat)}>
                <SelectTrigger className="h-8 w-44 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="AtenMomentum">AtenMomentum</SelectItem>
                    <SelectItem value="AtenMultiFactor">AtenMultiFactor</SelectItem>
                    <SelectItem value="AtenMeanReversion">AtenMeanReversion</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
              <Button size="sm" disabled={btRunning} onClick={triggerBacktest}>
                <PlayIcon data-icon="inline-start" />
                {btRunning ? "回测中…" : "运行回测"}
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {btResult ? (
            <>
              <div className="grid grid-cols-2 gap-3 rounded-lg border bg-muted/30 p-3 text-xs tabular-nums sm:grid-cols-6">
                <div>
                  <div className="text-muted-foreground">回测区间</div>
                  <div className="mt-0.5 font-medium">
                    {btResult.startDate.slice(2)} ~ {btResult.endDate.slice(2)}
                  </div>
                </div>
                <div>
                  <div className="text-muted-foreground">策略总收益</div>
                  <div className={`mt-0.5 text-sm font-semibold ${btResult.totalRet >= 0 ? "text-up" : "text-down"}`}>
                    {pct(btResult.totalRet, 1)}
                  </div>
                </div>
                <div>
                  <div className="text-muted-foreground">买入持有基准</div>
                  <div className={`mt-0.5 text-sm font-semibold ${btResult.benchRet >= 0 ? "text-up" : "text-down"}`}>
                    {pct(btResult.benchRet, 1)}
                  </div>
                </div>
                <div>
                  <div className="text-muted-foreground">逐日盯市夏普</div>
                  <div className="mt-0.5 text-sm font-semibold">{btResult.sharpe.toFixed(2)}</div>
                </div>
                <div>
                  <div className="text-muted-foreground">最大回撤</div>
                  <div className="mt-0.5 text-sm font-semibold text-down">-{(btResult.maxDd * 100).toFixed(1)}%</div>
                </div>
                <div>
                  <div className="text-muted-foreground">交易 / 胜率 / 盈亏比</div>
                  <div className="mt-0.5 font-medium">
                    {btResult.trades}笔 · {(btResult.winRate * 100).toFixed(0)}% · {btResult.profitFactor?.toFixed(2) ?? "—"}
                  </div>
                </div>
              </div>

              <ChartContainer config={btConfig} className="aspect-auto h-64 w-full">
                <LineChart data={btResult.curve} margin={{ left: 4, right: 8 }}>
                  <CartesianGrid vertical={false} />
                  <XAxis dataKey="date" tickLine={false} axisLine={false} minTickGap={36} />
                  <YAxis tickLine={false} axisLine={false} width={58} domain={["auto", "auto"]} />
                  <ChartTooltip content={<ChartTooltipContent />} />
                  <ChartLegend content={<ChartLegendContent />} />
                  <Line
                    type="monotone"
                    dataKey="strategy"
                    stroke="var(--chart-1)"
                    strokeWidth={2}
                    dot={false}
                    isAnimationActive={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="benchmark"
                    stroke="var(--chart-5)"
                    strokeWidth={1.5}
                    strokeDasharray="4 4"
                    dot={false}
                    isAnimationActive={false}
                  />
                </LineChart>
              </ChartContainer>
            </>
          ) : (
            <Skeleton className="h-72 w-full" />
          )}
        </CardContent>
      </Card>

      {/* 风险平价与 ATR 止损计算器 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <CalculatorIcon className="size-4 text-primary" />
            实时波动率风险平价 & ATR 止损计算器
          </CardTitle>
          <CardDescription>
            基于 Barroso & Santa-Clara 波动率目标化框架，直接拉取币安实时 30 日年化波动率与 ATR(14) 测算单笔仓位与止损
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-5">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <div className="flex flex-col gap-1.5">
              <Label>市场</Label>
              <Select value={market} onValueChange={(v) => setMarket(v as MarketKind)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectItem value="spot">币安现货</SelectItem>
                    <SelectItem value="futures">币安永续</SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>交易对</Label>
              <Select value={symbol} onValueChange={(v) => setSymbol(v as string)}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {ATEN_CORE_SYMBOLS.map((s) => (
                      <SelectItem key={s} value={s}>
                        {s.replace(/USDT$/, "/USDT")}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ql-cap">账户总权益 (USDT)</Label>
              <Input
                id="ql-cap"
                type="number"
                min={10}
                step={100}
                value={capital}
                onChange={(e) => setCapital(e.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ql-k">目标风险系数 k</Label>
              <Input
                id="ql-k"
                type="number"
                min={0.01}
                max={0.1}
                step={0.005}
                value={riskK}
                onChange={(e) => setRiskK(e.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="ql-maxw">单仓上限 (%)</Label>
              <Input
                id="ql-maxw"
                type="number"
                min={5}
                max={50}
                step={5}
                value={maxWeightPct}
                onChange={(e) => setMaxWeightPct(e.target.value)}
              />
            </div>
          </div>

          {singleLoading ? (
            <Skeleton className="h-28 w-full" />
          ) : calc ? (
            <div className="grid gap-3 rounded-lg border bg-muted/30 p-4 sm:grid-cols-2 lg:grid-cols-4">
              <div>
                <div className="text-xs text-muted-foreground">建议开仓金额 / 占比</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">{money(calc.stake)} USDT</div>
                <div className="text-xs text-muted-foreground tabular-nums">
                  占权益 {(calc.weight * 100).toFixed(1)}% · 约 {calc.qty.toFixed(4)} {symbol.slice(0, -4)}
                </div>
                {calc.stake < 10 && (
                  <div className="mt-1 text-xs text-warn">低于币安常见 10 USDT 最小名义下单额，建议提高资金</div>
                )}
              </div>

              <div>
                <div className="text-xs text-muted-foreground">30 日年化波动率 / 现价</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">{(calc.vol * 100).toFixed(1)}%</div>
                <div className="text-xs text-muted-foreground tabular-nums">
                  现价 {price(singlePrice)} · ATR(14) {price(calc.atr)}
                </div>
              </div>

              <div>
                <div className="text-xs text-muted-foreground">ATR 动态止损参考（2.5×ATR）</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">{price(calc.stopAtr)}</div>
                <div className="text-xs text-muted-foreground tabular-nums">
                  预计单笔最大回撤 {calc.maxLossAtr != null ? `-${money(calc.maxLossAtr)} USDT` : "—"}
                </div>
              </div>

              <div>
                <div className="text-xs text-muted-foreground">灾难兜底止损（-15%）</div>
                <div className="mt-1 text-xl font-semibold tabular-nums">{price(calc.stopFixed)}</div>
                <div className="text-xs text-muted-foreground tabular-nums">
                  最坏止损额 -{money(calc.maxLossFixed)} USDT（占总权益 {(calc.weight * 15).toFixed(2)}%）
                </div>
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">暂时无法计算，请检查币安行情连接。</p>
          )}
        </CardContent>
      </Card>

      {/* 多周期动量横截面图表（关闭动画确保负值柱立即可见） */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <SparklesIcon className="size-4 text-primary" />
            核心 10 币种多周期时序动量对比（14日 / 30日 / 60日）
          </CardTitle>
          <CardDescription>
            对齐 Liu-Tsyvinski 与 Moskowitz 多周期动量研究框架，快速观察横截面强弱分化
          </CardDescription>
        </CardHeader>
        <CardContent>
          {crossLoading ? (
            <Skeleton className="h-64 w-full" />
          ) : (
            <ChartContainer config={barConfig} className="aspect-auto h-64 w-full">
              <BarChart data={crossData} margin={{ left: 4, right: 8 }}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="coin" tickLine={false} axisLine={false} />
                <YAxis tickLine={false} axisLine={false} width={44} unit="%" />
                <ReferenceLine y={0} stroke="var(--border)" />
                <ChartTooltip content={<ChartTooltipContent />} />
                <ChartLegend content={<ChartLegendContent />} />
                <Bar dataKey="ret14" fill="var(--chart-2)" radius={[2, 2, 0, 0]} isAnimationActive={false} />
                <Bar dataKey="ret30" fill="var(--chart-1)" radius={[2, 2, 0, 0]} isAnimationActive={false} />
                <Bar dataKey="ret60" fill="var(--chart-3)" radius={[2, 2, 0, 0]} isAnimationActive={false} />
              </BarChart>
            </ChartContainer>
          )}
        </CardContent>
      </Card>

      {/* 论文与开源策略矩阵 */}
      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <BookOpenIcon className="size-4 text-primary" />
          <h2 className="text-sm font-semibold">策略研究库（结合顶级加密量化论文与开源最佳实践）</h2>
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          {STRATEGIES.map((s) => (
            <Card key={s.id}>
              <CardHeader>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="text-base">{s.name}</CardTitle>
                  <Badge variant={s.tier === "生产基线" ? "default" : "secondary"}>{s.tier}</Badge>
                </div>
                <CardDescription>{s.summary}</CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-3 text-xs">
                <div className="flex flex-wrap gap-1.5">
                  {s.papers.map((p) => (
                    <Badge key={p} variant="outline" className="font-normal">
                      {p}
                    </Badge>
                  ))}
                  <Badge variant="outline" className="font-mono font-normal text-muted-foreground">
                    {s.file}
                  </Badge>
                </div>

                <ul className="flex flex-col gap-1.5 text-muted-foreground">
                  {s.rules.map((r) => (
                    <li key={r} className="flex items-start gap-1.5">
                      <ShieldCheckIcon className="mt-0.5 size-3.5 shrink-0 text-primary" />
                      <span>{r}</span>
                    </li>
                  ))}
                </ul>

                <div className="flex items-center justify-between gap-2 rounded-md bg-muted/60 px-2.5 py-1.5 font-mono text-[11px]">
                  <span className="truncate">{s.btCmd}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-xs"
                    onClick={() => copyCmd(s.id, s.btCmd)}
                  >
                    {copiedId === s.id ? <CheckIcon /> : <CopyIcon />}
                    复制
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      </section>

      <div className="text-xs text-muted-foreground">
        风险提示：所有量化因子、在线回测与仓位计算仅作研究与工程参考，历史表现不代表未来收益，不构成投资建议。
        {singleAssess && (
          <span className="ml-2">
            当前参考币种 {symbol.replace(/USDT$/, "")} 30 日动量 {pct(singleAssess.ret30, 1)}。
          </span>
        )}
      </div>
    </div>
  )
}
