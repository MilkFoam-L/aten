import { useEffect, useMemo, useRef, useState } from "react"
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  HistogramSeries,
  LineSeries,
  LineStyle,
  type IPriceLine,
  type ISeriesApi,
  type LogicalRange,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts"

import { useTheme } from "@/components/theme-provider"
import type { Trade } from "@/lib/api"
import { compactUsd } from "@/lib/binance"
import { price } from "@/lib/format"
import { bollinger, chandelierLong, ema, macd, rsi, type Ohlcv } from "@/lib/indicators"
import { usePrefs } from "@/lib/prefs"

export type IndicatorPrefs = {
  ema20: boolean
  ema50: boolean
  ema200: boolean
  boll: boolean
  chandelier: boolean
  volume: boolean
  oscillator: "none" | "macd" | "rsi"
}

/** lightweight-charts 不认 oklch：借 1×1 canvas 把 CSS 变量解析成 rgba */
function cssColor(name: string, alpha = 1) {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  const ctx = document.createElement("canvas").getContext("2d")!
  ctx.clearRect(0, 0, 1, 1)
  ctx.fillStyle = raw
  ctx.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
  return `rgba(${r},${g},${b},${((a / 255) * alpha).toFixed(3)})`
}

type HudBar = {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
  quoteVolume?: number
}

export type StopsPatch = { stop_loss_abs?: number | null; take_profit_abs?: number | null }
type DragHandle = { line: IPriceLine; trade: Trade; kind: "entry" | "sl" | "tp"; price: number }
const HIT_PX = 6

/** 拖持仓成本线时按方向判定是止盈还是止损（与币安一致） */
const kindFromEntry = (t: Trade, p: number): "sl" | "tp" => ((p > t.open_rate) !== t.is_short ? "tp" : "sl")

function formatBarTime(sec: number) {
  return new Date(sec * 1000).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
}

export function RealtimeCandleChart({
  bars,
  liveBar,
  indicators,
  trades = [],
  onStopsChange,
}: {
  bars: Ohlcv[]
  liveBar: Ohlcv | null
  indicators: IndicatorPrefs
  trades?: Trade[]
  /** 拖动止盈/止损线松手时调用；返回 false 表示被拒绝，线回到原位 */
  onStopsChange?: (trade: Trade, patch: StopsPatch) => boolean
}) {
  const onStopsRef = useRef(onStopsChange)
  useEffect(() => {
    onStopsRef.current = onStopsChange
  })
  // 同一组 K 线重建图表（拖完止损、指标开关）时保留用户的缩放与平移
  const viewRef = useRef<{ key: string; range: LogicalRange | null }>({ key: "", range: null })
  const containerRef = useRef<HTMLDivElement>(null)
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null)
  const volumeSeriesRef = useRef<ISeriesApi<"Histogram"> | null>(null)
  const barMapRef = useRef<Map<number, Ohlcv>>(new Map())
  const colorsRef = useRef<{ up: string; down: string; upSoft: string; downSoft: string }>({
    up: "#16a34a",
    down: "#dc2626",
    upSoft: "rgba(22,163,74,0.35)",
    downSoft: "rgba(220,38,38,0.35)",
  })

  const { theme } = useTheme()
  const { updown } = usePrefs()
  const [hovered, setHovered] = useState<HudBar | null>(null)

  const latestBar = useMemo<HudBar | null>(() => {
    if (liveBar) return liveBar
    return bars.at(-1) ?? null
  }, [bars, liveBar])

  const hud = hovered ?? latestBar

  // 重建图表：历史数据、指标开关、持仓标记、主题或涨跌色变更时运行
  useEffect(() => {
    const el = containerRef.current
    if (!el || bars.length === 0) return

    const up = cssColor("--up")
    const down = cssColor("--down")
    const upSoft = cssColor("--up", 0.35)
    const downSoft = cssColor("--down", 0.35)
    colorsRef.current = { up, down, upSoft, downSoft }

    const map = new Map<number, Ohlcv>()
    for (const b of bars) map.set(b.time, b)
    barMapRef.current = map

    const width = Math.max(el.clientWidth || 600, 320)
    const height = Math.max(el.clientHeight || 520, 360)

    const chart = createChart(el, {
      width,
      height,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: cssColor("--muted-foreground"),
        fontFamily: getComputedStyle(document.body).fontFamily,
        attributionLogo: false,
        panes: {
          separatorColor: cssColor("--border", 0.9),
          separatorHoverColor: cssColor("--primary", 0.4),
          enableResize: true,
        },
      },
      grid: {
        vertLines: { color: cssColor("--border", 0.45) },
        horzLines: { color: cssColor("--border", 0.45) },
      },
      rightPriceScale: { borderColor: cssColor("--border") },
      timeScale: { borderColor: cssColor("--border"), timeVisible: true, secondsVisible: false },
      crosshair: {
        vertLine: { color: cssColor("--muted-foreground", 0.5), labelBackgroundColor: cssColor("--secondary") },
        horzLine: { color: cssColor("--muted-foreground", 0.5), labelBackgroundColor: cssColor("--secondary") },
      },
      localization: { locale: "zh-CN" },
    })

    // 主图 K 线（Pane 0）
    const candle = chart.addSeries(
      CandlestickSeries,
      {
        upColor: up,
        downColor: down,
        borderVisible: false,
        wickUpColor: up,
        wickDownColor: down,
      },
      0
    )
    candle.setData(
      bars.map((b) => ({
        time: b.time as UTCTimestamp,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
      }))
    )
    candleSeriesRef.current = candle

    // 叠加当前币种的持仓成本线、止损/止盈线与开平仓箭头
    const handles: DragHandle[] = []
    const warn = cssColor("--warn")
    if (trades.length > 0 && bars.length > 1) {
      const tfSec = Math.max(60, bars[1].time - bars[0].time)
      const first = bars[0].time
      const snap = (ms: number) => (Math.floor(ms / 1000 / tfSec) * tfSec) as UTCTimestamp
      const markers: SeriesMarker<Time>[] = []
      for (const t of trades) {
        const openT = snap(t.open_timestamp)
        if (openT >= first) {
          markers.push({
            time: openT,
            position: t.is_short ? "aboveBar" : "belowBar",
            shape: t.is_short ? "arrowDown" : "arrowUp",
            color: t.is_short ? down : up,
            text: t.is_short ? "空" : "多",
          })
        }
        if (t.close_timestamp) {
          const closeT = snap(t.close_timestamp)
          if (closeT >= first) {
            markers.push({
              time: closeT,
              position: "inBar",
              shape: "circle",
              color: cssColor("--foreground"),
              text: "平",
            })
          }
        }
        if (t.is_open) {
          const entry = candle.createPriceLine({
            price: t.open_rate,
            color: t.is_short ? down : up,
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: `${t.is_short ? "空仓" : "持仓"}成本`,
          })
          handles.push({ line: entry, trade: t, kind: "entry", price: t.open_rate })
          if (t.stop_loss_abs) {
            const l = candle.createPriceLine({
              price: t.stop_loss_abs,
              color: warn,
              lineWidth: 1,
              lineStyle: LineStyle.Dotted,
              axisLabelVisible: true,
              title: "止损",
            })
            handles.push({ line: l, trade: t, kind: "sl", price: t.stop_loss_abs })
          }
          if (t.take_profit_abs) {
            const l = candle.createPriceLine({
              price: t.take_profit_abs,
              color: up,
              lineWidth: 1,
              lineStyle: LineStyle.Dotted,
              axisLabelVisible: true,
              title: "止盈",
            })
            handles.push({ line: l, trade: t, kind: "tp", price: t.take_profit_abs })
          }
        }
      }
      if (markers.length > 0) {
        createSeriesMarkers(
          candle,
          markers.sort((a, b) => (a.time as number) - (b.time as number))
        )
      }
    }

    const closes = bars.map((b) => b.close)
    const addLine = (
      values: (number | null)[],
      color: string,
      title: string,
      paneIndex = 0,
      lineStyle: LineStyle = LineStyle.Solid,
      lineWidth: 1 | 2 = 1
    ) => {
      const s = chart.addSeries(
        LineSeries,
        {
          color,
          lineWidth,
          lineStyle,
          title,
          priceLineVisible: false,
          lastValueVisible: false,
        },
        paneIndex
      )
      const pts = []
      for (let i = 0; i < bars.length; i++) {
        if (values[i] != null) pts.push({ time: bars[i].time as UTCTimestamp, value: values[i]! })
      }
      s.setData(pts)
      return s
    }

    if (indicators.ema20) addLine(ema(closes, 20), cssColor("--chart-2"), "", 0)
    if (indicators.ema50) addLine(ema(closes, 50), cssColor("--chart-3"), "", 0, LineStyle.Solid, 2)
    if (indicators.ema200) addLine(ema(closes, 200), cssColor("--chart-4"), "", 0)

    if (indicators.boll) {
      const bb = bollinger(closes, 20, 2)
      addLine(bb.upper, cssColor("--chart-1", 0.75), "", 0, LineStyle.Dashed)
      addLine(bb.middle, cssColor("--chart-1", 0.5), "", 0, LineStyle.Dotted)
      addLine(bb.lower, cssColor("--chart-1", 0.75), "", 0, LineStyle.Dashed)
    }

    if (indicators.chandelier) {
      addLine(chandelierLong(bars, 22, 3), cssColor("--warn"), "", 0, LineStyle.SparseDotted, 2)
    }

    let nextPane = 1

    // 副图：成交量
    if (indicators.volume) {
      const volPane = nextPane++
      const volSeries = chart.addSeries(
        HistogramSeries,
        {
          priceFormat: { type: "volume" },
          priceLineVisible: false,
          lastValueVisible: false,
        },
        volPane
      )
      volSeries.setData(
        bars.map((b) => ({
          time: b.time as UTCTimestamp,
          value: b.volume,
          color: b.close >= b.open ? upSoft : downSoft,
        }))
      )
      volumeSeriesRef.current = volSeries
      chart.panes()[volPane]?.setStretchFactor(0.22)
    } else {
      volumeSeriesRef.current = null
    }

    // 副图：MACD 或 RSI
    if (indicators.oscillator === "macd") {
      const oscPane = nextPane
      const m = macd(closes, 12, 26, 9)
      const hist = chart.addSeries(
        HistogramSeries,
        { priceLineVisible: false, lastValueVisible: false },
        oscPane
      )
      const hPts = []
      for (let i = 0; i < bars.length; i++) {
        if (m.hist[i] != null) {
          hPts.push({
            time: bars[i].time as UTCTimestamp,
            value: m.hist[i]!,
            color: m.hist[i]! >= 0 ? upSoft : downSoft,
          })
        }
      }
      hist.setData(hPts)
      addLine(m.dif, cssColor("--chart-1"), "", oscPane)
      addLine(m.dea, cssColor("--chart-2"), "", oscPane)
      chart.panes()[oscPane]?.setStretchFactor(0.26)
    } else if (indicators.oscillator === "rsi") {
      const oscPane = nextPane
      const rSeries = addLine(rsi(closes, 14), cssColor("--chart-4"), "", oscPane, LineStyle.Solid, 2)
      rSeries.createPriceLine({
        price: 70,
        color: cssColor("--down", 0.55),
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: "70",
      })
      rSeries.createPriceLine({
        price: 30,
        color: cssColor("--up", 0.55),
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: "30",
      })
      chart.panes()[oscPane]?.setStretchFactor(0.26)
    }

    chart.subscribeCrosshairMove((param) => {
      if (!param.time || typeof param.time !== "number") {
        setHovered(null)
        return
      }
      const b = barMapRef.current.get(param.time)
      setHovered(b ?? null)
    })

    // 显式 ResizeObserver 保证切换标签或窗口缩放时立刻重绘，不留空白
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect
      if (rect && rect.width > 0 && rect.height > 0) {
        chart.applyOptions({ width: Math.floor(rect.width), height: Math.floor(rect.height) })
      }
    })
    ro.observe(el)

    const viewKey = `${bars[0].time}:${bars.length > 1 ? bars[1].time - bars[0].time : 0}`
    if (viewRef.current.key === viewKey && viewRef.current.range) {
      chart.timeScale().setVisibleLogicalRange(viewRef.current.range)
    } else {
      chart.timeScale().fitContent()
    }

    // 拖动价格线设置止盈止损：拖止损/止盈线改价，拖持仓成本线新建（向盈利方向为止盈，反向为止损）
    let drag: { h: DragHandle; line: IPriceLine } | null = null
    const yOf = (e: PointerEvent) => e.clientY - el.getBoundingClientRect().top
    const hit = (y: number) =>
      onStopsRef.current
        ? handles.find((h) => {
            const c = candle.priceToCoordinate(h.price)
            return c != null && Math.abs(c - y) <= HIT_PX
          })
        : undefined
    const kindOf = (d: { h: DragHandle }, p: number) => (d.h.kind === "entry" ? kindFromEntry(d.h.trade, p) : d.h.kind)
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return
      const h = hit(yOf(e))
      if (!h) return
      // preventDefault 会吞掉后续兼容 mouse 事件，图表就不会跟着平移
      e.preventDefault()
      e.stopPropagation()
      chart.applyOptions({ handleScroll: false, handleScale: false })
      const line =
        h.kind === "entry"
          ? candle.createPriceLine({
              price: h.price,
              color: warn,
              lineWidth: 1,
              lineStyle: LineStyle.Dashed,
              axisLabelVisible: true,
              title: "",
            })
          : h.line
      drag = { h, line }
      el.setPointerCapture(e.pointerId)
    }
    const onMove = (e: PointerEvent) => {
      const y = yOf(e)
      if (!drag) {
        el.style.cursor = hit(y) ? "ns-resize" : ""
        return
      }
      const p = candle.coordinateToPrice(y)
      if (p == null || !(p > 0)) return
      const kind = kindOf(drag, p)
      drag.line.applyOptions({ price: p, title: kind === "tp" ? "止盈" : "止损", color: kind === "tp" ? up : warn })
    }
    const onUp = () => {
      if (!drag) return
      const d = drag
      drag = null
      chart.applyOptions({ handleScroll: true, handleScale: true })
      const p = d.line.options().price
      const kind = kindOf(d, p)
      const moved = Math.abs(p - d.h.price) > d.h.price * 1e-4
      const ok =
        moved &&
        (onStopsRef.current?.(d.h.trade, kind === "tp" ? { take_profit_abs: p } : { stop_loss_abs: p }) ?? false)
      if (!ok) {
        if (d.h.kind === "entry") candle.removePriceLine(d.line)
        else d.line.applyOptions({ price: d.h.price })
      }
    }
    el.addEventListener("pointerdown", onDown, true)
    el.addEventListener("pointermove", onMove)
    el.addEventListener("pointerup", onUp)
    el.addEventListener("pointercancel", onUp)

    return () => {
      el.removeEventListener("pointerdown", onDown, true)
      el.removeEventListener("pointermove", onMove)
      el.removeEventListener("pointerup", onUp)
      el.removeEventListener("pointercancel", onUp)
      el.style.cursor = ""
      viewRef.current = { key: viewKey, range: chart.timeScale().getVisibleLogicalRange() }
      ro.disconnect()
      candleSeriesRef.current = null
      volumeSeriesRef.current = null
      chart.remove()
    }
  }, [bars, indicators, trades, theme, updown])

  // WebSocket 增量实时更新当前 K 线与成交量柱（不重建图表，无闪烁）
  useEffect(() => {
    if (!liveBar || !candleSeriesRef.current) return
    barMapRef.current.set(liveBar.time, liveBar)
    try {
      candleSeriesRef.current.update({
        time: liveBar.time as UTCTimestamp,
        open: liveBar.open,
        high: liveBar.high,
        low: liveBar.low,
        close: liveBar.close,
      })
      if (volumeSeriesRef.current) {
        volumeSeriesRef.current.update({
          time: liveBar.time as UTCTimestamp,
          value: liveBar.volume,
          color: liveBar.close >= liveBar.open ? colorsRef.current.upSoft : colorsRef.current.downSoft,
        })
      }
    } catch {
      // 忽略乱序旧时间戳推流包
    }
  }, [liveBar])

  const changePct = hud && hud.open > 0 ? ((hud.close - hud.open) / hud.open) * 100 : null
  const isUp = (changePct ?? 0) >= 0

  const chartHeight =
    indicators.oscillator !== "none" && indicators.volume
      ? "h-[540px] sm:h-[580px]"
      : indicators.oscillator !== "none" || indicators.volume
        ? "h-[480px] sm:h-[520px]"
        : "h-[420px] sm:h-[460px]"

  return (
    <div className="flex flex-col gap-2">
      {hud && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-md bg-muted/50 px-3 py-1.5 text-xs tabular-nums">
          <span className="text-muted-foreground">{formatBarTime(hud.time)}</span>
          <span>
            <span className="text-muted-foreground">开 </span>
            {price(hud.open)}
          </span>
          <span>
            <span className="text-muted-foreground">高 </span>
            <span className="text-up">{price(hud.high)}</span>
          </span>
          <span>
            <span className="text-muted-foreground">低 </span>
            <span className="text-down">{price(hud.low)}</span>
          </span>
          <span>
            <span className="text-muted-foreground">收 </span>
            <span className={isUp ? "font-medium text-up" : "font-medium text-down"}>{price(hud.close)}</span>
          </span>
          {changePct != null && (
            <span className={isUp ? "font-medium text-up" : "font-medium text-down"}>
              {changePct >= 0 ? "+" : ""}
              {changePct.toFixed(2)}%
            </span>
          )}
          <span className="text-muted-foreground">
            额 {compactUsd(hud.quoteVolume ?? hud.volume * hud.close)}
          </span>
          <div className="ml-auto hidden flex-wrap items-center gap-2 text-[11px] sm:flex">
            {indicators.ema20 && <span className="text-[var(--chart-2)]">● EMA20</span>}
            {indicators.ema50 && <span className="text-[var(--chart-3)]">● EMA50</span>}
            {indicators.ema200 && <span className="text-[var(--chart-4)]">● EMA200</span>}
            {indicators.boll && <span className="text-[var(--chart-1)]">● BOLL</span>}
            {indicators.chandelier && <span className="text-warn">● ATR止损</span>}
          </div>
        </div>
      )}
      <div ref={containerRef} className={`${chartHeight} w-full`} role="img" aria-label="实时交互式 K 线涨跌图" />
    </div>
  )
}
