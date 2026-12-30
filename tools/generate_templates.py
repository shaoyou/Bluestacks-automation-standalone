#!/usr/bin/env python3
"""把导出的原始精灵资源生成用于图像匹配的标准化模板库。

读取 <assets-dir>/index.csv 与 PNG（由 export_resources_from_phone.py 生成），输出：
  <out-dir>/<template_id>.png            96x96 RGBA 标准模板
  <out-dir>/masked/<template_id>.png     核心遮罩版（忽略外圈和底部叠加区）
  <out-dir>/index.csv                    sprite_id -> 模板路径映射
  <out-dir>/manifest.json                构建统计
  <out-dir>/previews/preview-###.png     预览拼图

默认会读取 <assets-dir>/manifest.json，过滤掉配对置信度低且布局评分很差的图集，
避免错误图集生成污染模板库；可用 --allow-all-atlases 关闭过滤。

示例:
  python3 tools/generate_templates.py
  python3 tools/generate_templates.py --assets-dir outputs/bailian-heroes-assets-latest --out-dir image_templates/items
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_item_templates  # noqa: E402


def choose_default_assets_dir() -> str:
    for candidate in [
        "outputs/bailian-heroes-assets-latest",
        "outputs/bailian-heroes-assets-v2",
        "outputs/bailian-heroes-assets",
    ]:
        if (Path(candidate) / "index.csv").exists():
            return candidate
    return "outputs/bailian-heroes-assets-latest"


def allowed_atlases_from_manifest(assets_dir: Path) -> tuple[set[str] | None, dict]:
    manifest_path = assets_dir / "manifest.json"
    if not manifest_path.exists():
        return None, {"filtered": False, "reason": "no manifest.json"}
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception as exc:
        return None, {"filtered": False, "reason": f"manifest parse error: {exc}"}
    atlases = manifest.get("atlases") or {}
    if not atlases:
        return None, {"filtered": False, "reason": "manifest has no atlas entries"}
    allowed = set()
    rejected = []
    for uuid, info in atlases.items():
        confidence = info.get("confidence")
        score = info.get("score")
        if confidence in {"unique_dims", "layout_scored"}:
            allowed.add(uuid)
        elif score is not None and isinstance(score, (int, float)) and score > -1.5:
            # Layout fit is good even if a same-dimension duplicate made the gap small.
            allowed.add(uuid)
        else:
            rejected.append((uuid, confidence, score))
    return allowed, {"filtered": True, "allowed_atlases": len(allowed), "rejected_atlases": len(rejected)}


def clean_generated_templates(out_dir: Path) -> None:
    if not out_dir.exists():
        return
    for pattern in ("*.png", "masked/*.png", "previews/*.png"):
        for path in out_dir.glob(pattern):
            if path.is_file():
                path.unlink()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--assets-dir", default=None, help="导出的原始资源目录（含 index.csv 和 icons/）")
    parser.add_argument("--out-dir", default="image_templates/items", help="模板库输出目录")
    parser.add_argument("--size", type=int, default=96, help="模板统一边长")
    parser.add_argument("--preview-per-sheet", type=int, default=80)
    parser.add_argument("--allow-all-atlases", action="store_true", help="不过滤低置信度图集")
    args = parser.parse_args()

    assets_dir = Path(args.assets_dir or choose_default_assets_dir())
    if not (assets_dir / "index.csv").exists():
        raise SystemExit(f"找不到 {assets_dir / 'index.csv'}，请先运行 export_resources_from_phone.py")

    allowed_atlas_ids = None
    filter_info: dict = {"filtered": False}
    if not args.allow_all_atlases:
        allowed_atlas_ids, filter_info = allowed_atlases_from_manifest(assets_dir)

    out_dir = Path(args.out_dir)
    clean_generated_templates(out_dir)

    stats = build_item_templates.build(
        assets_dir,
        out_dir,
        args.size,
        args.preview_per_sheet,
        allowed_atlas_ids=allowed_atlas_ids,
    )
    result = {"assets_dir": str(assets_dir), "out_dir": str(out_dir), "atlas_filter": filter_info, "stats": stats}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
