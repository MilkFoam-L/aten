/** 纯前端技术指标与多因子量化计算引擎（对齐 TA-Lib / Aten 策略口径，零外部重依赖） */

export type Ohlcv = {
  /** UTC 秒级时间戳（K 线开盘时间） */
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
  quoteVolume?: number
  closed?: boolean
}

export function sma(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null)
  if (period <= 0 || values.length < period) return out
  let sum = 0
  for (let i = 0; i < values.length; i++) {
    sum += values[i]
    if (i >= period) sum -= values[i - period]
    if (i >= period - 1) out[i] = sum / period
  }
  return out
}

/** 对齐 TA-Lib EMA：前 period 根取 SMA 起步，之后递推 k = 2 / (period + 1) */
export function ema(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null)
  if (period <= 0 || values.length < period) return out
  let sum = 0
  for (let i = 0; i < period; i++) sum += values[i]
  let prev = sum / period
  out[period - 1] = prev
  const k = 2 / (period + 1)
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k)
    out[i] = prev
  }
  return out
}

export function bollinger(values: number[], period = 20, mult = 2) {
  const mid = sma(values, period)
  const upper: (number | null)[] = new Array(values.length).fill(null)
  const lower: (number | null)[] = new Array(values.length).fill(null)
  for (let i = period - 1; i < values.length; i++) {
    const m = mid[i]!
    let sq = 0
    for (let j = i - period + 1; j <= i; j++) {
      const d = values[j] - m
      sq += d * d
    }
    const sd = Math.sqrt(sq / period)
    upper[i] = m + mult * sd
    lower[i] = m - mult * sd
  }
  return { upper, middle: mid, lower }
}

/** Wilder 平滑 RSI */
export function rsi(values: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null)
  if (values.length <= period) return out
  let gain = 0
  let loss = 0
  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1]
    if (diff >= 0) gain += diff
    else loss -= diff
  }
  let avgGain = gain / period
  let avgLoss = loss / period
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss)
  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1]
    const g = diff > 0 ? diff : 0
    const l = diff < 0 ? -diff : 0
    avgGain = (avgGain * (period - 1) + g) / period
    avgLoss = (avgLoss * (period - 1) + l) / period
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss)
  }
  return out
}

export function macd(values: number[], fast = 12, slow = 26, signal = 9) {
  const emaFast = ema(values, fast)
  const emaSlow = ema(values, slow)
  const dif: (number | null)[] = values.map((_, i) =>
    emaFast[i] != null && emaSlow[i] != null ? emaFast[i]! - emaSlow[i]! : null
  )
  const validStart = dif.findIndex((v) => v != null)
  const dea: (number | null)[] = new Array(values.length).fill(null)
  const hist: (number | null)[] = new Array(values.length).fill(null)
  if (validStart >= 0) {
    const raw = dif.slice(validStart) as number[]
    const sig = ema(raw, signal)
    for (let i = 0; i < sig.length; i++) {
      if (sig[i] != null) {
        dea[validStart + i] = sig[i]
        hist[validStart + i] = raw[i] - sig[i]!
      }
    }
  }
  return { dif, dea, hist }
}

/** Wilder ATR(period) */
export function atr(klines: Ohlcv[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(klines.length).fill(null)
  if (klines.length <= period) return out
  const tr: number[] = new Array(klines.length).fill(0)
  for (let i = 1; i < klines.length; i++) {
    const k = klines[i]
    const pc = klines[i - 1].close
    tr[i] = Math.max(k.high - k.low, Math.abs(k.high - pc), Math.abs(k.low - pc))
  }
  let sum = 0
  for (let i = 1; i <= period; i++) sum += tr[i]
  let prev = sum / period
  out[period] = prev
  for (let i = period + 1; i < klines.length; i++) {
    prev = (prev * (period - 1) + tr[i]) / period
    out[i] = prev
  }
  return out
}

/** Chandelier Exit 多头动态追踪止损线：过去 period 根最高价 - mult * ATR */
export function chandelierLong(klines: Ohlcv[], period = 22, mult = 3): (number | null)[] {
  const a = atr(klines, period)
  const out: (number | null)[] = new Array(klines.length).fill(null)
  for (let i = period; i < klines.length; i++) {
    if (a[i] == null) continue
    let hh = -Infinity
    for (let j = i - period + 1; j <= i; j++) {
      if (klines[j].high > hh) hh = klines[j].high
    }
    out[i] = hh - mult * a[i]!
  }
  return out
}

/** 30 日年化波动率（样本标准差 ddof=1，与 pandas rolling(30).std() * sqrt(365) 一致） */
export function annualizedVol(closes: number[], period = 30): number | null {
  if (closes.length <= period) return null
  const rets: number[] = []
  for (let i = closes.length - period; i < closes.length; i++) {
    if (closes[i - 1] <= 0) return null
    rets.push(closes[i] / closes[i - 1] - 1)
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / (rets.length - 1)
  return Math.sqrt(variance) * Math.sqrt(365)
}

export type QuantAssessment = {
  ret14: number | null
  ret30: number | null
  ret60: number | null
  ema50: number | null
  sma200: number | null
  ema50Gap: number | null
  rsi14: number | null
  atr14: number | null
  vol30: number | null
  /** 风险平价建议仓位权重（AtenMomentum 系数 0.035） */
  targetWeight: number | null
  /** 0~100 综合趋势动量分（仅供研究参考） */
  score: number
  /** AtenMomentum 规则状态 */
  atenState: "入场" | "观望" | "数据不足"
  atenReason: string
  /** 异常高风险警示（例如极端暴涨/超高波动） */
  anomalyWarning: string | null
}

/** 按 AtenMomentum + 多周期动量论文框架评估已收盘日线 */
export function assessDailyQuant(
  klines: Ohlcv[],
  btcBull: boolean | null,
  fundingRate?: number | null
): QuantAssessment {
  const closed = klines.filter((k) => k.closed !== false)
  const src = closed.length >= 30 ? closed : klines
  const closes = src.map((k) => k.close)
  const n = closes.length
  const last = n > 0 ? closes[n - 1] : 0

  const ret = (d: number) => (n > d && closes[n - 1 - d] > 0 ? last / closes[n - 1 - d] - 1 : null)
  const ret14 = ret(14)
  const ret30 = ret(30)
  const ret60 = ret(60)
  const ema50 = ema(closes, 50).at(-1) ?? null
  const sma200 = sma(closes, 200).at(-1) ?? null
  const rsi14 = rsi(closes, 14).at(-1) ?? null
  const atr14 = atr(src, 14).at(-1) ?? null
  const vol30 = annualizedVol(closes, 30)
  const ema50Gap = ema50 && ema50 > 0 ? last / ema50 - 1 : null
  const targetWeight = vol30 && vol30 > 0 ? Math.min(0.2, 0.035 / vol30) : null

  // 异常风险检测：极端短线拉盘、超高年化波动或极端资金费率拥挤
  let anomalyWarning: string | null = null
  if (ret14 != null && ret14 > 1.2) {
    anomalyWarning = `14 日暴涨 ${(ret14 * 100).toFixed(0)}%，谨防高位派发与画门`
  } else if (vol30 != null && vol30 > 1.8) {
    anomalyWarning = `30 日年化波动 ${(vol30 * 100).toFixed(0)}% 极高，滑点与插针风险大`
  } else if (fundingRate != null && Math.abs(fundingRate) >= 0.001) {
    anomalyWarning =
      fundingRate > 0
        ? `资金费率 +${(fundingRate * 100).toFixed(3)}% 极度拥挤，谨防多头清算`
        : `资金费率 ${(fundingRate * 100).toFixed(3)}% 深度负值，谨防剧烈轧空`
  }

  // AtenMomentum 严格规则判定
  let atenState: QuantAssessment["atenState"]
  let atenReason: string
  if (ret30 == null || ema50 == null) {
    atenState = "数据不足"
    atenReason = "上市日线不足"
  } else if (btcBull === false) {
    atenState = "观望"
    atenReason = "BTC 熊市过滤"
  } else if (ret30 <= 0) {
    atenState = "观望"
    atenReason = "30 日动量为负"
  } else if (last <= ema50) {
    atenState = "观望"
    atenReason = "低于 EMA50"
  } else {
    atenState = "入场"
    atenReason = "动量向上且在 EMA50 上方"
  }

  // 0~100 综合量化得分：多周期动量(45) + 均线结构(25) + 波动率健康度(15) + RSI 健康区(15)
  let score = 0
  const m14 = ret14 != null ? Math.max(-1, Math.min(1, ret14 / 0.25)) : 0
  const m30 = ret30 != null ? Math.max(-1, Math.min(1, ret30 / 0.35)) : 0
  const m60 = ret60 != null ? Math.max(-1, Math.min(1, ret60 / 0.5)) : 0
  score += ((0.3 * m14 + 0.4 * m30 + 0.3 * m60 + 1) / 2) * 45

  if (ema50Gap != null) {
    const g = Math.max(-1, Math.min(1, ema50Gap / 0.2))
    score += ((g + 1) / 2) * 18
  }
  if (sma200 != null && sma200 > 0) {
    score += last > sma200 ? 7 : 0
  }
  if (vol30 != null) {
    // 适中波动(40%~90%)最佳，过高扣分
    score += vol30 < 0.9 ? 15 : vol30 < 1.4 ? 10 : 4
  }
  if (rsi14 != null) {
    // RSI 50~70 趋势健康；>80 过热扣分；<35 弱势
    score += rsi14 >= 50 && rsi14 <= 72 ? 15 : rsi14 > 72 && rsi14 <= 82 ? 9 : rsi14 >= 40 ? 7 : 3
  }
  if (btcBull === false) score *= 0.65

  return {
    ret14,
    ret30,
    ret60,
    ema50,
    sma200,
    ema50Gap,
    rsi14,
    atr14,
    vol30,
    targetWeight,
    score: Math.round(Math.max(0, Math.min(100, score))),
    atenState,
    atenReason,
    anomalyWarning,
  }
}
