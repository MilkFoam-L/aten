// Freqtrade REST API 客户端。两个机器人共用站点账号（nginx 授权后浏览器自动携带）。
import { toast } from "sonner"

export const BOTS = [
  { id: "spot", label: "现货" },
  { id: "futures", label: "永续合约" },
] as const
export type BotId = (typeof BOTS)[number]["id"]

export const BACKEND_EVENT = "aten:backend"

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function errorOf(res: Response) {
  let detail = res.statusText
  try {
    const body = await res.json()
    detail = body.detail ?? body.error ?? detail
  } catch {
    // 非 JSON 错误体，保留 statusText
  }
  return new ApiError(res.status, typeof detail === "string" ? detail : JSON.stringify(detail))
}

// 与 Quanti 一致：进站时由 nginx auth_basic 授权，浏览器自动给同源请求带上该账号，
// Freqtrade API 账号与站点账号相同（deploy.sh 用 .env 生成 htpasswd），前端不再单独登录。
export async function api<T>(bot: BotId, path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`/ft/${bot}/api/v1/${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init.headers },
  })
  if (res.status === 401) throw new ApiError(401, "机器人 API 鉴权失败：站点账号与 .env 中 Freqtrade API 账号不一致")
  if (!res.ok) throw await errorOf(res)
  return res.json()
}

let online = false
/** Freqtrade 后端是否可用；不可用时页面走浏览器内置模拟引擎 */
export const isBackendOnline = () => online

export async function probeBackend() {
  const ok = (await allBots((b) => api<BotConfig>(b, "show_config"))).some((r) => r.data)
  if (ok !== online) {
    online = ok
    window.dispatchEvent(new Event(BACKEND_EVENT))
  }
  return ok
}

export const post = <T>(bot: BotId, path: string, body?: unknown) =>
  api<T>(bot, path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) })

// ---- 响应类型（只声明界面用到的字段） ----
export type BotConfig = {
  bot_name: string
  state: "running" | "stopped" | "paused" | string
  dry_run: boolean
  trading_mode: "spot" | "futures" | string
  margin_mode: string
  exchange: string
  strategy: string
  timeframe: string
  stake_currency: string
  stake_amount: string | number
  max_open_trades: number
  stoploss: number
  minimal_roi: Record<string, number>
  trailing_stop: boolean
  version: string
}

export type Trade = {
  trade_id: number
  pair: string
  is_open: boolean
  is_short: boolean
  leverage: number
  amount: number
  stake_amount: number
  open_rate: number
  close_rate: number | null
  current_rate?: number
  open_timestamp: number
  close_timestamp: number | null
  profit_ratio: number | null
  profit_abs: number | null
  stop_loss_abs: number | null
  /** 仅本地模拟引擎使用：止盈价 */
  take_profit_abs?: number | null
  liquidation_price: number | null
  enter_tag: string | null
  exit_reason: string | null
}

export type Profit = {
  profit_all_coin: number
  profit_all_ratio: number
  profit_closed_coin: number
  closed_trade_count: number
  winning_trades: number
  losing_trades: number
  winrate: number
  max_drawdown: number
  profit_factor: number | null
}

export type Balance = { total: number; stake: string; starting_capital: number }
export type Daily = { data: { date: string; abs_profit: number; trade_count: number }[] }
export type Candles = { columns: string[]; data: (string | number | null)[][]; timeframe: string }

export type Snapshot = {
  bot: BotId
  config: BotConfig
  profit: Profit
  balance: Balance
  open: Trade[]
}

export async function snapshot(bot: BotId): Promise<Snapshot> {
  const [config, profit, balance, open] = await Promise.all([
    api<BotConfig>(bot, "show_config"),
    api<Profit>(bot, "profit"),
    api<Balance>(bot, "balance"),
    api<Trade[]>(bot, "status"),
  ])
  return { bot, config, profit, balance, open }
}

/** 并行取所有机器人；离线的机器人返回 error 而不是让整页失败。 */
export async function allBots<T>(fn: (bot: BotId) => Promise<T>) {
  const settled = await Promise.allSettled(BOTS.map((b) => fn(b.id)))
  return BOTS.map((b, i) => {
    const r = settled[i]
    return r.status === "fulfilled"
      ? { bot: b.id, data: r.value, error: null }
      : { bot: b.id, data: null, error: r.reason as Error }
  })
}

export const botLabel = (bot: BotId) => BOTS.find((b) => b.id === bot)!.label

/** 页面上「检测后端」按钮：重新探测并提示结果 */
export const recheckBackend = () =>
  probeBackend().then((ok) =>
    ok ? toast.success("已连接 Freqtrade 后端") : toast.error("Freqtrade 后端未响应，请确认 docker compose 已启动")
  )
