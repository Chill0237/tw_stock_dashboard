"""
個股歷史 JSON 導出模組 — 批次建立與每日增量更新

資料保留策略：
  - price:  490 筆（由舊到新，ascending）
  - margin:  30 筆
  - chip:    30 筆
  - tdcc:     9 筆

前端 K 線圖慣例：資料由舊到新（ascending by date）。

JSON 儲存位置：
  docs/api/stock/
    index.json        → 所有活躍股票清單
    2330.json         → 個股資料（一檔一包）
    2317.json
    ...

每個 stock JSON 的 schema：
{
  "stock_id": "2330",
  "stock_name": "台積電",
  "updated_at": "2026-07-14T15:30:00",

  "price": [
    { "date": "2025-08-01", "open": 950, "high": 960, "low": 948,
      "close": 955, "volume": 35000000,
      "ma5": 940, "ma10": 935, "ma20": 920,
      "ma60": 900, "ma120": 880, "ma240": 850 }
  ],

  "margin": [
    { "date": "2026-06-15", "fin_balance": 8500, "mar_balance": 320 }
  ],

  "institutional": [
    { "date": "2026-06-15",
      "foreign_buy_sell": 150000, "trust_buy_sell": -2000,
      "prop_buy_sell": 5000, "total_inst_buy_sell": 153000 }
  ],

  "tdcc": [
    { "date": "20260709",
      "levels": [
        { "code": 15, "level": "超過1000張", "count": 1482, "ratio": 85.11 },
        { "code": 14, "level": "800-1000張", "count": 2031, "ratio": 0.35 },
        ...
        { "code": 1,  "level": "不足1張",     "count": 2344648, "ratio": 1.04 }
      ]
    }
  ]
}
"""

import json
import logging
import math
import os
from datetime import datetime
from typing import Optional

import numpy as np
import pandas as pd

from quant_system_v2.config.settings import DATA_DIR
from quant_system_v2.database.storage import load_dataframe, _get_table_dir
from quant_system_v2.database.transform import normalize_tdcc_dataframe
from quant_system_v2.utils.filters import filter_equities_only
from quant_system_v2.utils.industry import INDUSTRY_MAP

logger = logging.getLogger(__name__)

# ==========================================
# 設定
# ==========================================

PRICE_MAX_RECORDS = 490      # 價量保留筆數
MARGIN_MAX_RECORDS = 120     # 融資券保留筆數（前端副圖與 K 線同步，需涵蓋約半年）
CHIP_MAX_RECORDS = 120       # 法人籌碼保留筆數（前端副圖與 K 線同步，需涵蓋約半年）
TDCC_MAX_RECORDS = 9         # 集保保留期數（供前端逐週比較 8 次）

MA_WINDOWS = [5, 10, 20, 60, 120, 240]
MA_COLUMNS = {w: f"ma{w}" for w in MA_WINDOWS}

# 持股分級層級（用於前端金字塔圖，由低持股到高持股，共 15 級）
# code 16 官方留空、code 17 為總和，均不輸出
TDCC_LEVEL_ORDER = [
    "不足1張", "1-5張", "5-10張", "10-15張",
    "15-20張", "20-30張", "30-40張", "40-50張",
    "50-100張", "100-200張", "200-400張",
    "400-600張", "600-800張", "800-1000張", "超過1000張",
]

# TDCC 原始 CSV 的持股分級為數值代碼 (1-17)，其中 1-15 對應官方級距名稱，16 留空、17 為合計
_TDCC_NUMERIC_LEVEL_MAP = {
    "1": "不足1張",
    "2": "1-5張",
    "3": "5-10張",
    "4": "10-15張",
    "5": "15-20張",
    "6": "20-30張",
    "7": "30-40張",
    "8": "40-50張",
    "9": "50-100張",
    "10": "100-200張",
    "11": "200-400張",
    "12": "400-600張",
    "13": "600-800張",
    "14": "800-1000張",
    "15": "超過1000張",
}

# ==========================================
# 路徑解析
# ==========================================


def _resolve_project_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _get_stock_dir() -> str:
    """docs/api/stock/"""
    return os.path.join(_resolve_project_root(), "docs", "api", "stock")


def _get_stock_path(stock_id: str) -> str:
    return os.path.join(_get_stock_dir(), f"{stock_id}.json")


def _get_index_path() -> str:
    return os.path.join(_get_stock_dir(), "index.json")


# ==========================================
# MA 計算
# ==========================================


def _calc_mas(series: pd.Series, window: int) -> pd.Series:
    """計算移動平均，前 window-1 筆為 NaN"""
    return series.rolling(window=window, min_periods=window).mean()


def _compute_price_with_mas(price_df: pd.DataFrame) -> pd.DataFrame:
    """
    對 price DataFrame（已排序 ascending by date）計算各期 MA 與布林通道。
    輸入須包含欄位：date, close_price
    回傳附加 ma5~ma240、bband_upper、bband_lower 的 DataFrame（由舊到新）。

    停牌日（close_price 為 NaN）以前值填充（LOCF）後計算 MA，避免 MA 因單日缺失而永久中斷。
    """
    df = price_df.copy().sort_values("date")
    close = df["close_price"].astype(float)
    # 向前填充停牌日的缺失價格（LOCF），確保 MA 時間序列不中斷
    close = close.ffill()

    for w in MA_WINDOWS:
        col = MA_COLUMNS[w]
        df[col] = _calc_mas(close, w)

    # 布林通道（20MA ± 2σ）
    ma20 = df["ma20"]
    std20 = close.rolling(window=20, min_periods=20).std()
    df["bband_upper"] = round(ma20 + (2 * std20), 2)
    df["bband_lower"] = round(ma20 - (2 * std20), 2)

    # MA 前段 NaN 保留給前端自行判斷是否顯示
    return df


# ==========================================
# 價格資料序列化
# ==========================================


def _price_to_records(df: pd.DataFrame) -> list[dict]:
    """將價格 DataFrame 轉為 JSON records（由舊到新）"""
    records = []
    for _, row in df.iterrows():
        r = {
            "date": str(row["date"].strftime("%Y-%m-%d")),
            "open": _safe_float(row.get("open_price")),
            "high": _safe_float(row.get("high_price")),
            "low": _safe_float(row.get("low_price")),
            "close": _safe_float(row.get("close_price")),
            "volume": _safe_float(row.get("volume")),
        }
        for w in MA_WINDOWS:
            col = MA_COLUMNS[w]
            r[col] = _safe_float(row.get(col))
        r["bband_upper"] = _safe_float(row.get("bband_upper"))
        r["bband_lower"] = _safe_float(row.get("bband_lower"))
        records.append(r)
    return records


def _margin_to_records(df: pd.DataFrame) -> list[dict]:
    """將融資券 DataFrame 轉為 JSON records（由舊到新）"""
    records = []
    for _, row in df.iterrows():
        records.append({
            "date": str(row["date"].strftime("%Y-%m-%d")),
            "fin_balance": _safe_float(row.get("fin_balance")),
            "mar_balance": _safe_float(row.get("mar_balance")),
        })
    return records


def _chip_to_records(df: pd.DataFrame) -> list[dict]:
    """將法人籌碼 DataFrame 轉為 JSON records（由舊到新）"""
    records = []
    for _, row in df.iterrows():
        records.append({
            "date": str(row["date"].strftime("%Y-%m-%d")),
            "foreign_buy_sell": _safe_float(row.get("foreign_buy_sell")),
            "trust_buy_sell": _safe_float(row.get("trust_buy_sell")),
            "prop_buy_sell": _safe_float(row.get("prop_buy_sell")),
            "total_inst_buy_sell": _safe_float(row.get("total_inst_buy_sell")),
        })
    return records


def _tdcc_to_records(df: pd.DataFrame, already_normalized: bool = False) -> list[dict]:
    """
    將集保 DataFrame 轉為 JSON records（由舊到新）。

    每個 record 包含 date（YYYYMMDD 字串）與 levels（持股分級金字塔陣列，15 級）。
    每級包含 code (數值代碼 1-15)、level (中文名稱)、count (人數, int)、ratio (比例%)。
    code 16 官方留空、code 17 為總和，均不輸出。
    """
    if df is None or df.empty:
        return []

    if not already_normalized:
        df = normalize_tdcc_dataframe(df)
    if df.empty or "date" not in df.columns:
        return []

    df = df[df["date"].notna()].sort_values("date")
    if df.empty:
        return []

    # 以日期分組（由舊到新）
    grouped = df.groupby("date", sort=True)
    records = []

    for date_val, group in grouped:
        levels = []
        # 建立 code → {level, count, ratio} 對照
        level_data_map = {}
        for _, row in group.iterrows():
            raw_code = row.get("holder_level")
            if raw_code is None or pd.isna(raw_code):
                continue
            raw_str = str(raw_code).strip()
            if not raw_str:
                continue
            try:
                code_int = int(float(raw_str))
            except (ValueError, TypeError):
                continue
            mapped_level = _TDCC_NUMERIC_LEVEL_MAP.get(str(code_int))
            if not mapped_level:
                # 不在對照表中（例如 code 16 留空、code 17 合計），跳過
                continue
            count_val = int(_safe_float(row.get("holder_count", 0)) or 0)
            ratio_val = _safe_float(row.get("holding_pct"))
            level_data_map[code_int] = {
                "level": mapped_level,
                "count": count_val,
                "ratio": ratio_val if ratio_val is not None else 0.0,
            }

        # 按 code 由小到大輸出 (1→15)，前端渲染時反轉 (大戶在上)
        for code in sorted(level_data_map.keys()):
            data = level_data_map[code]
            levels.append({
                "code": code,
                "level": data["level"],
                "count": data["count"],
                "ratio": data["ratio"],
            })

        date_str = (
            pd.Timestamp(date_val).strftime("%Y%m%d")
            if isinstance(date_val, pd.Timestamp) or hasattr(date_val, "strftime")
            else str(date_val).replace("-", "")[:8]
        )
        records.append({
            "date": date_str,
            "levels": levels,
        })

    return records


# ==========================================
# 工具函數
# ==========================================


def _safe_float(val) -> Optional[float]:
    """將值轉為 float，若無效則回傳 None"""
    if val is None:
        return None
    if isinstance(val, float):
        if math.isnan(val) or math.isinf(val):
            return None
        return round(val, 2)
    try:
        v = float(val)
        if math.isnan(v) or math.isinf(v):
            return None
        return round(v, 2)
    except (ValueError, TypeError):
        return None


def _load_stock_json(stock_id: str) -> Optional[dict]:
    """讀取既有的個股 JSON"""
    path = _get_stock_path(stock_id)
    if not os.path.exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception as e:
        logger.warning(f"  讀取 {stock_id}.json 失敗: {e}")
        return None


def _save_stock_json(stock_id: str, data: dict) -> bool:
    """原子寫入個股 JSON"""
    path = _get_stock_path(stock_id)
    parent_dir = os.path.dirname(path)
    tmp_path = os.path.join(parent_dir, f".{os.path.basename(path)}.{os.getpid()}.tmp")
    try:
        os.makedirs(parent_dir, exist_ok=True)
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
        return True
    except Exception as e:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        logger.error(f"  寫入 {stock_id}.json 失敗: {e}")
        return False


def _load_index() -> dict[str, str]:
    """讀取既有的 index.json，回傳 {stock_id: stock_name} 對照表"""
    path = _get_index_path()
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, list):
            return {}
        result: dict[str, str] = {}
        for item in data:
            if not isinstance(item, dict):
                continue
            sid = str(item.get("stock_id") or "").strip()
            name = str(item.get("stock_name") or "").strip()
            if sid and name:
                result[sid] = name
        return result
    except Exception as e:
        logger.warning(f"  讀取 index.json 失敗: {e}")
        return {}


def _save_index(index_data: list[dict]) -> None:
    """原子寫入 index.json（所有活躍股票清單）"""
    path = _get_index_path()
    parent_dir = os.path.dirname(path)
    tmp_path = os.path.join(parent_dir, f".index.json.{os.getpid()}.tmp")
    try:
        os.makedirs(parent_dir, exist_ok=True)
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(index_data, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, path)
        logger.info(f"  ✅ index.json 已更新 ({len(index_data)} 檔股票)")
    except Exception as e:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        logger.error(f"  ❌ index.json 寫入失敗: {e}")


# ==========================================
# 核心：批次產生所有個股 JSON
# ==========================================


def _build_index_from_parquet(stock_ids: set[str]) -> list[dict]:
    """
    從最新的 daily_price Parquet 建立股票清單（由新到舊掃描最多 10 檔補齊股名，
    避免最新一日單邊市場爬取失敗時遺失股名）。
    回傳 list[{"stock_id": ..., "stock_name": ...}]
    """
    table_dir = _get_table_dir("daily_price")
    if not os.path.isdir(table_dir):
        return [{"stock_id": sid, "stock_name": ""} for sid in sorted(stock_ids)]

    parquet_files = sorted(
        [f for f in os.listdir(table_dir) if f.endswith(".parquet")]
    )
    if not parquet_files:
        return [{"stock_id": sid, "stock_name": ""} for sid in sorted(stock_ids)]

    names: dict[str, str] = {}
    for fname in reversed(parquet_files[-10:]):
        fpath = os.path.join(table_dir, fname)
        try:
            df = pd.read_parquet(fpath, engine="pyarrow")
            if df.empty or "stock_id" not in df.columns or "stock_name" not in df.columns:
                continue
            df = df[df["stock_id"].isin(stock_ids)]
            for sid, sname in zip(df["stock_id"], df["stock_name"]):
                sid_str = str(sid).strip()
                if not sid_str or names.get(sid_str):
                    continue
                if pd.notna(sname):
                    name_str = str(sname).strip()
                    if name_str:
                        names[sid_str] = name_str
            if len(names) >= len(stock_ids):
                break
        except Exception as e:
            logger.warning(f"  從 {fpath} 建立 index 失敗: {e}")

    return [
        {"stock_id": sid, "stock_name": names.get(sid, "")}
        for sid in sorted(stock_ids)
    ]


def _load_price_history_all(table_dir: str, max_files: int) -> pd.DataFrame:
    """
    讀取 daily_price 目錄下最新的 max_files 個 Parquet 並合併。

    用於批次產生時一次載入所有股票的歷史價量。
    """
    if not os.path.isdir(table_dir):
        return pd.DataFrame()

    parquet_files = sorted(
        [f for f in os.listdir(table_dir) if f.endswith(".parquet")]
    )
    selected = parquet_files[-max_files:]

    dfs = []
    for fname in selected:
        fpath = os.path.join(table_dir, fname)
        try:
            df = pd.read_parquet(fpath, engine="pyarrow")
            if not df.empty:
                dfs.append(df)
        except Exception as e:
            logger.warning(f"  略過 {fname}: {e}")
            continue

    if not dfs:
        return pd.DataFrame()

    combined = pd.concat(dfs, ignore_index=True)
    logger.info(f"  已載入 {len(selected)} 個價量檔案 ({len(combined)} 列)")
    return combined


def _load_margin_history_all(table_dir, max_files):
    """讀取 daily_margin 目錄下最新的 max_files 個 Parquet 並合併"""
    return _load_recent_all(table_dir, max_files, "融資券")


def _load_chip_history_all(table_dir, max_files):
    """讀取 daily_chip 目錄下最新的 max_files 個 Parquet 並合併"""
    return _load_recent_all(table_dir, max_files, "法人籌碼")


def _load_recent_all(table_dir: str, max_files: int, label: str) -> pd.DataFrame:
    """通用：讀取目錄下最新的 max_files 個 Parquet 並合併"""
    if not os.path.isdir(table_dir):
        return pd.DataFrame()

    parquet_files = sorted(
        [f for f in os.listdir(table_dir) if f.endswith(".parquet")]
    )
    selected = parquet_files[-max_files:]

    dfs = []
    for fname in selected:
        fpath = os.path.join(table_dir, fname)
        try:
            df = pd.read_parquet(fpath, engine="pyarrow")
            if not df.empty:
                dfs.append(df)
        except Exception as e:
            logger.warning(f"  略過 {fname}: {e}")
            continue

    if not dfs:
        return pd.DataFrame()

    combined = pd.concat(dfs, ignore_index=True)
    logger.info(f"  已載入 {len(selected)} 個{label}檔案 ({len(combined)} 列)")
    return combined


def _load_tdcc_history_all(table_dir: str, max_files: int) -> pd.DataFrame:
    """讀取 weekly_tdcc 目錄下最新的 max_files 個 Parquet 並合併"""
    return _load_recent_all(table_dir, max_files, "集保")


def generate_all() -> int:
    """
    批次產生所有個股的歷史 JSON（首次執行用）。

    Returns:
        int: 成功產出的股票數
    """
    from quant_system_v2.database.storage import _get_table_dir

    project_root = _resolve_project_root()
    data_dir = os.path.join(project_root, DATA_DIR, "parquet")

    logger.info("=" * 50)
    logger.info("  批次產生個股歷史 JSON")
    logger.info("=" * 50)
    logger.info("")

    # 1. 載入所有價量歷史（490 日）
    price_dir = os.path.join(data_dir, "daily_price")
    logger.info("[載入] 價量歷史 (490 日)...")
    df_price_all = _load_price_history_all(price_dir, PRICE_MAX_RECORDS)
    if df_price_all.empty:
        logger.error("❌ 無價量資料，無法產生個股 JSON")
        return 0

    # 2. 載入融資券歷史（30 日）
    margin_dir = os.path.join(data_dir, "daily_margin")
    logger.info("[載入] 融資券歷史 (30 日)...")
    df_margin_all = _load_margin_history_all(margin_dir, MARGIN_MAX_RECORDS)

    # 3. 載入法人籌碼歷史（30 日）
    chip_dir = os.path.join(data_dir, "daily_chip")
    logger.info("[載入] 法人籌碼歷史 (30 日)...")
    df_chip_all = _load_chip_history_all(chip_dir, CHIP_MAX_RECORDS)

    # 4. 載入集保歷史（9 期）
    tdcc_dir = os.path.join(data_dir, "weekly_tdcc")
    logger.info(f"[載入] 集保歷史 ({TDCC_MAX_RECORDS} 期)...")
    df_tdcc_all = normalize_tdcc_dataframe(
        _load_tdcc_history_all(tdcc_dir, TDCC_MAX_RECORDS)
    )

    # 5. 過濾非現貨商品（ETF/權證/REITs/ETN/TDR）
    logger.info(f"[過濾] 排除非現貨商品...")
    df_price_all = filter_equities_only(df_price_all, id_col="stock_id")

    # 6. 取得所有股票 ID
    stock_ids = set(df_price_all["stock_id"].unique())
    logger.info(f"  股票總數 (已過濾): {len(stock_ids)}")

    # 6. 建立 index
    index_data = _build_index_from_parquet(stock_ids)
    stock_name_map = {item["stock_id"]: item["stock_name"] for item in index_data}

    # 6.5 依 stock_id 預先分組，避免迴圈內 O(N^2) 全表過濾
    price_groups = _group_by_stock_id(df_price_all)
    margin_groups = _group_by_stock_id(df_margin_all)
    chip_groups = _group_by_stock_id(df_chip_all)
    tdcc_groups = _group_by_stock_id(df_tdcc_all)

    # 7. 逐檔股票產生 JSON
    success_count = 0
    total = len(stock_ids)

    for i, stock_id in enumerate(sorted(stock_ids)):
        stock_name = stock_name_map.get(stock_id, "")

        if (i + 1) % 100 == 0:
            logger.info(f"  進度: {i + 1}/{total} ({success_count} 成功)")

        # 7a. 價格 + MA
        df_stock_price = price_groups.get(stock_id)
        if df_stock_price is None or df_stock_price.empty:
            continue

        df_price_with_ma = _compute_price_with_mas(df_stock_price)
        price_records = _price_to_records(df_price_with_ma)

        # 7b. 融資券
        margin_records = []
        df_stock_margin = margin_groups.get(stock_id)
        if df_stock_margin is not None and not df_stock_margin.empty:
            margin_records = _margin_to_records(df_stock_margin.sort_values("date"))

        # 7c. 法人籌碼
        chip_records = []
        df_stock_chip = chip_groups.get(stock_id)
        if df_stock_chip is not None and not df_stock_chip.empty:
            chip_records = _chip_to_records(df_stock_chip.sort_values("date"))

        # 7d. 集保
        tdcc_records = []
        df_stock_tdcc = tdcc_groups.get(stock_id)
        if df_stock_tdcc is not None and not df_stock_tdcc.empty:
            tdcc_records = _tdcc_to_records(
                df_stock_tdcc.sort_values("date"),
                already_normalized=True,
            )

        # 7e. 組裝 JSON
        now_str = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
        stock_data = {
            "stock_id": stock_id,
            "stock_name": stock_name,
            "industry": INDUSTRY_MAP.get(stock_id, ""),
            "updated_at": now_str,
            "price": price_records,
            "margin": margin_records,
            "institutional": chip_records,
            "tdcc": tdcc_records,
        }

        ok = _save_stock_json(stock_id, stock_data)
        if ok:
            success_count += 1

    # 8. 寫入 index.json
    _save_index(index_data)

    logger.info("")
    logger.info(f"✅ 批次產生完成: {success_count}/{total} 檔股票")
    return success_count


# ==========================================
# 核心：每日增量更新
# ==========================================


def _append_array(existing: list, new_records: list, max_len: int) -> list:
    """
    將新記錄追加到現有陣列末端（兩者皆為 ascending by date），
    並截斷至 max_len 筆（從前端刪除最舊的）。

    為避免重複，new_records 中若已有相同 date 則跳過。
    """
    if not new_records:
        return existing

    # 建立既有日期的 set
    existing_dates = {r.get("date") for r in existing if "date" in r}

    # 過濾 new_records 中尚未出現的
    to_append = [r for r in new_records if r.get("date") not in existing_dates]

    if not to_append:
        return existing

    combined = existing + to_append

    # 依 date 排序
    combined.sort(key=lambda r: r.get("date", ""))

    # 截斷：保留最末 max_len 筆
    if len(combined) > max_len:
        combined = combined[-max_len:]

    return combined


_MAX_WINDOW_BEFORE = max(MA_WINDOWS) - 1  # 239
"""最大 MA window (240) 需要的前置筆數，用於增量更新時只取最後這些 close 計算新資料的 MA。"""


def _locf_fill(closes: list) -> list:
    """
    對收盤價陣列執行向前填充（LOCF, Last Observation Carried Forward）：
    停牌日（None）以前一交易日有效收盤價填充；開頭尚無有效值前的 None 維持為 None。
    """
    last_valid = None
    filled = []
    for v in closes:
        if v is not None:
            last_valid = v
            filled.append(v)
        else:
            filled.append(last_valid)  # 若至今尚無有效值則為 None
    return filled


def _compute_ma_last_point(closes: list) -> dict:
    """
    對 closes 陣列的最後一筆計算 ma5~ma240。

    使用 LOCF（Last Observation Carried Forward）處理缺失值：停牌日無收盤價時，
    以前一交易日收盤價填充，確保時間序列不中斷且不將停牌日視為 0 元。

    例如 closes 長度為 240：
      ma5  = mean(closes[-5:])
      ma10 = mean(closes[-10:])
      ...
      ma240 = mean(closes)  (全部 240 筆)

    Args:
        closes: 包含前置資料 + 新資料的 close 值陣列（由舊到新）

    Returns:
        dict: { "ma5": ..., "ma10": ..., ..., "ma240": ... }
              若長度不足 window，該 ma 設為 None
    """
    filled = _locf_fill(closes)

    # 若全部為 None，所有 MA 皆 None
    if not filled or filled[-1] is None:
        return {MA_COLUMNS[w]: None for w in MA_WINDOWS}

    mas = {}
    total = len(filled)
    for w in MA_WINDOWS:
        key = MA_COLUMNS[w]
        if total >= w:
            window = filled[-w:]
            # LOCF 後可能仍有 None（陣列開頭尚無有效值時），
            # 此時資料不足以計算該期 MA，回傳 None
            if None in window:
                mas[key] = None
            else:
                mas[key] = round(sum(window) / w, 2)
        else:
            mas[key] = None
    return mas


def _compute_bband_last_point(
    closes: list,
) -> tuple[Optional[float], Optional[float]]:
    """
    對 closes 陣列的最後一筆計算 20 日布林通道（20MA ± 2σ，ddof=1）。

    與 _compute_ma_last_point() 一致，透過 _locf_fill() 對停牌日（None）向前填充後
    再取最後 20 筆計算，確保與批次計算 _compute_price_with_mas() 的 ffill() 行為一致。

    Args:
        closes: 包含前置資料 + 新資料的 close 值陣列（由舊到新）

    Returns:
        tuple[Optional[float], Optional[float]]: (bband_upper, bband_lower)
        若有效樣本不足 20 筆（例如新上市前 19 日或開頭含 None），回傳 (None, None)
    """
    filled = _locf_fill(closes)
    if len(filled) < 20:
        return None, None

    window = filled[-20:]
    if None in window:
        return None, None

    arr = np.array(window, dtype=float)
    ma20_val = float(np.mean(arr))
    std20_val = float(np.std(arr, ddof=1))
    bband_upper = _safe_float(round(ma20_val + (2 * std20_val), 2))
    bband_lower = _safe_float(round(ma20_val - (2 * std20_val), 2))
    return bband_upper, bband_lower


def _group_by_stock_id(df: Optional[pd.DataFrame]) -> dict[str, pd.DataFrame]:
    """將 DataFrame 依 stock_id 預先分組，供個股迴圈 O(1) 查詢"""
    if df is None or df.empty or "stock_id" not in df.columns:
        return {}
    return {str(sid): group for sid, group in df.groupby("stock_id", sort=False)}


def _load_tdcc_grouped(tdcc_dir: str, max_len: int) -> dict[str, pd.DataFrame]:
    """
    在迴圈外一次讀取最新 max_len + 1 個 weekly_tdcc Parquet，
    執行標準化（相容新舊中英欄位）並依 stock_id 分組回傳。
    """
    if not os.path.isdir(tdcc_dir):
        return {}

    parquet_files = sorted(
        f for f in os.listdir(tdcc_dir) if f.endswith(".parquet")
    )
    if not parquet_files:
        return {}

    selected = parquet_files[-(max_len + 1):]
    dfs = []
    for fname in selected:
        fpath = os.path.join(tdcc_dir, fname)
        try:
            df = pd.read_parquet(fpath, engine="pyarrow")
            if not df.empty:
                df = normalize_tdcc_dataframe(df)
                if not df.empty and "stock_id" in df.columns:
                    dfs.append(df)
        except Exception as e:
            logger.warning(f"  略過 TDCC 檔案 {fname}: {e}")
            continue

    if not dfs:
        return {}

    combined = pd.concat(dfs, ignore_index=True)
    if "date" in combined.columns:
        combined = combined.sort_values("date")
    return _group_by_stock_id(combined)


def _update_price_incremental(
    existing_records: list[dict],
    new_df: Optional[pd.DataFrame],
    stock_id: str,
    max_len: int,
) -> list[dict]:
    """
    增量更新價格資料（低成本版本）。

    策略：
      1. 將新資料（當日或補登的舊日期）轉為 record
      2. 若已存在相同 date，跳過
      3. 依日期找出嚴格早於 new_date 的前置 records，取出最後 239 筆 close +
         新資料的 close → 透過 LOCF 向前填充停牌日後，對該筆計算 ma5~ma240
      4. 沿用同一組 trailing_closes 經 LOCF 填充後的最後 20 筆 →
         計算 bband_upper/lower（np.std ddof=1，停牌處理與批次 ffill 完全一致）
      5. 依日期插入正確位置並保持由舊到新排序，截斷至 max_len 筆

    關鍵：不重建既有 records 的 MA/BB，歷史 MA/BB 是歷史事實，不會因新資料而改變。
    """
    if new_df is None or new_df.empty:
        return existing_records

    # 取得該股票的當日資料（若傳入已是預分組單股 DataFrame，直接取用避免重複掃描）
    if len(new_df) == 1 and str(new_df["stock_id"].iat[0]) == stock_id:
        df_stock = new_df
    else:
        df_stock = new_df[new_df["stock_id"] == stock_id]
        if df_stock.empty:
            return existing_records

    # 取得當日資料（取最後一筆，當日可能只有一筆）
    latest_row = df_stock.iloc[-1]
    new_date = str(latest_row["date"].strftime("%Y-%m-%d"))

    # 確保既有 records 由舊到新排序
    records = sorted(existing_records, key=lambda r: r.get("date", ""))

    # 檢查是否已存在
    if any(r.get("date") == new_date for r in records):
        return records

    # 僅取嚴格早於 new_date 的前置 records（最多 239 筆），避免補舊日期時誤用未來收盤價
    prior_records = [r for r in records if r.get("date", "") < new_date]
    trailing_closes = [
        r.get("close") for r in prior_records[-_MAX_WINDOW_BEFORE:]
    ]

    # 加入新 close（可能為 None，由 LOCF 處理）
    new_close = _safe_float(latest_row.get("close_price"))
    trailing_closes.append(new_close)

    # 計算新資料的 MA 與 20 日布林通道（皆使用 LOCF 處理停牌日）
    mas = _compute_ma_last_point(trailing_closes)
    bband_upper, bband_lower = _compute_bband_last_point(trailing_closes)

    # 建立新 record
    new_record = {
        "date": new_date,
        "open": _safe_float(latest_row.get("open_price")),
        "high": _safe_float(latest_row.get("high_price")),
        "low": _safe_float(latest_row.get("low_price")),
        "close": new_close,
        "volume": _safe_float(latest_row.get("volume")),
        "bband_upper": bband_upper,
        "bband_lower": bband_lower,
    }
    for w in MA_WINDOWS:
        new_record[MA_COLUMNS[w]] = mas.get(MA_COLUMNS[w])

    # 依日期插入正確位置並截斷至 max_len
    insert_idx = len(prior_records)
    records.insert(insert_idx, new_record)
    if len(records) > max_len:
        records = records[-max_len:]

    return records


def _update_margin_incremental(
    existing_records: list[dict],
    new_df: Optional[pd.DataFrame],
    stock_id: str,
    max_len: int,
) -> list[dict]:
    """增量更新融資券資料"""
    if new_df is None or new_df.empty:
        return existing_records

    if len(new_df) == 1 and str(new_df["stock_id"].iat[0]) == stock_id:
        df_stock = new_df
    else:
        df_stock = new_df[new_df["stock_id"] == stock_id]
        if df_stock.empty:
            return existing_records

    new_records = _margin_to_records(df_stock.sort_values("date"))
    return _append_array(existing_records, new_records, max_len)


def _update_chip_incremental(
    existing_records: list[dict],
    new_df: Optional[pd.DataFrame],
    stock_id: str,
    max_len: int,
) -> list[dict]:
    """增量更新法人籌碼資料"""
    if new_df is None or new_df.empty:
        return existing_records

    if len(new_df) == 1 and str(new_df["stock_id"].iat[0]) == stock_id:
        df_stock = new_df
    else:
        df_stock = new_df[new_df["stock_id"] == stock_id]
        if df_stock.empty:
            return existing_records

    new_records = _chip_to_records(df_stock.sort_values("date"))
    return _append_array(existing_records, new_records, max_len)


def update_tdcc_stock_jsons() -> int:
    """
    輕量級：僅掃描 weekly_tdcc 目錄，對所有既有個股 JSON 更新 tdcc 段落。

    不依賴 daily_price Parquet，可在週末或假日獨立執行。
    僅讀寫個股 JSON 的 tdcc 段落與 updated_at，不觸及其他欄位。

    Returns:
        int: 實際更新 tdcc 段落的股票數
    """
    project_root = _resolve_project_root()
    tdcc_dir = os.path.join(project_root, DATA_DIR, "parquet", "weekly_tdcc")

    if not os.path.isdir(tdcc_dir):
        logger.warning("[tdcc_stock] weekly_tdcc 目錄不存在")
        return 0

    stock_dir = _get_stock_dir()
    if not os.path.isdir(stock_dir):
        logger.warning("[tdcc_stock] stock 目錄不存在")
        return 0

    json_files = [
        f for f in os.listdir(stock_dir)
        if f.endswith(".json") and f != "index.json"
    ]
    if not json_files:
        logger.warning("[tdcc_stock] 無個股 JSON")
        return 0

    # 在迴圈外一次載入並分組 weekly_tdcc
    tdcc_groups = _load_tdcc_grouped(tdcc_dir, TDCC_MAX_RECORDS)
    if not tdcc_groups:
        logger.warning("[tdcc_stock] 無可用的 weekly_tdcc 資料")
        return 0

    now_str = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    updated_count = 0

    for fname in json_files:
        stock_id = fname.replace(".json", "")
        existing = _load_stock_json(stock_id)
        if existing is None:
            continue

        old_tdcc = existing.get("tdcc", [])
        new_tdcc = _update_tdcc_incremental(
            old_tdcc, tdcc_groups, stock_id, TDCC_MAX_RECORDS
        )

        # 僅在實際變動時寫入（比較筆數或最後一筆日期）
        changed = False
        if len(new_tdcc) != len(old_tdcc):
            changed = True
        elif new_tdcc and old_tdcc:
            changed = new_tdcc[-1].get("date") != old_tdcc[-1].get("date")

        if changed:
            existing["tdcc"] = new_tdcc
            existing["industry"] = existing.get("industry") or INDUSTRY_MAP.get(stock_id, "")
            existing["updated_at"] = now_str
            if _save_stock_json(stock_id, existing):
                updated_count += 1

    logger.info(
        f"[tdcc_stock] ✅ 個股 JSON tdcc 更新完成: {updated_count}/{len(json_files)} 檔"
    )
    return updated_count


def _update_tdcc_incremental(
    existing_records: list[dict],
    tdcc_source,
    stock_id: str,
    max_len: int,
) -> list[dict]:
    """
    增量更新集保資料。

    tdcc_source 支援三種型態：
      - dict[str, pd.DataFrame]：迴圈外預先載入並依 stock_id 分組的快取（推薦）
      - pd.DataFrame：已載入之單股或多股 TDCC DataFrame
      - str：weekly_tdcc 目錄路徑（向後相容 fallback）
    """
    if tdcc_source is None:
        return existing_records

    if isinstance(tdcc_source, dict):
        df_stock = tdcc_source.get(stock_id)
        if df_stock is None or df_stock.empty:
            return existing_records
        new_records = _tdcc_to_records(df_stock, already_normalized=True)
    elif isinstance(tdcc_source, pd.DataFrame):
        if tdcc_source.empty:
            return existing_records
        df_norm = normalize_tdcc_dataframe(tdcc_source)
        if "stock_id" not in df_norm.columns:
            return existing_records
        df_stock = df_norm[df_norm["stock_id"] == stock_id]
        if df_stock.empty:
            return existing_records
        new_records = _tdcc_to_records(df_stock, already_normalized=True)
    elif isinstance(tdcc_source, str):
        tdcc_groups = _load_tdcc_grouped(tdcc_source, max_len)
        df_stock = tdcc_groups.get(stock_id)
        if df_stock is None or df_stock.empty:
            return existing_records
        new_records = _tdcc_to_records(df_stock, already_normalized=True)
    else:
        return existing_records

    if not new_records:
        return existing_records

    # 只保留最新 max_len 筆
    if len(new_records) > max_len:
        new_records = new_records[-max_len:]

    return new_records


def update_daily(target_date: str) -> int:
    """
    每日增量更新個股 JSON。

    流程：
      1. 讀取當日的 daily_price / daily_margin / daily_chip Parquet
      2. 對每檔有價量資料的股票，更新其 JSON
      3. 檢查 tdcc 是否有新資料

    Args:
        target_date: YYYYMMDD

    Returns:
        int: 更新的股票數
    """
    from quant_system_v2.database.storage import _get_table_dir

    d = target_date.replace("-", "")
    logger.info(f"[stock_api] 增量更新: {d}")

    # 1. 讀取當日資料
    df_price_today = load_dataframe("daily_price", d)
    if df_price_today.empty:
        logger.warning(f"  {d} 無價量資料，跳過增量更新")
        return 0

    df_margin_today = load_dataframe("daily_margin", d)
    df_chip_today = load_dataframe("daily_chip", d)

    # 2. 過濾非現貨商品（先過濾，再取 stock_ids）
    # (已由 run.py 的 crawler 階段過濾，但為安全再過濾一次)
    for _df in [df_price_today, df_margin_today, df_chip_today]:
        if _df is not None and not _df.empty and "stock_id" in _df.columns:
            filter_equities_only(_df, id_col="stock_id", inplace=True)

    # 3. 取得當日有價量的股票 ID（已過濾，僅含現貨）與名稱對照（保留既有股名）
    stock_ids_today = set(df_price_today["stock_id"].unique())
    stock_names = _load_index()
    if not df_price_today.empty and "stock_name" in df_price_today.columns:
        for sid, sname in zip(df_price_today["stock_id"], df_price_today["stock_name"]):
            sid_str = str(sid).strip()
            if sid_str and pd.notna(sname):
                name_str = str(sname).strip()
                if name_str:
                    stock_names[sid_str] = name_str

    # 4. 在迴圈外預先分組與載入集保資料，避免每檔股票重複掃描與讀檔
    tdcc_dir = os.path.join(
        _resolve_project_root(), DATA_DIR, "parquet", "weekly_tdcc"
    )
    price_groups = _group_by_stock_id(df_price_today)
    margin_groups = _group_by_stock_id(df_margin_today)
    chip_groups = _group_by_stock_id(df_chip_today)
    tdcc_groups = _load_tdcc_grouped(tdcc_dir, TDCC_MAX_RECORDS)

    now_str = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    update_count = 0

    for stock_id in sorted(stock_ids_today):
        # 讀取既有 JSON
        existing = _load_stock_json(stock_id)
        if existing is None:
            # 若股票尚未被批次產生，從歷史資料建立
            logger.info(f"  ⚠️  {stock_id} 尚無 JSON，建立基礎資料...")
            existing = {
                "stock_id": stock_id,
                "stock_name": stock_names.get(stock_id, ""),
                "industry": INDUSTRY_MAP.get(stock_id, ""),
                "updated_at": now_str,
                "price": [],
                "margin": [],
                "institutional": [],
                "tdcc": [],
            }
        else:
            existing_name = str(existing.get("stock_name") or "").strip()
            if not existing_name and stock_names.get(stock_id):
                existing["stock_name"] = stock_names[stock_id]
            elif existing_name and not stock_names.get(stock_id):
                stock_names[stock_id] = existing_name

        # 更新價格
        existing["price"] = _update_price_incremental(
            existing.get("price", []),
            price_groups.get(stock_id),
            stock_id,
            PRICE_MAX_RECORDS,
        )

        # 更新融資券
        existing["margin"] = _update_margin_incremental(
            existing.get("margin", []),
            margin_groups.get(stock_id),
            stock_id,
            MARGIN_MAX_RECORDS,
        )

        # 更新法人籌碼
        existing["institutional"] = _update_chip_incremental(
            existing.get("institutional", []),
            chip_groups.get(stock_id),
            stock_id,
            CHIP_MAX_RECORDS,
        )

        # 更新集保（若有新資料）
        # 集保為週資料，僅在 tdcc 有新檔案時才變動
        existing["tdcc"] = _update_tdcc_incremental(
            existing.get("tdcc", []),
            tdcc_groups,
            stock_id,
            TDCC_MAX_RECORDS,
        )

        # 確保 industry 欄位存在（向後相容舊 JSON）
        existing["industry"] = existing.get("industry") or INDUSTRY_MAP.get(stock_id, "")
        existing["updated_at"] = now_str

        # 寫入
        ok = _save_stock_json(stock_id, existing)
        if ok:
            update_count += 1

    # 5. 更新 index.json（保留既有 index.json 或個股 JSON 裡的 stock_name）
    stock_dir = _get_stock_dir()
    existing_ids = set()
    if os.path.isdir(stock_dir):
        for fname in os.listdir(stock_dir):
            if fname.endswith(".json") and fname != "index.json":
                sid = fname.replace(".json", "")
                existing_ids.add(sid)

    index_data = []
    for sid in sorted(existing_ids):
        name = stock_names.get(sid, "")
        if not name:
            stock_json = _load_stock_json(sid)
            if stock_json:
                name = str(stock_json.get("stock_name") or "").strip()
        index_data.append({"stock_id": sid, "stock_name": name})
    _save_index(index_data)

    logger.info(f"  ✅ 增量更新完成: {update_count} 檔股票")
    return update_count


# ==========================================
# Entry Point
# ==========================================


if __name__ == "__main__":
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s | %(name)s | %(levelname)s | %(message)s",
        datefmt="%H:%M:%S",
    )
    generate_all()
