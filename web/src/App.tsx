import { lazy, Suspense, useEffect, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Separator } from "@/components/ui/separator"
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar"
import { Skeleton } from "@/components/ui/skeleton"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { AppSidebar, NAV, type Route } from "@/components/app-sidebar"
import { usePoll } from "@/hooks/use-poll"
import { allBots, api, isLoggedIn, LOGOUT_EVENT, type BotConfig } from "@/lib/api"
import { PrefsProvider } from "@/lib/prefs"
import { LoginPage } from "@/pages/login"

// 页面按需加载：recharts / lightweight-charts 体积大，不压首屏
const PAGES: Record<Exclude<Route, "login">, React.ComponentType> = {
  market: lazy(() => import("@/pages/market").then((m) => ({ default: m.MarketPage }))),
  chart: lazy(() => import("@/pages/chart").then((m) => ({ default: m.ChartPage }))),
  quant: lazy(() => import("@/pages/quant").then((m) => ({ default: m.QuantLabPage }))),
  overview: lazy(() => import("@/pages/overview").then((m) => ({ default: m.OverviewPage }))),
  trades: lazy(() => import("@/pages/trades").then((m) => ({ default: m.TradesPage }))),
  bots: lazy(() => import("@/pages/bots").then((m) => ({ default: m.BotsPage }))),
}

const readRoute = (authed: boolean): Route => {
  const raw = location.hash.replace(/^#\//, "").split("?")[0]
  if (raw === "login") return "login"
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

/** 任一机器人是实盘就醒目标红，避免把真钱当模拟；未接后端时显示本地模拟引擎并可一键登录 Freqtrade */
function ModeBadge({ authed }: { authed: boolean }) {
  const cfgs = usePoll(
    () => (authed ? allBots((b) => api<BotConfig>(b, "show_config")) : Promise.resolve([])),
    30_000,
    [authed]
  )
  if (!authed) {
    return (
      <Badge variant="secondary" render={<a href="#/login" />} title="当前使用本地模拟引擎（实时币安行情），点击连接真实 Freqtrade 后端">
        本地模拟引擎 · 登录后端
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

function Shell({ authed, onAuthed }: { authed: boolean; onAuthed: () => void }) {
  const route = useRoute(authed)
  const isLogin = route === "login"
  const Page = !isLogin ? PAGES[route] : null
  const label = isLogin ? "连接 Freqtrade 后端" : (NAV.find((n) => n.route === route)?.label ?? "实时行情")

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
        <main className="mx-auto w-full max-w-[1440px] p-4 sm:p-6">
          {isLogin ? (
            <LoginPage
              embedded
              onDone={() => {
                onAuthed()
                window.location.hash = "#/overview"
              }}
            />
          ) : (
            <Suspense fallback={<Skeleton className="h-96 w-full" />}>{Page && <Page />}</Suspense>
          )}
        </main>
      </SidebarInset>
    </SidebarProvider>
  )
}

export function App() {
  const [authed, setAuthed] = useState(isLoggedIn)
  useEffect(() => {
    const on = () => setAuthed(false)
    window.addEventListener(LOGOUT_EVENT, on)
    return () => window.removeEventListener(LOGOUT_EVENT, on)
  }, [])

  return (
    <PrefsProvider>
      <TooltipProvider>
        <Shell authed={authed} onAuthed={() => setAuthed(true)} />
        <Toaster position="top-center" />
      </TooltipProvider>
    </PrefsProvider>
  )
}

export default App
