#!/usr/bin/env python3
"""按作物名称生成农场种子模板（seeds + seeds_click 合成模板）。

作物名称/等级来自农场作物经验速查表；sprite_id 对应手机缓存导出的 440xx 图标。
手机缓存尚未下载的 7 种作物会记录在 manifest 的 unavailable 列表中，导出到对应资源后
重新运行并补充 sprite_id 即可。

输出:
  image_templates/farm/seeds/<作物名>.png          96x96 标准化种子图标
  image_templates/farm/seeds_click/<作物名>.png    320x400 合成模板（种子图标 + 中心 + 按钮）
  image_templates/farm/seeds_manifest.json         名称/id/等级/模板映射
"""

from __future__ import annotations

import csv
import json
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_ASSETS = ROOT / "outputs/bailian-heroes-assets-latest"
FARM_DIR = ROOT / "image_templates/farm"
SEEDS_DIR = FARM_DIR / "seeds"
CLICK_DIR = FARM_DIR / "seeds_click"
ORDER_SEEDS_DIR = FARM_DIR / "order" / "seeds"
PLUS_BUTTON = FARM_DIR / "plus_button.png"

SEED_SIZE = 96
CLICK_CANVAS = (320, 400)
CLICK_ICON_SIZE = 163
CLICK_ICON_OFFSET = (4, 0)
CLICK_PLUS_OFFSET = (139, 178)

# 名称, sprite_id, 解锁等级, 类别
CROPS = [
    ("白萝卜", "44013", 1, "普通"),
    ("胡萝卜", "44014", 2, "普通"),
    ("大白菜", "44015", 3, "普通"),
    ("大蒜", "44016", 4, "普通"),
    ("大葱", "44017", 5, "普通"),
    ("小雏菊", "44018", 6, "普通"),
    ("盆栽树", "44001", 8, "普通"),
    ("玉米", "44019", 10, "普通"),
    ("蘑菇", "44020", 12, "普通"),
    ("葡萄", "44021", 14, "普通"),
    ("黄瓜", "44022", 16, "普通"),
    ("蒲公英", "44023", 18, "普通"),
    ("苹果", "44026", 24, "普通"),
    ("橙子", "44027", 28, "普通"),
    ("番茄", "44028", 30, "普通"),
    ("桃子", "44029", 32, "普通"),
    ("郁金香", "44036", 34, "普通"),
    ("香蕉", "44030", 36, "普通"),
    ("豌豆", "44031", 38, "普通"),
    ("满天星", "44035", 46, "普通"),
    ("薰衣草", "44004", 48, "普通"),
    ("宝石花", "44043", 50, "普通"),
    ("牵牛花", "44048", 52, "普通"),
    ("红色秋菊", "44044", 54, "普通"),
    ("辣椒", "44038", 56, "普通"),
    ("西瓜", "44039", 58, "普通"),
    ("草莓", "44040", 60, "普通"),
    ("天香百合", "44041", 62, "普通"),
    ("南瓜", "44042", 64, "普通"),
    ("小麦", "44006", 66, "普通"),
    ("蓝水晶树", "44008", 68, "普通"),
    ("红水晶树", "44009", 71, "普通"),
    ("大嘴花", "44010", 74, "普通"),
    ("黄金树", "44047", 77, "普通"),
    ("史莱姆瓜", "44011", 80, "普通"),
    ("火灵仙莲", "44007", 1, "特殊"),
    ("灵神兰", "44005", 1, "特殊"),
]

# 44001 在多个图集中复用了同一个编号；147889fcd 图集里的 44001 才是盆栽树。
SOURCE_OVERRIDES = {
    "盆栽树": "icons/147889fcd/44001.png",
}

UNAVAILABLE = [
    {"name": "向日葵", "level": 20, "category": "普通", "reason": "手机缓存未导出该作物图标"},
    {"name": "茄子", "level": 22, "category": "普通", "reason": "手机缓存未导出该作物图标"},
    {"name": "发财树", "level": 26, "category": "普通", "reason": "手机缓存未导出该作物图标"},
    {"name": "甘蔗", "level": 40, "category": "普通", "reason": "手机缓存未导出该作物图标"},
    {"name": "红玫瑰", "level": 42, "category": "普通", "reason": "手机缓存未导出该作物图标"},
    {"name": "黄色秋菊", "level": 44, "category": "普通", "reason": "手机缓存未导出该作物图标"},
]


def best_sprite_sources(assets_dir: Path) -> dict[str, dict[str, str]]:
    with (assets_dir / "index.csv").open(encoding="utf-8-sig", newline="") as fh:
        rows = list(csv.DictReader(fh))
    best: dict[str, tuple[int, dict[str, str]]] = {}
    for row in rows:
        sprite_id = row.get("sprite_id", "")
        area = int(row["width"]) * int(row["height"])
        if sprite_id not in best or area > best[sprite_id][0]:
            best[sprite_id] = (area, row)
    return {sprite_id: info for sprite_id, (_area, info) in best.items()}


def make_click_template(seed_image: Image.Image, plus_image: Image.Image) -> Image.Image:
    canvas = Image.new("RGBA", CLICK_CANVAS, (0, 0, 0, 0))
    icon = seed_image.resize((CLICK_ICON_SIZE, CLICK_ICON_SIZE), Image.Resampling.LANCZOS)
    canvas.alpha_composite(icon, CLICK_ICON_OFFSET)
    canvas.alpha_composite(plus_image, CLICK_PLUS_OFFSET)
    return canvas


def make_order_seed_template(seed_image: Image.Image) -> Image.Image:
    """Mask the bottom part covered by the quantity badge in the order dialog."""
    rgba = np.array(seed_image.convert("RGBA"), dtype=np.uint8)
    alpha = rgba[..., 3]
    ys, xs = np.where(alpha > 16)
    if ys.size:
        top, bottom = int(ys.min()), int(ys.max()) + 1
        cut = top + int(round((bottom - top) * 0.68))
        rgba[cut:, :, 3] = 0
    return Image.fromarray(rgba)


def build(assets_dir: Path = DEFAULT_ASSETS) -> dict:
    sources = best_sprite_sources(assets_dir)
    plus_image = Image.open(PLUS_BUTTON).convert("RGBA")
    if plus_image.size != (43, 43):
        raise RuntimeError(f"plus_button.png 尺寸异常: {plus_image.size}")

    SEEDS_DIR.mkdir(parents=True, exist_ok=True)
    CLICK_DIR.mkdir(parents=True, exist_ok=True)
    ORDER_SEEDS_DIR.mkdir(parents=True, exist_ok=True)
    for folder in (SEEDS_DIR, CLICK_DIR, ORDER_SEEDS_DIR):
        for old in folder.glob("*.png"):
            old.unlink()

    records = []
    missing = []
    for order, (name, sprite_id, level, category) in enumerate(CROPS):
        override = SOURCE_OVERRIDES.get(name)
        if override and (assets_dir / override).is_file():
            source = {"png_path": override}
        else:
            source = sources.get(sprite_id)
        if not source:
            missing.append(
                {"name": name, "sprite_id": sprite_id, "level": level, "category": category, "reason": "导出资源中找不到 sprite_id"}
            )
            continue
        with Image.open(assets_dir / source["png_path"]) as raw:
            seed_image = raw.convert("RGBA").resize((SEED_SIZE, SEED_SIZE), Image.Resampling.LANCZOS)
        seed_path = SEEDS_DIR / f"{name}.png"
        click_path = CLICK_DIR / f"{name}.png"
        order_seed_path = ORDER_SEEDS_DIR / f"{name}.png"
        seed_image.save(seed_path, optimize=True)
        make_click_template(seed_image, plus_image).save(click_path, optimize=True)
        make_order_seed_template(seed_image).save(order_seed_path, optimize=True)
        records.append(
            {
                "name": name,
                "sprite_id": sprite_id,
                "level": level,
                "category": category,
                "source": source["png_path"],
                "template": f"seeds/{name}.png",
                "click_template": f"seeds_click/{name}.png",
                "order_template": f"order/seeds/{name}.png",
                "order": order,
            }
        )

    records.sort(key=lambda item: (item["category"] != "普通", item["level"], item["order"]))
    manifest = {
        "assets_dir": str(assets_dir),
        "seed_size": SEED_SIZE,
        "click_canvas": list(CLICK_CANVAS),
        "click_icon_size": CLICK_ICON_SIZE,
        "click_icon_offset": list(CLICK_ICON_OFFSET),
        "click_plus_offset": list(CLICK_PLUS_OFFSET),
        "crops": records,
        "unavailable": UNAVAILABLE + missing,
    }
    (FARM_DIR / "seeds_manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return manifest


def main() -> int:
    manifest = build()
    print(f"generated {len(manifest['crops'])} crop seed templates; unavailable {len(manifest['unavailable'])}")
    for item in manifest["crops"]:
        print(f"  {item['name']:<6} {item['sprite_id']}  Lv{item['level']} {item['category']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
