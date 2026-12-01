import { lazy, Suspense, useEffect, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Separator } from "@/components/ui/separator"
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar"
import { Skeleton } from "@/components/ui/skeleton"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { AppSidebar, NAV, type Route } from "@/components/app-sidebar"
import { usePoll } from "@/hooks/use-poll"
import { allBots, api, BACKEND_EVENT, isBackendOnline, probeBackend, type BotConfig } from "@/lib/api"
import { PrefsProvider } from "@/lib/prefs"

// 页面按需加载：recharts / lightweight-charts 体积大，不压首屏
const PAGES: Record<Route, React.ComponentType> = {
  market: lazy(() => import("@/pages/market").then((m) => ({ default: m.MarketPage }))),
  chart: lazy(() => import("@/pages/chart").then((m) => ({ default: m.ChartPage }))),
  quant: lazy(() => import("@/pages/quant").then((m) => ({ default: m.QuantLabPage }))),
  overview: lazy(() => import("@/pages/overview").then((m) => ({ default: m.OverviewPage }))),
  trades: lazy(() => import("@/pages/trades").then((m) => ({ default: m.TradesPage }))),
  bots: lazy(() => import("@/pages/bots").then((m) => ({ default: m.BotsPage }))),
}

const readRoute = (authed: boolean): Route => {
  const raw = location.hash.replace(/^#\//, "").split("?")[0]
  if (raw in PAGES) return raw as Route
  return authed ? "overview" : "market"
}

function useRoute(authed: boolean) {
  const [route, setRoute] = useState<Route>(() => readRoute(authed))
  useEffect(() => {
    const on = () => setRoute(readRoute(authed))
    window.addEventListener("hashchange", on)
    return () => window.removeEventListener("hashchange", on)
  }, [authed])
  return route
}

/** 任一机器人是实盘就醒目标红，避免把真钱当模拟；未接后端时显示本地模拟引擎 */
function ModeBadge({ authed }: { authed: boolean }) {
  const cfgs = usePoll(
    () => (authed ? allBots((b) => api<BotConfig>(b, "show_config")) : Promise.resolve([])),
    30_000,
    [authed]
  )
  if (!authed) {
    return (
      <Badge variant="secondary" title="Freqtrade 后端未启动或不可达，当前使用本地模拟引擎（实时币安行情）">
        本地模拟引擎
      </Badge>
    )
  }
  const live = (cfgs.data ?? []).some((r) => r.data && !r.data.dry_run)
  return live ? (
    <Badge variant="destructive" title="实盘 — 真实资金，下单会真实成交">
      ● 实盘
    </Badge>
  ) : (
    <Badge variant="secondary" title="模拟盘 — 虚拟资金，不涉及真钱">
      Freqtrade 模拟盘
    </Badge>
  )
}

function Shell({ authed }: { authed: boolean }) {
  const route = useRoute(authed)
  const Page = PAGES[route]
  const label = NAV.find((n) => n.route === route)?.label ?? "实时行情"

  return (
    <SidebarProvider>
      <AppSidebar route={route} authed={authed} />
      <SidebarInset className="min-w-0">
        <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-2 border-b bg-background/85 px-3 backdrop-blur-md sm:px-4">
          <SidebarTrigger className="-ml-0.5" aria-label="展开或收起导航" />
          <Separator orientation="vertical" className="mr-1 h-5!" />
          <span className="truncate text-sm font-medium">{label}</span>
          <div className="ml-auto">
            <ModeBadge authed={authed} />
          </div>
        </header>
        {/* K 线页铺满宽度，其余页面限宽便于阅读 */}
        <main className={`mx-auto w-full p-4 sm:p-6 ${route === "chart" ? "max-w-none" : "max-w-[1440px]"}`}>
          <Suspense fallback={<Skeleton className="h-96 w-full" />}>
            <Page />
          </Suspense>
        </main>
      </SidebarInset>
    </SidebarProvider>
  )
}

export function App() {
  const [authed, setAuthed] = useState(isBackendOnline)
  useEffect(() => {
    const on = () => setAuthed(isBackendOnline())
    window.addEventListener(BACKEND_EVENT, on)
    void probeBackend()
    const timer = window.setInterval(() => void probeBackend(), 30_000)
    return () => {
      window.removeEventListener(BACKEND_EVENT, on)
      window.clearInterval(timer)
    }
  }, [])

  return (
    <PrefsProvider>
      <TooltipProvider>
        <Shell authed={authed} />
        <Toaster position="top-center" />
      </TooltipProvider>
    </PrefsProvider>
  )
}

export default App
