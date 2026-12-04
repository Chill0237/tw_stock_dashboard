# -*- coding: utf-8 -*-
"""
狀態追蹤模組 — status.json 讀寫

職責範圍：
  1. load_status()    — 讀取指定日期的資料完整度（無紀錄時回傳全 false）
  2. save_status()    — 部分更新指定日期的狀態欄位
  3. get_all_status() — 回傳完整 status.json（供前端使用）

目錄位置：docs/api/status.json（與 latest.json 並列，供前端 fetch）
"""

import json
import logging
import os
from datetime import datetime
from typing import Optional

logger = logging.getLogger(__name__)

STATUS_RETENTION_DAYS = 60

# ──────────────────────────────────────────
# 路徑解析
# ──────────────────────────────────────────

_STATUS_FILE = "status.json"

# 預設完整度結構（六個子源 + dashboard）
DEFAULT_COMPLETENESS = {
    "price_twse": False,
    "price_tpex": False,
    "chip_twse": False,
    "chip_tpex": False,
    "margin_twse": False,
    "margin_tpex": False,
    "tdcc_date": "",
    "dashboard": False,
}


def _resolve_project_root() -> str:
    """以 status_tracker.py 所在位置往上兩層（utils/ → quant_system_v2/）為基準"""
    return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _get_status_path() -> str:
    """回傳 status.json 的絕對路徑（位在 docs/api/ 下）"""
    project_root = _resolve_project_root()
    return os.path.join(project_root, "docs", "api", _STATUS_FILE)


# ──────────────────────────────────────────
# 狀態讀寫
# ──────────────────────────────────────────


def _read_status_file(path: Optional[str] = None) -> dict:
    """讀取完整的 status.json，若檔案不存在回傳空 dict"""
    target_path = path if path is not None else _get_status_path()
    if not os.path.exists(target_path):
        return {}
    try:
        with open(target_path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (json.JSONDecodeError, OSError) as e:
        logger.warning(f"[status] 讀取失敗 ({e})，初始化空結構")
        return {}


def _write_status_file(data: dict, path: Optional[str] = None) -> None:
    """將完整 status dict 原子寫回檔案"""
    target_path = path if path is not None else _get_status_path()
    parent_dir = os.path.dirname(target_path)
    os.makedirs(parent_dir, exist_ok=True)
    tmp_path = os.path.join(parent_dir, f".{os.path.basename(target_path)}.{os.getpid()}.tmp")
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, target_path)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise


def load_status(date_str: str) -> dict:
    """
    讀取指定日期的資料完整度。

    若該日期尚無紀錄，回傳全 false 的預設結構。
    若 status.json 完全不存在，也回傳全 false（首次執行自動初始化）。

    Args:
        date_str: YYYYMMDD 格式日期

    Returns:
        dict: 該日期的完整度 dict（含六個子源、tdcc_date、dashboard）
    """
    d = date_str.replace("-", "")
    data = _read_status_file()
    dates = data.get("dates", {})
    record = dates.get(d, None)

    if record is None:
        # 回傳預設全 false
        return dict(DEFAULT_COMPLETENESS)

    # 確保所有欄位都存在（向後相容：若舊紀錄缺少某欄位，補 false）
    result = dict(DEFAULT_COMPLETENESS)
    result.update(record)
    return result


def save_status(date_str: str, updates: dict) -> None:
    """
    對指定日期做部分欄位更新，不影響其他日期。

    只有在任何欄位的值真正改變時才會寫入檔案並更新 updated_at；
    若更新值與既有紀錄完全相同，則跳過寫入，避免無意義的 git diff。

    範例：
     若更新值與既有紀錄完全相同，則跳過寫入，避免無意義的 git diff。

    Args:
        date_str: YYYYMMDD 格式日期
        updates: 要更新的欄位 dict（例如 {"price_twse": True}）
    """
    d = date_str.replace("-", "")
    data = _read_status_file()

    # 確保 dates 存在
    if "dates" not in data:
        data["dates"] = {}

    # 確保該日期紀錄存在（若無則初始化全 false）
    if d not in data["dates"]:
        data["dates"][d] = dict(DEFAULT_COMPLETENESS)

    # 檢查是否有任何欄位真正改變
    existing = data["dates"][d]
    has_changes = False
    for key, value in updates.items():
        if existing.get(key) != value:
            has_changes = True
            break

    if not has_changes:
        return

    # 部分更新
    data["dates"][d].update(updates)

    # 更新頂層時間戳
    data["updated_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    _write_status_file(data)
    logger.debug(f"[status] {d} 已更新: {updates}")


def get_all_status() -> dict:
    """
    回傳完整 status.json 內容（供前端 / 外部取用）。

    Returns:
        dict: 完整 status 結構，至少包含 {"updated_at": "", "dates": {}}
    """
    data = _read_status_file()
    if not data:
        return {"updated_at": "", "dates": {}}
    return data


def cleanup_old_status(
    keep_days: int = STATUS_RETENTION_DAYS,
    dry_run: bool = False,
    status_path: Optional[str] = None,
) -> list[str]:
    """
    清理 status.json 中過舊的日期紀錄，保留最新 keep_days 個交易日（保守實作）。

    僅處理嚴格 8 碼 YYYYMMDD 格式的 key，不觸及其他欄位。
    """
    if keep_days <= 0:
        raise ValueError(f"keep_days 必須大於 0，收到 {keep_days}")

    target_path = status_path if status_path is not None else _get_status_path()
    if not os.path.exists(target_path):
        return []

    data = _read_status_file(target_path)
    dates = data.get("dates")
    if not isinstance(dates, dict):
        return []

    date_keys = sorted(
        k for k in dates.keys()
        if isinstance(k, str) and len(k) == 8 and k.isdigit()
    )
    if len(date_keys) <= keep_days:
        return []

    to_remove = date_keys[:-keep_days]
    if dry_run:
        logger.info(
            f"[status][dry-run] 將清理 {len(to_remove)} 筆舊紀錄，保留最新 {keep_days} 筆"
        )
        return to_remove

    for k in to_remove:
        dates.pop(k, None)

    data["updated_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    _write_status_file(data, target_path)
    logger.info(f"[status] 🗑️  已清理 {len(to_remove)} 筆過期狀態紀錄（保留 {keep_days} 筆）")
    return to_remove