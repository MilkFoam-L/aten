import { useEffect, useState } from "react"
import { CandlestickChartIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Skeleton } from "@/components/ui/skeleton"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { BotFilter, type BotFilterValue } from "@/components/bot-filter"
import { Pnl } from "@/components/pnl"
import { TradeTable, type BotTrade } from "@/components/trade-table"
import { usePoll } from "@/hooks/use-poll"
import { allBots, api, isBackendOnline, type Trade } from "@/lib/api"
import { money, pct } from "@/lib/format"
import { getPaperSnapshot, getPaperTrades, PAPER_CHANGE_EVENT } from "@/lib/paper-bot"

type History = { trades: Trade[] }

export function TradesPage() {
  const authed = isBackendOnline()
  const [bot, setBot] = useState<BotFilterValue>("all")
  const [paperTick, setPaperTick] = useState(0)

  useEffect(() => {
    const on = () => setPaperTick((n) => n + 1)
    window.addEventListener(PAPER_CHANGE_EVENT, on)
    return () => window.removeEventListener(PAPER_CHANGE_EVENT, on)
  }, [])

  const data = usePoll(
    () =>
      allBots(async (b) => {
        if (!authed) {
          const [snap, t] = await Promise.all([getPaperSnapshot(b), Promise.resolve(getPaperTrades(b))])
          return { open: snap.open, closed: t.closed }
        }
        const [open, hist] = await Promise.all([api<Trade[]>(b, "status"), api<History>(b, "trades?limit=200")])
        return { open, closed: hist.trades.filter((t) => !t.is_open) }
      }),
    10_000,
    [authed, paperTick]
  )

  const rows = (data.data ?? []).filter((r) => r.data && (bot === "all" || r.bot === bot))
  const open: BotTrade[] = rows.flatMap((r) => r.data!.open.map((t) => ({ ...t, bot: r.bot })))
  const closed: BotTrade[] = rows
    .flatMap((r) => r.data!.closed.map((t) => ({ ...t, bot: r.bot })))
    .sort((a, b) => (b.close_timestamp ?? 0) - (a.close_timestamp ?? 0))

  const openMargin = open.reduce((a, t) => a + t.stake_amount, 0)
  const openPnl = open.reduce((a, t) => a + (t.profit_abs ?? 0), 0)
  const closedPnl = closed.reduce((a, t) => a + (t.profit_abs ?? 0), 0)
  const winCount = closed.filter((t) => (t.profit_abs ?? 0) > 0).length
  const winRate = closed.length ? winCount / closed.length : null

  return (
    <div className="flex flex-col gap-5">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-1">
            <CardDescription>当前持仓占用保证金</CardDescription>
            <CardTitle className="text-xl tabular-nums">{money(openMargin)} USDT</CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">持仓笔数：{open.length}</CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1">
            <CardDescription>持仓浮动盈亏</CardDescription>
            <CardTitle className="text-xl">
              <Pnl value={openPnl} />
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">实时按币安最新价折算</CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1">
            <CardDescription>历史累计已实现盈亏</CardDescription>
            <CardTitle className="text-xl">
              <Pnl value={closedPnl} />
            </CardTitle>
          </CardHeader>
          <CardContent className="text-xs text-muted-foreground">已平仓笔数：{closed.length}</CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-1">
            <CardDescription>历史胜率</CardDescription>
            <CardTitle className="text-xl tabular-nums">{winRate != null ? pct(winRate, 1).replace("+", "") : "—"}</CardTitle>
          </CardHeader>
          <CardContent className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              {winCount} 盈 / {closed.length - winCount} 亏
            </span>
            <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" nativeButton={false} render={<a href="#/chart" />}>
              <CandlestickChartIcon />
              去下单
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card>
        <Tabs defaultValue="open">
          <CardHeader className="max-sm:flex max-sm:flex-col">
            <CardTitle className="sr-only">持仓与交易</CardTitle>
            <TabsList>
              <TabsTrigger value="open">当前持仓 {open.length > 0 && `(${open.length})`}</TabsTrigger>
              <TabsTrigger value="closed">历史成交 {closed.length > 0 && `(${closed.length})`}</TabsTrigger>
            </TabsList>
            <CardAction className="max-sm:mt-2 max-sm:self-start">
              <BotFilter value={bot} onChange={setBot} />
            </CardAction>
          </CardHeader>
          <CardContent>
            {data.loading && !data.data ? (
              <Skeleton className="h-48 w-full" />
            ) : (
              <>
                <TabsContent value="open">
                  <TradeTable trades={open} mode="open" onChanged={data.refresh} />
                </TabsContent>
                <TabsContent value="closed">
                  <TradeTable trades={closed} mode="closed" />
                </TabsContent>
              </>
            )}
          </CardContent>
        </Tabs>
      </Card>
    </div>
  )
}
