import { useEffect, useState } from "react"
import { toast } from "sonner"
import {
  PauseIcon,
  PlayIcon,
  PlugZapIcon,
  RotateCcwIcon,
  RotateCwIcon,
  ScanSearchIcon,
  SquareIcon,
  TerminalIcon,
} from "lucide-react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { usePoll } from "@/hooks/use-poll"
import { allBots, api, botLabel, BOTS, isLoggedIn, post, type BotConfig, type BotId } from "@/lib/api"
import { money, pct } from "@/lib/format"
import {
  getPaperBot,
  getPaperConfig,
  pairToBinanceSymbol,
  PAPER_CHANGE_EVENT,
  paperBotCommand,
  paperResetAll,
  paperRunStrategyScan,
  paperUpdateSettings,
  type BotLog,
  type StrategyName,
} from "@/lib/paper-bot"

type Action = { bot: BotId; path: "start" | "stop" | "stopentry" | "reload_config"; label: string; danger?: string }

const STRATEGIES: { value: StrategyName; label: string }[] = [
  { value: "AtenMomentum", label: "AtenMomentum · 日线动量（基线）" },
  { value: "AtenMultiFactor", label: "AtenMultiFactor · 多周期 + ATR 追踪止损" },
  { value: "AtenFundingCarryGuard", label: "AtenFundingCarryGuard · 异动熔断版" },
  { value: "AtenMeanReversion", label: "AtenMeanReversion · 4h 超卖均值回归" },
]

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-1.5 text-sm">
      <dt className="text-muted-foreground">{k}</dt>
      <dd className="text-right tabular-nums">{v}</dd>
    </div>
  )
}

function BotPanel({
  bot,
  c,
  isPaper,
  onAction,
  onScan,
  scanning,
}: {
  bot: BotId
  c: BotConfig
  isPaper: boolean
  onAction: (a: Action) => void
  onScan: (bot: BotId) => void
  scanning: boolean
}) {
  const paper = isPaper ? getPaperBot(bot) : null
  const roi = Object.entries(c.minimal_roi)
    .map(([m, r]) => `${m}分→${pct(r, 0).replace("+", "")}`)
    .join("，")

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          {botLabel(bot)}机器人
          <Badge
            className={
              c.state === "running"
                ? "bg-up-soft text-up"
                : c.state === "paused"
                  ? "bg-warn-soft text-warn"
                  : "bg-muted text-muted-foreground"
            }
          >
            {{ running: "运行中", stopped: "已停止", paused: "暂停开仓" }[c.state] ?? c.state}
          </Badge>
        </CardTitle>
        <CardDescription>
          {c.version} · {c.bot_name}
        </CardDescription>
        <CardAction>
          {c.dry_run ? (
            <Badge variant="secondary">{isPaper ? "本地模拟引擎" : "Freqtrade 模拟盘"}</Badge>
          ) : (
            <Badge variant="destructive">● 实盘</Badge>
          )}
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <dl className="divide-y">
          <Row k="交易所" v={c.exchange} />
          <Row
            k="市场"
            v={c.trading_mode === "futures" ? `永续合约（${c.margin_mode === "isolated" ? "逐仓 1x" : "全仓"}）` : "现货"}
          />
          <Row k="运行策略" v={`${c.strategy} · ${c.timeframe}`} />
          {paper && <Row k="可用现金 / 持仓" v={`${money(paper.cash)} USDT · ${paper.openTrades.length}/${paper.maxOpenTrades} 仓`} />}
          <Row k="最大持仓数" v={c.max_open_trades} />
          <Row k="单笔仓位" v={c.stake_amount === "unlimited" ? "波动率风险平价动态分配" : `${c.stake_amount} ${c.stake_currency}`} />
          <Row k="灾难止损" v={pct(c.stoploss)} />
          <Row k="止盈 ROI" v={<span className="text-xs">{roi}</span>} />
          <Row k="ATR 动态追踪止损" v={c.trailing_stop ? "开启" : "关闭"} />
        </dl>

        {/* 本地模拟引擎支持在线切换策略与风控参数 */}
        {paper && (
          <div className="flex flex-col gap-3 rounded-lg border bg-muted/30 p-3">
            <div className="text-xs font-medium">在线策略与风控热调（实时生效）</div>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="flex flex-col gap-1 sm:col-span-3">
                <Label className="text-xs">切换策略</Label>
                <Select
                  value={paper.strategy}
                  onValueChange={(v) => {
                    paperUpdateSettings(bot, { strategy: v as StrategyName })
                    toast.success(`${botLabel(bot)}已切换策略为 ${v}`)
                  }}
                >
                  <SelectTrigger className="h-8 w-full text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      {STRATEGIES.map((s) => (
                        <SelectItem key={s.value} value={s.value}>
                          {s.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="flex flex-col gap-1">
                <Label className="text-xs">风险系数 k</Label>
                <Select
                  value={String(paper.riskPerPosition)}
                  onValueChange={(v) => {
                    paperUpdateSettings(bot, { riskPerPosition: Number(v) })
                    toast.success("已更新波动率风险系数")
                  }}
                >
                  <SelectTrigger className="h-8 w-full text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="0.02">0.020（保守）</SelectItem>
                      <SelectItem value="0.035">0.035（标准）</SelectItem>
                      <SelectItem value="0.05">0.050（进取）</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="flex flex-col gap-1">
                <Label className="text-xs">止损阈值</Label>
                <Select
                  value={String(paper.stoploss)}
                  onValueChange={(v) => {
                    paperUpdateSettings(bot, { stoploss: Number(v) })
                    toast.success("已更新止损线")
                  }}
                >
                  <SelectTrigger className="h-8 w-full text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="-0.08">-8%（紧凑）</SelectItem>
                      <SelectItem value="-0.12">-12%（适中）</SelectItem>
                      <SelectItem value="-0.15">-15%（默认）</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>

              <div className="flex flex-col gap-1">
                <Label className="text-xs">最大持仓数</Label>
                <Select
                  value={String(paper.maxOpenTrades)}
                  onValueChange={(v) => {
                    paperUpdateSettings(bot, { maxOpenTrades: Number(v) })
                    toast.success("已更新持仓上限")
                  }}
                >
                  <SelectTrigger className="h-8 w-full text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectItem value="5">最多 5 仓</SelectItem>
                      <SelectItem value="10">最多 10 仓</SelectItem>
                      <SelectItem value="15">最多 15 仓</SelectItem>
                    </SelectGroup>
                  </SelectContent>
                </Select>
              </div>
            </div>

            <div className="flex flex-wrap gap-1 pt-1">
              {paper.whitelist.map((p) => {
                const sym = pairToBinanceSymbol(p)
                return (
                  <a
                    key={p}
                    href={`#/chart?symbol=${sym}&market=${bot}`}
                    className="rounded bg-background px-1.5 py-0.5 text-[11px] text-muted-foreground ring-1 ring-border hover:text-primary"
                  >
                    {sym.slice(0, -4)}
                  </a>
                )
              })}
            </div>
          </div>
        )}
      </CardContent>
      <CardFooter className="flex flex-wrap gap-2">
        {c.state === "running" ? (
          <>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                onAction({ bot, path: "stopentry", label: "暂停开仓", danger: "不再开新仓，已有持仓照常按策略止盈止损。" })
              }
            >
              <PauseIcon data-icon="inline-start" />
              暂停开仓
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                onAction({
                  bot,
                  path: "stop",
                  label: "停止机器人",
                  danger: "停止后不会再处理任何持仓（包括止损），已有持仓需要你自己盯。",
                })
              }
            >
              <SquareIcon data-icon="inline-start" />
              停止
            </Button>
          </>
        ) : (
          <Button size="sm" onClick={() => onAction({ bot, path: "start", label: "启动机器人" })}>
            <PlayIcon data-icon="inline-start" />
            启动
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            onAction({ bot, path: "reload_config", label: "重载配置", danger: "重新读取配置和策略参数。" })
          }
        >
          <RotateCwIcon data-icon="inline-start" />
          重载配置
        </Button>
        {isPaper && (
          <Button variant="secondary" size="sm" disabled={scanning} onClick={() => onScan(bot)}>
            <ScanSearchIcon data-icon="inline-start" />
            {scanning ? "扫描中…" : "立即扫描信号"}
          </Button>
        )}
      </CardFooter>
    </Card>
  )
}

function LogBadge({ level }: { level: BotLog["level"] }) {
  if (level === "trade") return <Badge className="bg-up-soft text-up">成交</Badge>
  if (level === "signal") return <Badge variant="secondary">信号</Badge>
  if (level === "warn") return <Badge className="bg-warn-soft text-warn">风控</Badge>
  return <Badge variant="outline">系统</Badge>
}

export function BotsPage() {
  const authed = isLoggedIn()
  const [paperTick, setPaperTick] = useState(0)
  const [pending, setPending] = useState<Action | null>(null)
  const [busy, setBusy] = useState(false)
  const [scanningBot, setScanningBot] = useState<BotId | null>(null)

  useEffect(() => {
    const on = () => setPaperTick((n) => n + 1)
    window.addEventListener(PAPER_CHANGE_EVENT, on)
    return () => window.removeEventListener(PAPER_CHANGE_EVENT, on)
  }, [])

  const cfgs = usePoll(
    () => allBots((b) => (authed ? api<BotConfig>(b, "show_config") : Promise.resolve(getPaperConfig(b)))),
    15_000,
    [authed, paperTick]
  )

  async function run(a: Action) {
    setBusy(true)
    try {
      if (authed) {
        await post(a.bot, a.path)
      } else {
        paperBotCommand(a.bot, a.path)
      }
      toast.success(`${botLabel(a.bot)}：${a.label}成功`)
      cfgs.refresh()
    } catch (e) {
      toast.error(`${a.label}失败：${(e as Error).message}`)
    } finally {
      setBusy(false)
      setPending(null)
    }
  }

  async function handleScan(bot: BotId) {
    setScanningBot(bot)
    try {
      const res = await paperRunStrategyScan(bot)
      toast.success(`${botLabel(bot)}扫描完成：${res.summary}`)
    } catch (e) {
      toast.error(`扫描失败：${(e as Error).message}`)
    } finally {
      setScanningBot(null)
    }
  }

  // 合并双机器人日志流
  const logs = !authed
    ? [
        ...getPaperBot("spot").logs.map((l) => ({ ...l, bot: "spot" as BotId })),
        ...getPaperBot("futures").logs.map((l) => ({ ...l, bot: "futures" as BotId })),
      ]
        .sort((a, b) => b.time - a.time)
        .slice(0, 24)
    : []

  return (
    <div className="flex flex-col gap-6">
      {/* 顶部模式栏 */}
      <Card>
        <CardHeader className="py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2 text-base">
                {authed ? "已连接 Freqtrade 后端引擎" : "本地模拟量化引擎运行中（实时币安数据）"}
                <Badge variant={authed ? "default" : "secondary"}>{authed ? "Docker / 远程后端" : "免部署演练模式"}</Badge>
              </CardTitle>
              <CardDescription className="mt-1">
                {authed
                  ? "所有操作直接下发至 Freqtrade REST API（:8080 现货 / :8081 永续）。"
                  : "无需 Docker 即可演练双机器人策略扫描、风控热调与实盘模拟下单；需要托管真实自动交易时启动 docker compose up -d 并登录连接即可。"}
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {!authed && (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      paperResetAll()
                      toast.success("已重置现货/永续模拟资金为初始 5,000 + 5,000 USDT")
                    }}
                  >
                    <RotateCcwIcon data-icon="inline-start" />
                    重置模拟账户
                  </Button>
                  <Button size="sm" nativeButton={false} render={<a href="#/login" />}>
                    <PlugZapIcon data-icon="inline-start" />
                    登录真实 Freqtrade 后端
                  </Button>
                </>
              )}
            </div>
          </div>
        </CardHeader>
      </Card>

      {/* 双机器人控制卡片 */}
      <div className="grid gap-4 lg:grid-cols-2">
        {cfgs.loading && !cfgs.data
          ? BOTS.map((b) => <Skeleton key={b.id} className="h-96" />)
          : (cfgs.data ?? []).map((r) =>
              r.data ? (
                <BotPanel
                  key={r.bot}
                  bot={r.bot}
                  c={r.data}
                  isPaper={!authed}
                  scanning={scanningBot === r.bot}
                  onScan={handleScan}
                  onAction={(a) => (a.danger ? setPending(a) : run(a))}
                />
              ) : (
                <Card key={r.bot}>
                  <CardHeader>
                    <CardTitle>{botLabel(r.bot)}</CardTitle>
                    <CardDescription className="text-destructive">离线：{r.error?.message}</CardDescription>
                  </CardHeader>
                </Card>
              )
            )}
      </div>

      {/* 本地模拟执行日志终端 */}
      {!authed && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <TerminalIcon className="size-4 text-primary" />
              机器人决策与风控日志
            </CardTitle>
            <CardDescription>记录策略扫描、BTC 牛熊过滤、模拟下单、止损触发与参数热更新</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex max-h-72 flex-col divide-y overflow-y-auto rounded-lg border bg-muted/20 text-xs">
              {logs.map((l) => (
                <div key={l.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                  <span className="font-mono text-muted-foreground tabular-nums">
                    {new Date(l.time).toLocaleString("zh-CN", {
                      month: "2-digit",
                      day: "2-digit",
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                      hour12: false,
                    })}
                  </span>
                  <Badge variant="outline">{botLabel(l.bot)}</Badge>
                  <LogBadge level={l.level} />
                  <span className="text-foreground">{l.message}</span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      <AlertDialog open={!!pending} onOpenChange={(o) => !o && setPending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pending && botLabel(pending.bot)}：{pending?.label}？
            </AlertDialogTitle>
            <AlertDialogDescription>{pending?.danger}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>取消</AlertDialogCancel>
            <AlertDialogAction disabled={busy} onClick={() => pending && run(pending)}>
              确认
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
