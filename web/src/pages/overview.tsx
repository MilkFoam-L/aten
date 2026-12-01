import { useEffect, useState } from "react"
import { Area, AreaChart, Bar, BarChart, CartesianGrid, ReferenceLine, XAxis, YAxis } from "recharts"
import { CandlestickChartIcon, PlugZapIcon, ScanSearchIcon } from "lucide-react"
import { toast } from "sonner"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartContainer, ChartLegend, ChartLegendContent, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import { Skeleton } from "@/components/ui/skeleton"
import { Pnl } from "@/components/pnl"
import { SignalBoard } from "@/components/signal-board"
import { TradeTable, type BotTrade } from "@/components/trade-table"
import { usePoll } from "@/hooks/use-poll"
import { allBots, api, botLabel, BOTS, isBackendOnline, recheckBackend, snapshot, type Daily, type Snapshot } from "@/lib/api"
import { money, pct } from "@/lib/format"
import { getPaperDaily, getPaperSnapshot, PAPER_CHANGE_EVENT, paperRunStrategyScan } from "@/lib/paper-bot"

const STATE: Record<string, { text: string; className: string }> = {
  running: { text: "运行中", className: "bg-up-soft text-up" },
  paused: { text: "暂停开仓", className: "bg-warn-soft text-warn" },
  stopped: { text: "已停止", className: "bg-muted text-muted-foreground" },
}

function Metric({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-sm font-medium tabular-nums">{children}</span>
    </div>
  )
}

function BotCard({ s }: { s: Snapshot }) {
  const st = STATE[s.config.state] ?? STATE.stopped
  const { profit } = s
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          {botLabel(s.bot)}
          <Badge className={st.className}>{st.text}</Badge>
        </CardTitle>
        <CardDescription>
          {s.config.exchange} · {s.config.strategy} · {s.config.timeframe}
        </CardDescription>
        <CardAction>
          {s.config.dry_run ? <Badge variant="secondary">模拟盘</Badge> : <Badge variant="destructive">● 实盘</Badge>}
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div>
          <div className="text-xs text-muted-foreground">账户权益 ({s.balance.stake})</div>
          <div className="text-2xl font-semibold tracking-tight tabular-nums">{money(s.balance.total)}</div>
          <Pnl className="text-sm" value={profit.profit_all_coin} ratio={profit.profit_all_ratio} />
        </div>
        <div className="grid grid-cols-3 gap-3 border-t pt-3">
          <Metric label="持仓">
            {s.open.length} / {s.config.max_open_trades}
          </Metric>
          <Metric label="已平仓">{profit.closed_trade_count}</Metric>
          <Metric label="胜率">{profit.closed_trade_count ? pct(profit.winrate, 1).replace("+", "") : "—"}</Metric>
          <Metric label="最大回撤">{profit.closed_trade_count ? pct(-profit.max_drawdown) : "—"}</Metric>
          <Metric label="盈亏比">{profit.profit_factor?.toFixed(2) ?? "—"}</Metric>
          <Metric label="已实现">
            <Pnl value={profit.profit_closed_coin} />
          </Metric>
        </div>
      </CardContent>
    </Card>
  )
}

const barConfig = {
  spot: { label: "现货", color: "var(--chart-1)" },
  futures: { label: "永续合约", color: "var(--chart-2)" },
} satisfies ChartConfig

const equityConfig = {
  equity: { label: "累计总权益 (USDT)", color: "var(--chart-1)" },
} satisfies ChartConfig

function PerformanceCharts({ paperTick, startingTotal }: { paperTick: number; startingTotal: number }) {
  const authed = isBackendOnline()
  const daily = usePoll(
    () =>
      allBots((b) => (authed ? api<Daily>(b, "daily?timescale=30") : Promise.resolve(getPaperDaily(b, 30)))),
    60_000,
    [authed, paperTick]
  )
  const rows = new Map<string, { date: string; spot: number; futures: number }>()
  for (const r of daily.data ?? []) {
    for (const d of r.data?.data ?? []) {
      const row = rows.get(d.date) ?? { date: d.date.slice(5), spot: 0, futures: 0 }
      row[r.bot] = d.abs_profit
      rows.set(d.date, row)
    }
  }
  const sorted = [...rows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v)
  const equityCurve = sorted.reduce<Array<{ date: string; equity: number }>>((list, d) => {
    const prev = list.length ? list[list.length - 1].equity : startingTotal || 10000
    list.push({ date: d.date, equity: Number((prev + d.spot + d.futures).toFixed(2)) })
    return list
  }, [])

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle>近 30 天权益曲线</CardTitle>
          <CardDescription>现货 + 永续合并净值走势（USDT）</CardDescription>
        </CardHeader>
        <CardContent>
          {daily.loading && !daily.data ? (
            <Skeleton className="h-56 w-full" />
          ) : (
            <ChartContainer config={equityConfig} className="aspect-auto h-56 w-full">
              <AreaChart data={equityCurve} margin={{ left: 4, right: 8 }}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="date" tickLine={false} axisLine={false} minTickGap={24} />
                <YAxis tickLine={false} axisLine={false} width={56} domain={["auto", "auto"]} />
                <ChartTooltip content={<ChartTooltipContent />} />
                <Area
                  type="monotone"
                  dataKey="equity"
                  stroke="var(--chart-1)"
                  fill="var(--chart-1)"
                  fillOpacity={0.18}
                  strokeWidth={2}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ChartContainer>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>近 30 天每日已实现盈亏</CardTitle>
          <CardDescription>按平仓日汇总，单位 USDT</CardDescription>
        </CardHeader>
        <CardContent>
          {daily.loading && !daily.data ? (
            <Skeleton className="h-56 w-full" />
          ) : (
            <ChartContainer config={barConfig} className="aspect-auto h-56 w-full">
              <BarChart data={sorted} margin={{ left: 4, right: 4 }}>
                <CartesianGrid vertical={false} />
                <XAxis dataKey="date" tickLine={false} axisLine={false} minTickGap={24} />
                <YAxis tickLine={false} axisLine={false} width={48} />
                <ReferenceLine y={0} stroke="var(--border)" />
                <ChartTooltip content={<ChartTooltipContent />} />
                <ChartLegend content={<ChartLegendContent />} />
                {BOTS.map((b) => (
                  <Bar
                    key={b.id}
                    dataKey={b.id}
                    stackId="p"
                    fill={`var(--color-${b.id})`}
                    radius={2}
                    isAnimationActive={false}
                  />
                ))}
              </BarChart>
            </ChartContainer>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

export function OverviewPage() {
  const authed = isBackendOnline()
  const [paperTick, setPaperTick] = useState(0)
  const [scanning, setScanning] = useState(false)

  useEffect(() => {
    const on = () => setPaperTick((n) => n + 1)
    window.addEventListener(PAPER_CHANGE_EVENT, on)
    return () => window.removeEventListener(PAPER_CHANGE_EVENT, on)
  }, [])

  const snaps = usePoll(
    () => allBots((b) => (authed ? snapshot(b) : getPaperSnapshot(b))),
    10_000,
    [authed, paperTick]
  )
  const ok = (snaps.data ?? []).flatMap((r) => (r.data ? [r.data] : []))
  const offline = (snaps.data ?? []).filter((r) => r.error)
  const equity = ok.reduce((a, s) => a + s.balance.total, 0)
  const startingTotal = ok.reduce((a, s) => a + (s.balance.starting_capital || 5000), 0)
  const pnl = ok.reduce((a, s) => a + s.profit.profit_all_coin, 0)
  const open: BotTrade[] = ok.flatMap((s) => s.open.map((t) => ({ ...t, bot: s.bot })))
  const unrealized = open.reduce((a, t) => a + (t.profit_abs ?? 0), 0)

  async function scanAll() {
    setScanning(true)
    try {
      const [sRes, fRes] = await Promise.all([paperRunStrategyScan("spot"), paperRunStrategyScan("futures")])
      toast.success(`策略扫描完成：现货新开 ${sRes.opened} 笔 / 永续新开 ${fRes.opened} 笔`)
    } catch (e) {
      toast.error(`扫描失败：${(e as Error).message}`)
    } finally {
      setScanning(false)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      {!authed && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-muted/40 px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary">本地模拟量化引擎</Badge>
            <span className="text-muted-foreground">
              当前由浏览器内置模拟机器人运行（直连币安实时行情算浮盈与止损）；启动 Docker 后可一键切换真实 Freqtrade 后端。
            </span>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" variant="outline" disabled={scanning} onClick={scanAll}>
              <ScanSearchIcon data-icon="inline-start" />
              {scanning ? "扫描中…" : "执行策略扫描"}
            </Button>
            <Button size="sm" onClick={recheckBackend}>
              <PlugZapIcon data-icon="inline-start" />
              检测 Freqtrade 后端
            </Button>
          </div>
        </div>
      )}

      <section aria-labelledby="ov-heading" className="flex flex-wrap items-end justify-between gap-x-10 gap-y-3">
        <div>
          <h1 id="ov-heading" className="text-sm text-muted-foreground">
            总权益 · USDT
          </h1>
          {snaps.loading && !snaps.data ? (
            <Skeleton className="mt-1 h-10 w-56" />
          ) : (
            <div className="text-4xl font-semibold tracking-tight tabular-nums">{money(equity)}</div>
          )}
        </div>
        <dl className="flex flex-wrap gap-8 text-sm">
          <div>
            <dt className="text-muted-foreground">累计盈亏</dt>
            <dd className="text-lg font-medium">
              <Pnl value={pnl} />
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">浮动盈亏</dt>
            <dd className="text-lg font-medium">
              <Pnl value={unrealized} />
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">持仓数</dt>
            <dd className="text-lg font-medium tabular-nums">{open.length}</dd>
          </div>
          <div className="flex items-end">
            <Button size="sm" variant="outline" nativeButton={false} render={<a href="#/chart" />}>
              <CandlestickChartIcon data-icon="inline-start" />
              去 K 线模拟下单
            </Button>
          </div>
        </dl>
      </section>

      {offline.length > 0 && (
        <Alert variant="destructive">
          <AlertTitle>{offline.map((o) => botLabel(o.bot)).join("、")} 连接失败</AlertTitle>
          <AlertDescription>{offline[0].error?.message}。请检查 docker compose ps 和机器人日志。</AlertDescription>
        </Alert>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {snaps.loading && !snaps.data
          ? BOTS.map((b) => <Skeleton key={b.id} className="h-64" />)
          : ok.map((s) => <BotCard key={s.bot} s={s} />)}
      </div>

      <PerformanceCharts paperTick={paperTick} startingTotal={startingTotal} />

      <SignalBoard />

      <Card>
        <CardHeader>
          <CardTitle>当前持仓</CardTitle>
          <CardDescription>每 10 秒按币安最新价刷新浮动盈亏，可随时手动市价平仓</CardDescription>
        </CardHeader>
        <CardContent>
          <TradeTable trades={open} mode="open" onChanged={snaps.refresh} />
        </CardContent>
      </Card>
    </div>
  )
}
