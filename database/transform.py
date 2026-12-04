"""
資料清洗與標準化模組

職責範圍：
  1. 將 Crawler 輸出的中文欄位 DataFrame 轉換為全小寫英文欄位
  2. 對數值欄位進行型別轉換（去逗號、強制 numeric、coerce 錯誤）
  3. 不做任何業務邏輯判斷（如計算指標、篩選股票）

依賴：config.schema (COLUMN_MAP, apply_column_mapping)
禁止：硬編碼中文欄位名稱（"日期" 除外，因為這是 crawler 層共用的欄位）
"""

import numpy as np
import pandas as pd
import logging

from quant_system_v2.config.schema import COLUMN_MAP, apply_column_mapping

logger = logging.getLogger(__name__)

# 字串/時間類欄位，不應進行數值轉換
_NON_NUMERIC_COLUMNS = {
    "stock_id",
    "stock_name",
    "date",
    "證券代號",
    "證券名稱",
    "日期",
    "資料日期",
    "代號",
    "名稱",
}


def _to_numeric_series(series: pd.Series) -> pd.Series:
    """將單一欄位轉為數值（去逗號、coerce 無效值；若已為數值型別則直接回傳）。"""
    if pd.api.types.is_numeric_dtype(series) and not pd.api.types.is_bool_dtype(series):
        return series
    return (
        series.astype(str)
        .str.replace(",", "", regex=False)
        .pipe(pd.to_numeric, errors="coerce")
    )


def _clean_stock_id_series(series: pd.Series) -> pd.Series:
    """將字串代號欄位的非空值轉為字串並去除首尾空白，保留空值。"""
    if series.notna().all():
        return series.astype(str).str.strip()
    return series.map(lambda v: str(v).strip() if pd.notna(v) else np.nan)


def _parse_date_series(series: pd.Series) -> pd.Series:
    """
    安全將日期欄位轉為 datetime64。
    若尚非 datetime64（例如整數 20260918 或字串 "20260918"），先轉字串並 strip，
    避免整數被 pd.to_datetime 當作 1970 年起的奈秒數。
    """
    if pd.api.types.is_datetime64_any_dtype(series):
        return series
    if series.notna().all():
        s_str = series.astype(str).str.strip().str.replace(r"\.0$", "", regex=True)
    else:
        s_str = series.map(
            lambda v: str(v).strip() if pd.notna(v) else np.nan
        )
        if hasattr(s_str, "str"):
            s_str = s_str.str.replace(r"\.0$", "", regex=True)

    parsed = pd.to_datetime(s_str, errors="coerce")
    # 若同欄位混有不同日期字串格式（例如 "20260918" 與 "2026-09-25"），對失敗的非空值以 mixed 重試
    failed_mask = series.notna() & parsed.isna()
    if failed_mask.any():
        parsed_retry = pd.to_datetime(
            s_str.loc[failed_mask], format="mixed", errors="coerce"
        )
        parsed = parsed.copy()
        parsed.loc[failed_mask] = parsed_retry
    return parsed


def clean_numeric_columns(df: pd.DataFrame) -> pd.DataFrame:
    """
    將 DataFrame 中的數值欄位進行標準化清洗。

    處理方式：
      1. 排除字串/時間欄位（stock_id, stock_name, date 等）
      2. 對其餘欄位：.astype(str) → 移除逗號 → pd.to_numeric(errors='coerce')
      3. '--'、'X' 等無效字元會被 coerce 為 NaN

    Args:
        df: 輸入 DataFrame（可能含中文或英文欄位名稱）

    Returns:
        數值欄位已轉為數值型別的 DataFrame（其餘欄位保持不變）
    """
    df = df.copy()

    for col in df.columns:
        # 跳過非數值欄位
        if col in _NON_NUMERIC_COLUMNS:
            continue

        # 嘗試轉換為數值
        try:
            df[col] = _to_numeric_series(df[col])
        except Exception as e:
            logger.warning(f"[clean_numeric] 欄位 '{col}' 轉換失敗: {e}")
            continue

    return df


def standardize_dataframe(df: pd.DataFrame) -> pd.DataFrame:
    """
    將原始爬蟲回傳的 DataFrame 標準化為系統內部格式。

    執行流程：
      1. 清理欄位名稱首尾空白與 UTF-8 BOM
      2. apply_column_mapping() — 中文字段 → 英文字段（"日期"/"資料日期" → "date"）
      3. clean_numeric_columns() — 數值欄位清洗
      4. stock_id 去空白、stock_name 缺值補空字串、date 安全轉 datetime64

    缺失值處理策略：
      - stock_name: 填補空字串（避免後續 concat 產生 NaN）
      - 數值欄位: 保留 NaN（讓上層運算邏輯自行決定填補策略）
      - 若 date 為 NaT: 保留，讓上層 filter 處理

    Args:
        df: 來自 crawler 的原始 DataFrame（中文欄位）

    Returns:
        標準化後的 DataFrame（英文欄位、數值已清洗）
    """
    if df is None or df.empty:
        logger.warning("[standardize] 收到空的 DataFrame，直接回傳")
        return df

    # Step 1: 清理欄位名空白與 BOM，再執行中欄位 → 英欄位對映
    df = df.rename(columns=lambda c: str(c).strip().lstrip("\ufeff").strip())
    df = apply_column_mapping(df)
    logger.debug(f"[standardize] 欄位對映後: {list(df.columns)}")

    # Step 1.5: 合併 price_change_sign (+/-) 到 price_change
    # TWSE MI_INDEX: price_change 為絕對值，正負號存在獨立的 price_change_sign 欄位
    # TPEx: price_change 已直接攜帶正負號（+3.50 / -2.00），無 price_change_sign
    if "price_change_sign" in df.columns and "price_change" in df.columns:
        def _merge_sign(row):
            d_val = row["price_change"]
            sign = row["price_change_sign"]
            if pd.isna(d_val) or pd.isna(sign):
                return d_val
            try:
                d_float = float(d_val)
                sign_str = str(sign).strip()
                # TPEx 格式：price_change 本身已含 +/- 符號，不需再處理
                if sign_str == "-" and not str(d_val).startswith("-"):
                    return -abs(d_float)
                elif sign_str == "+" and not str(d_val).startswith("+"):
                    return abs(d_float)
                # 空字串或異常值：保持原值
                return d_val
            except (ValueError, TypeError):
                return d_val

        df["price_change"] = df.apply(_merge_sign, axis=1)
        df = df.drop(columns=["price_change_sign"])

    # Step 2: 數值欄位清洗（去逗號、型別轉換）
    df = clean_numeric_columns(df)

    # Step 3: 字串與缺失值處理
    if "stock_id" in df.columns:
        df["stock_id"] = _clean_stock_id_series(df["stock_id"])

    if "stock_name" in df.columns:
        df["stock_name"] = df["stock_name"].fillna("")

    # date 欄位確保為 datetime64 類型（先轉字串 strip 避免整數日期被當作奈秒）
    if "date" in df.columns:
        df["date"] = _parse_date_series(df["date"])

    logger.info(f"[standardize] 完成: {len(df)} 列, {len(df.columns)} 欄")
    return df


def normalize_tdcc_dataframe(df: pd.DataFrame) -> pd.DataFrame:
    """
    正規化 TDCC 集保 DataFrame，統一輸出標準英文欄位與型別。

    支援三種情況：
      (a) 純舊版中文欄位 DataFrame
          ['日期', '證券代號', '持股分級', '人數', '股數', '占集保庫存數比例%']
      (b) 純新版英文欄位 DataFrame
          ['date', 'stock_id', 'holder_level', 'holder_count', 'shares_held', 'holding_pct']
      (c) storage.py 將舊中文檔與新英文檔 pd.concat 後同時存在中英欄位的混合 DataFrame
          （對對應的中英欄位做 combine_first 合併後移除舊中文欄）

    統一完成數值轉型、stock_id strip 與 date 轉 datetime64。
    """
    if df is None:
        return pd.DataFrame()
    if df.empty and len(df.columns) == 0:
        return df.copy()

    df = df.copy()
    df = df.rename(columns=lambda c: str(c).strip().lstrip("\ufeff").strip())

    for cn_col, eng_col in COLUMN_MAP.items():
        if cn_col not in df.columns:
            continue

        if eng_col not in df.columns:
            df = df.rename(columns={cn_col: eng_col})
        else:
            if eng_col == "date":
                eng_s = _parse_date_series(df[eng_col])
                cn_s = _parse_date_series(df[cn_col])
                df[eng_col] = eng_s.combine_first(cn_s)
            elif eng_col in _NON_NUMERIC_COLUMNS:
                eng_s = _clean_stock_id_series(df[eng_col])
                cn_s = _clean_stock_id_series(df[cn_col])
                df[eng_col] = eng_s.combine_first(cn_s)
            else:
                eng_s = _to_numeric_series(df[eng_col])
                cn_s = _to_numeric_series(df[cn_col])
                df[eng_col] = eng_s.combine_first(cn_s)
            df = df.drop(columns=[cn_col])

    if df.empty:
        return df

    df = clean_numeric_columns(df)

    if "stock_id" in df.columns:
        df["stock_id"] = _clean_stock_id_series(df["stock_id"])

    if "date" in df.columns:
        df["date"] = _parse_date_series(df["date"])

    return df