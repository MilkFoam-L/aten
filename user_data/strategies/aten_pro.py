"""Aten 进阶量化策略库（研究/回测与灰度验证用）。

保留 user_data/strategies/research.py 中的生产基线 AtenMomentum 不变，
在此结合加密货币量化论文与顶级开源框架（Freqtrade / Jesse / NautilusTrader）的最佳实践提供三套互补策略：

1. AtenMultiFactor：多周期复合时序动量（Moskowitz TSMOM）+ 相对 BTC 强度（Liu-Tsyvinski）
   + 双层 BTC 牛熊状态机 + 波动率目标化仓位（Barroso & Santa-Clara）+ Chandelier 3×ATR 动态追踪止损。
2. AtenFundingCarryGuard：在 AtenMultiFactor 之上加入极端暴涨、超高年化波动与单日巨幅振幅熔断，
   防范高控盘妖币插针与连环清算。
3. AtenMeanReversion：4h 周期布林下轨 + RSI 超卖均值回归，与趋势策略低相关互补（严格 ATR 止损与超时退出）。
"""

from datetime import datetime

import numpy as np
import talib.abstract as ta
from pandas import DataFrame

from freqtrade.persistence import Trade
from freqtrade.strategy import IStrategy, merge_informative_pair


def _btc_pair(strategy: IStrategy) -> str:
    return "BTC/USDT:USDT" if strategy.config.get("trading_mode") == "futures" else "BTC/USDT"


class AtenMultiFactor(IStrategy):
    """多周期复合动量 + 相对强弱 + 双层牛熊状态机 + ATR 动态追踪止损。"""

    INTERFACE_VERSION = 3
    timeframe = "1d"
    startup_candle_count = 220
    can_short = False
    minimal_roi = {"0": 100}
    stoploss = -0.15
    use_custom_stoploss = True
    use_exit_signal = True
    process_only_new_candles = True

    # 风险预算（每仓年化波动贡献目标）与单仓硬上限
    risk_per_position = 0.035
    max_position_weight = 0.20
    atr_stop_mult = 3.0

    def leverage(self, pair, current_time, current_rate, proposed_leverage, max_leverage, entry_tag, side, **kwargs) -> float:
        return 1.0

    def informative_pairs(self):
        return [(_btc_pair(self), "1d")]

    def populate_indicators(self, df: DataFrame, metadata: dict) -> DataFrame:
        # 1. 多周期时序动量（14 / 30 / 60 日加权）
        df["ret14"] = df["close"].pct_change(14)
        df["ret20"] = df["close"].pct_change(20)
        df["ret30"] = df["close"].pct_change(30)
        df["ret60"] = df["close"].pct_change(60)
        df["mom_score"] = 0.30 * df["ret14"] + 0.40 * df["ret30"] + 0.30 * df["ret60"]

        # 2. 趋势均线与波动率 / ATR
        df["ema20"] = ta.EMA(df, timeperiod=20)
        df["ema50"] = ta.EMA(df, timeperiod=50)
        df["atr14"] = ta.ATR(df, timeperiod=14)
        df["rsi14"] = ta.RSI(df, timeperiod=14)
        df["vol30"] = df["close"].pct_change().rolling(30).std() * (365 ** 0.5)
        df["day_amp"] = (df["high"] - df["low"]) / df["low"].replace(0, np.nan)

        # 3. 合并 BTC 日线双层牛熊状态与相对强度基准
        btc = self.dp.get_pair_dataframe(_btc_pair(self), "1d").copy()
        btc["sma200"] = btc["close"].rolling(200).mean()
        btc["ema50"] = ta.EMA(btc, timeperiod=50)
        btc["ret20"] = btc["close"].pct_change(20)
        btc["bull"] = (btc["close"] > btc["sma200"]).astype(int)
        btc["strong_bull"] = ((btc["close"] > btc["sma200"]) & (btc["close"] > btc["ema50"])).astype(int)
        btc = btc.rename(columns={"close": "btcclose", "ret20": "btcret20"})
        df = merge_informative_pair(
            df,
            btc[["date", "bull", "strong_bull", "btcclose", "sma200", "btcret20"]],
            self.timeframe,
            "1d",
            ffill=True,
        )
        df["btc_bull"] = df["bull_1d"].fillna(0)
        df["btc_strong_bull"] = df["strong_bull_1d"].fillna(0)
        df["btc_close"] = df["btcclose_1d"]
        df["btc_sma200"] = df["sma200_1d"]
        df["rs_vs_btc"] = df["ret20"] - df["btcret20_1d"].fillna(0)
        return df

    def populate_entry_trend(self, df: DataFrame, metadata: dict) -> DataFrame:
        cond = (
            (df["btc_bull"] >= 1)
            & (df["mom_score"] > 0)
            & (df["ret30"] > 0)
            & (df["close"] > df["ema50"])
            & (df["rs_vs_btc"] >= -0.02)
            & (df["rsi14"] < 80)
            & (df["volume"] > 0)
        )
        df.loc[cond, ["enter_long", "enter_tag"]] = (1, "multifactor_up")
        return df

    def populate_exit_trend(self, df: DataFrame, metadata: dict) -> DataFrame:
        exit_cond = (df["mom_score"] < 0) | ((df["close"] < df["ema50"]) & (df["ret14"] < 0))
        df.loc[exit_cond, "exit_long"] = 1
        return df

    def custom_stake_amount(
        self,
        pair: str,
        current_time: datetime,
        current_rate: float,
        proposed_stake: float,
        min_stake: float | None,
        max_stake: float,
        leverage: float,
        entry_tag: str | None,
        side: str,
        **kwargs,
    ) -> float:
        df, _ = self.dp.get_analyzed_dataframe(pair, self.timeframe)
        if not len(df):
            return 0.0
        last = df.iloc[-1]
        vol = float(last.get("vol30") or 0.0)
        if not vol or vol != vol:
            return 0.0
        # 弱牛市（BTC 高于 SMA200 但跌破 EMA50）自动减半风险预算
        regime_scale = 1.0 if float(last.get("btc_strong_bull") or 0) >= 1 else 0.5
        total = self.wallets.get_total_stake_amount()
        weight = min(self.max_position_weight, (self.risk_per_position * regime_scale) / vol)
        stake = total * weight
        return max(min_stake or 0.0, min(stake, max_stake, proposed_stake))

    def custom_stoploss(
        self,
        pair: str,
        trade: Trade,
        current_time: datetime,
        current_rate: float,
        current_profit: float,
        after_fill: bool,
        **kwargs,
    ) -> float:
        """Chandelier Exit：浮盈达到 8% 以上后，用 3×ATR 追踪止损动态保护利润，最差不超过 -15%。"""
        if current_profit < 0.08 or current_rate <= 0:
            return self.stoploss
        df, _ = self.dp.get_analyzed_dataframe(pair, self.timeframe)
        if not len(df):
            return self.stoploss
        atr = float(df["atr14"].iloc[-1] or 0.0)
        if not atr or atr != atr:
            return self.stoploss
        # 返回相对于 current_rate 的负百分比止损距离
        trail_dist = -(self.atr_stop_mult * atr) / current_rate
        return max(self.stoploss, min(-0.04, trail_dist))


class AtenFundingCarryGuard(AtenMultiFactor):
    """永续合约拥挤度与异动熔断增强版：过滤妖币垂直拉盘、超高波动与极端振幅。"""

    max_annual_vol = 1.60
    max_ret14_pump = 1.00
    max_day_amp = 0.22

    def populate_entry_trend(self, df: DataFrame, metadata: dict) -> DataFrame:
        df = super().populate_entry_trend(df, metadata)
        crowded_or_anomaly = (
            (df["vol30"] > self.max_annual_vol)
            | (df["ret14"] > self.max_ret14_pump)
            | (df["day_amp"] > self.max_day_amp)
        )
        df.loc[crowded_or_anomaly, "enter_long"] = 0
        df.loc[df["enter_long"] == 1, "enter_tag"] = "carry_guard_up"
        return df

    def custom_stake_amount(
        self,
        pair: str,
        current_time: datetime,
        current_rate: float,
        proposed_stake: float,
        min_stake: float | None,
        max_stake: float,
        leverage: float,
        entry_tag: str | None,
        side: str,
        **kwargs,
    ) -> float:
        base = super().custom_stake_amount(
            pair, current_time, current_rate, proposed_stake, min_stake, max_stake, leverage, entry_tag, side, **kwargs
        )
        df, _ = self.dp.get_analyzed_dataframe(pair, self.timeframe)
        if not len(df) or base <= 0:
            return base
        vol = float(df["vol30"].iloc[-1] or 0.0)
        # 年化波动率超过 110% 时触发非线性减仓保护
        if vol > 1.10:
            damp = max(0.35, (1.10 / vol) ** 1.5)
            return max(min_stake or 0.0, base * damp)
        return base


class AtenMeanReversion(IStrategy):
    """4h 短线超卖均值回归实验策略：布林下轨 + RSI 超卖 + 放量止跌 + 严格 ATR 止损与超时退出。"""

    INTERFACE_VERSION = 3
    timeframe = "4h"
    startup_candle_count = 120
    can_short = False
    minimal_roi = {"0": 0.12, "240": 0.06, "720": 0.03}
    stoploss = -0.08
    use_custom_stoploss = True
    use_exit_signal = True
    process_only_new_candles = True

    risk_per_position = 0.02
    max_position_weight = 0.08
    max_hold_hours = 72

    def leverage(self, pair, current_time, current_rate, proposed_leverage, max_leverage, entry_tag, side, **kwargs) -> float:
        return 1.0

    def populate_indicators(self, df: DataFrame, metadata: dict) -> DataFrame:
        bb = ta.BBANDS(df, timeperiod=20, nbdevup=2.2, nbdevdn=2.2)
        df["bb_upper"] = bb["upperband"]
        df["bb_mid"] = bb["middleband"]
        df["bb_lower"] = bb["lowerband"]
        df["rsi14"] = ta.RSI(df, timeperiod=14)
        df["atr14"] = ta.ATR(df, timeperiod=14)
        df["vol_sma20"] = df["volume"].rolling(20).mean()
        df["vol30"] = df["close"].pct_change().rolling(180).std() * ((365 * 6) ** 0.5)
        return df

    def populate_entry_trend(self, df: DataFrame, metadata: dict) -> DataFrame:
        oversold = (
            (df["close"] < df["bb_lower"])
            & (df["rsi14"] < 28)
            & (df["volume"] > 1.2 * df["vol_sma20"])
            & (df["close"] > df["low"] + 0.35 * (df["high"] - df["low"]))
        )
        df.loc[oversold, ["enter_long", "enter_tag"]] = (1, "mean_rev_oversold")
        return df

    def populate_exit_trend(self, df: DataFrame, metadata: dict) -> DataFrame:
        df.loc[(df["close"] > df["bb_mid"]) | (df["rsi14"] > 55), "exit_long"] = 1
        return df

    def custom_exit(
        self,
        pair: str,
        trade: Trade,
        current_time: datetime,
        current_rate: float,
        current_profit: float,
        **kwargs,
    ) -> str | bool | None:
        held_hours = (current_time - trade.open_date_utc).total_seconds() / 3600
        if held_hours >= self.max_hold_hours:
            return "time_stop_72h"
        return None

    def custom_stake_amount(
        self,
        pair: str,
        current_time: datetime,
        current_rate: float,
        proposed_stake: float,
        min_stake: float | None,
        max_stake: float,
        leverage: float,
        entry_tag: str | None,
        side: str,
        **kwargs,
    ) -> float:
        df, _ = self.dp.get_analyzed_dataframe(pair, self.timeframe)
        total = self.wallets.get_total_stake_amount()
        vol = float(df["vol30"].iloc[-1] or 0.0) if len(df) else 0.0
        weight = self.max_position_weight if (not vol or vol != vol) else min(self.max_position_weight, self.risk_per_position / vol)
        return max(min_stake or 0.0, min(total * weight, max_stake, proposed_stake))

    def custom_stoploss(
        self,
        pair: str,
        trade: Trade,
        current_time: datetime,
        current_rate: float,
        current_profit: float,
        after_fill: bool,
        **kwargs,
    ) -> float:
        df, _ = self.dp.get_analyzed_dataframe(pair, self.timeframe)
        if not len(df) or current_rate <= 0:
            return self.stoploss
        atr = float(df["atr14"].iloc[-1] or 0.0)
        if not atr or atr != atr:
            return self.stoploss
        return max(self.stoploss, -(2.0 * atr) / current_rate)
