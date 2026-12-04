"""
TDCC 集保股權分散分析模組（大戶籌碼變動）

職責範圍：
  1. large_shareholder_rank — 大戶比例增幅與人數增幅排名

運算邏輯：
  - 大戶定義依門檻 level_codes 決定：
      LARGE_LEVEL_1000 = 15（超過 1,000 張）
      LARGE_LEVELS_400 = [12, 13, 14, 15]（400 張以上）
  - 找出資料中最新與次新兩期，計算比例與人數的絕對差值
  - 以 `ratio_change` 降冪排序回傳（不截斷，由呼叫端 split 正負值）

依賴：
  - config.settings.DEFAULT_TOP_N_TDCC（排名預設值）
  - database.transform.normalize_tdcc_dataframe（相容舊版中文與新版英文欄位）
  - 僅 Pandas 矩陣運算，無磁碟 IO 或 API 請求

禁止：
  - 硬編碼中文欄位名稱操作
  - 直接讀取 Parquet / 資料庫
  - Discord Embed 輸出或 print
"""

import pandas as pd
import logging
from typing import Optional

from quant_system_v2.config.settings import DEFAULT_TOP_N_TDCC
from quant_system_v2.database.transform import normalize_tdcc_dataframe
from quant_system_v2.utils.filters import filter_active_equities, filter_etf

logger = logging.getLogger(__name__)

# ==========================================
# 欄位常數（與 schema.py 標準化英文欄位同步）
# ==========================================

_DATE_COL = "date"
_STOCK_ID_COL = "stock_id"
_LEVEL_COL = "holder_level"
_COUNT_COL = "holder_count"
_SHARES_COL = "shares_held"
_PCT_COL = "holding_pct"

# ── 大戶持股分級門檻（官方代碼）──
#   12=400-600張, 13=600-800張, 14=800-1000張, 15=超過1000張
LARGE_LEVEL_1000 = 15               # 大戶(1000)：超過 1,000 張
LARGE_LEVELS_400 = [12, 13, 14, 15]  # 大戶(400)：400 張以上
# 預設門檻（向後相容）：大戶(1000)
_DEFAULT_LARGE_LEVELS = LARGE_LEVEL_1000


def large_shareholder_rank(
    df_tdcc_history: pd.DataFrame,
    level_codes=None,
    top_n: int = DEFAULT_TOP_N_TDCC,
) -> pd.DataFrame:
    """
    計算大戶比例增幅與人數增幅排名。

    對傳入的多期 TDCC 歷史資料，找出最新與次新兩期，
    計算指定門檻（一組持股分級代碼）下大戶群體的占集保比例與人數變化。

    Args:
        df_tdcc_history: 多期合併的 TDCC 集保 DataFrame
            （支援新版英文欄位 date/stock_id/holder_level/holder_count/shares_held/holding_pct、
              舊版中文欄位或兩者混合）
        level_codes: 大戶持股分級門檻，可傳單一整數（如 15=大戶1000）或一組
            代碼（如 LARGE_LEVELS_400=[12,13,14,15]=400張以上）。預設大戶(1000)。
        top_n: 回傳前 N 名（正整數）

    Returns:
        DataFrame 欄位：
          stock_id       — 證券代號（已清理空白）
          ratio_change   — 最新大戶比例 - 次新大戶比例（百分點）
          count_change   — 最新大戶人數 - 次新大戶人數
          latest_ratio   — 最新一期的大戶占集保比例
          latest_count   — 最新一期的大戶人數
        若資料不足兩期則回傳空的 DataFrame
    """
    if df_tdcc_history is None or df_tdcc_history.empty:
        logger.warning("[large_shareholder] 傳入空的 DataFrame")
        return pd.DataFrame()

    df = normalize_tdcc_dataframe(df_tdcc_history)

    # 確認必要欄位存在
    required_cols = [_DATE_COL, _STOCK_ID_COL, _LEVEL_COL, _COUNT_COL, _PCT_COL]
    missing = [c for c in required_cols if c not in df.columns]
    if missing:
        logger.warning(f"[large_shareholder] 缺少必要欄位: {missing}")
        return pd.DataFrame()

    # 過濾權證與 ETF
    df = filter_active_equities(df, id_col=_STOCK_ID_COL)
    df = filter_etf(df, id_col=_STOCK_ID_COL)

    # 排除無效日期並找出唯一日期排序，確認是否有兩期以上
    df = df[df[_DATE_COL].notna()].copy()
    if df.empty:
        logger.warning("[large_shareholder] 過濾後無有效集保資料")
        return pd.DataFrame()

    unique_dates = sorted(df[_DATE_COL].unique())
    if len(unique_dates) < 2:
        logger.warning(
            f"[large_shareholder] 僅有 {len(unique_dates)} 期資料，"
            f"無法計算變動量。日期: {unique_dates}"
        )
        return pd.DataFrame()

    latest_date = unique_dates[-1]
    prev_date = unique_dates[-2]
    logger.info(
        f"[large_shareholder] 比較期間: "
        f"{pd.Timestamp(prev_date).strftime('%Y%m%d')} → "
        f"{pd.Timestamp(latest_date).strftime('%Y%m%d')}"
    )

    # 正規化門檻為一組持股分級代碼（相容單一整數）
    if level_codes is None:
        level_codes = _DEFAULT_LARGE_LEVELS
    if isinstance(level_codes, int):
        codes = [level_codes]
    else:
        codes = list(level_codes)
    if not codes:
        logger.warning("[large_shareholder] 未指定任何持股分級門檻")
        return pd.DataFrame()

    # 確保持股分級為數值後，篩選落在門檻內的分級
    df[_LEVEL_COL] = pd.to_numeric(df[_LEVEL_COL], errors="coerce")
    df_large = df[df[_LEVEL_COL].isin(codes)].copy()
    if df_large.empty:
        logger.warning(f"[large_shareholder] 無大戶資料（holder_level∈{codes}）")
        return pd.DataFrame()

    # 當門檻涵蓋多個分級（如 400 張以上=12~15），同檔股票會跨多列，
    # 需按 (date, stock_id) 聚合：人數加總、占集保庫存數比例加總。
    df_large = df_large.groupby([_DATE_COL, _STOCK_ID_COL], as_index=False).agg(
        **{
            _COUNT_COL: pd.NamedAgg(column=_COUNT_COL, aggfunc="sum"),
            _PCT_COL: pd.NamedAgg(column=_PCT_COL, aggfunc="sum"),
        }
    )
    logger.info(f"[large_shareholder] 門檻=holder_level{codes}，聚合後 {len(df_large)} 檔")

    # 拆分最新與次新兩期
    df_latest = df_large[df_large[_DATE_COL] == latest_date].copy()
    df_prev = df_large[df_large[_DATE_COL] == prev_date].copy()

    if df_latest.empty or df_prev.empty:
        logger.warning(
            "[large_shareholder] 最新或次新期無大戶資料，"
            f"latest={len(df_latest)}, prev={len(df_prev)}"
        )
        return pd.DataFrame()

    # 清理證券代號空白、確認為字串型別
    df_latest.loc[:, _STOCK_ID_COL] = df_latest[_STOCK_ID_COL].astype(str).str.strip()
    df_prev.loc[:, _STOCK_ID_COL] = df_prev[_STOCK_ID_COL].astype(str).str.strip()

    # 選取必要欄位並重新命名避免 merge 衝突
    latest_cols = {
        _STOCK_ID_COL: _STOCK_ID_COL,
        _PCT_COL: "latest_pct",
        _COUNT_COL: "latest_count",
    }
    prev_cols = {
        _STOCK_ID_COL: _STOCK_ID_COL,
        _PCT_COL: "prev_pct",
        _COUNT_COL: "prev_count",
    }

    df_latest_sel = df_latest[list(latest_cols.keys())].rename(columns=latest_cols)
    df_prev_sel = df_prev[list(prev_cols.keys())].rename(columns=prev_cols)

    # Merge（inner join 確保兩期都有資料）
    merged = pd.merge(
        df_latest_sel,
        df_prev_sel,
        on=_STOCK_ID_COL,
        how="inner",
    )

    if merged.empty:
        logger.warning("[large_shareholder] merge 後無共同股票")
        return pd.DataFrame()

    # 計算增幅（適度 round 避免浮點誤差如 0.30000000000000426）
    merged["ratio_change"] = (merged["latest_pct"] - merged["prev_pct"]).round(2)
    merged["count_change"] = (
        (merged["latest_count"] - merged["prev_count"]).fillna(0).round(0).astype(int)
    )
    merged["latest_ratio"] = merged["latest_pct"].round(2)
    merged["latest_count"] = (
        merged["latest_count"].fillna(0).round(0).astype(int)
    )

    # 排序：ratio_change 由高到低（不截斷，由呼叫端自行 split 正負值）
    merged = merged.sort_values(by="ratio_change", ascending=False)

    # 回傳嚴格定義的 5 個英文欄位（不截斷，讓 export_json 自行 split 成正負榜）
    result = merged[
        [
            "stock_id",
            "ratio_change",
            "count_change",
            "latest_ratio",
            "latest_count",
        ]
    ].reset_index(drop=True)

    logger.info(
        f"[large_shareholder] 完成: {len(result)} 筆, "
        f"ratio_buy={len(result[result['ratio_change'] > 0])}, "
        f"ratio_sell={len(result[result['ratio_change'] < 0])}, "
        f"top1={result['stock_id'].iloc[0] if not result.empty else 'N/A'}"
    )
    return result
