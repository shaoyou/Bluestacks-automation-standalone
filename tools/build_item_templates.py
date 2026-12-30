#!/usr/bin/env python3
"""Build a normalized item-icon template library from an extracted asset pack.

Reads `<assets>/index.csv` + icon PNGs (bailian-heroes-assets format) and writes:
  <out>/<template_id>.png         96x96 RGBA canonical templates
  <out>/masked/<template_id>.png  core-masked variants (ignores outer ring + bottom strip)
  <out>/index.csv                 sprite_id -> template mapping
  <out>/manifest.json             build stats and parameters
  <out>/preview-###.png           contact sheets for visual review

Monochrome sprites (white silhouettes / line glyphs) are filtered out; duplicate
artwork across sprite IDs shares one template file and is recorded as aliases.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
from collections import defaultdict
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

DEFAULT_SIZE = 96
COLOR_MEAN_SAT_MIN = 10.0
COLOR_FRAC_MIN = 0.08
MASK_BORDER_RATIO = 0.08
MASK_BOTTOM_RATIO = 0.24


def read_index(assets_dir: Path) -> list[dict[str, str]]:
    with (assets_dir / "index.csv").open(encoding="utf-8-sig", newline="") as fh:
        return list(csv.DictReader(fh))


def color_stats(rgba: np.ndarray) -> tuple[float, float]:
    rgb = rgba[..., :3].astype(np.float32)
    alpha = rgba[..., 3].astype(np.float32) / 255.0
    mask = alpha > 0.1
    if int(mask.sum()) < 10:
        return 0.0, 0.0
    sat = rgb.max(axis=2) - rgb.min(axis=2)
    mean_sat = float(sat[mask].mean())
    colored_frac = float(((sat > 25) & mask).sum() / mask.sum())
    return mean_sat, colored_frac


def load_rgba(path: Path) -> Image.Image:
    with Image.open(path) as image:
        return image.convert("RGBA")


def fit_square(image: Image.Image, size: int) -> Image.Image:
    if image.size == (size, size):
        return image.copy()
    if image.width == image.height:
        return image.resize((size, size), Image.Resampling.LANCZOS)
    # Non-square source: fit longest side into size and center on transparent canvas.
    scale = size / float(max(image.width, image.height))
    resized = image.resize(
        (max(1, round(image.width * scale)), max(1, round(image.height * scale))),
        Image.Resampling.LANCZOS,
    )
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.alpha_composite(resized, ((size - resized.width) // 2, (size - resized.height) // 2))
    return canvas


def build_core_mask(image: Image.Image) -> Image.Image:
    """Keep the central part of the visible artwork, drop outer ring and bottom strip.

    Bottom-right/bottom-center overlays (quantity, level, stars) are common in UI;
    masking the bottom strip gives a second template that tolerates them.
    """
    rgba = np.array(image, dtype=np.uint8)
    alpha = rgba[..., 3]
    ys, xs = np.where(alpha > 16)
    if ys.size == 0:
        return image.copy()
    left, right = int(xs.min()), int(xs.max()) + 1
    top, bottom = int(ys.min()), int(ys.max()) + 1
    w = right - left
    h = bottom - top
    border_x = int(round(w * MASK_BORDER_RATIO))
    border_y = int(round(h * MASK_BORDER_RATIO))
    bottom_h = int(round(h * MASK_BOTTOM_RATIO))
    mask = np.zeros_like(alpha, dtype=bool)
    mask[
        top + border_y : max(top + border_y, bottom - bottom_h),
        left + border_x : max(left + border_x, right - border_x),
    ] = True
    rgba[~mask, 3] = 0
    return Image.fromarray(rgba)


def content_hash(image: Image.Image) -> str:
    return hashlib.sha1(image.tobytes()).hexdigest()


def make_preview(
    entries: list[dict], out_path: Path, *, cols: int = 10, cell: int = 112, label_h: int = 18
) -> None:
    rows = max(1, (len(entries) + cols - 1) // cols)
    sheet = Image.new("RGB", (cols * cell, rows * (cell + label_h)), (32, 32, 44))
    draw = ImageDraw.Draw(sheet)
    for idx, entry in enumerate(entries):
        image = Image.open(entry["template_path"]).convert("RGBA")
        image.thumbnail((cell - 12, cell - 12), Image.Resampling.LANCZOS)
        x = (idx % cols) * cell + (cell - image.width) // 2
        y = (idx // cols) * (cell + label_h) + (cell - image.height) // 2
        sheet.paste(image, (x, y), image)
        label = entry["label"]
        draw.text(((idx % cols) * cell + 3, (idx // cols) * (cell + label_h) + cell + 2), label, fill=(215, 215, 225))
    sheet.save(out_path, optimize=True)


def build(
    assets_dir: Path,
    out_dir: Path,
    size: int,
    preview_per_sheet: int,
    allowed_atlas_ids: set[str] | None = None,
) -> dict:
    source_rows = read_index(assets_dir)
    if allowed_atlas_ids is not None:
        rows = [row for row in source_rows if row.get("atlas_id") in allowed_atlas_ids]
    else:
        rows = source_rows
    out_dir.mkdir(parents=True, exist_ok=True)
    masked_dir = out_dir / "masked"
    masked_dir.mkdir(exist_ok=True)
    previews_dir = out_dir / "previews"
    previews_dir.mkdir(exist_ok=True)

    # Group raw entries by sprite_id, retaining only colored (non-monochrome) candidates.
    by_id: dict[str, list[dict]] = defaultdict(list)
    skipped_mono = 0
    for row in rows:
        src = assets_dir / row["png_path"]
        image = load_rgba(src)
        rgba = np.array(image, dtype=np.uint8)
        mean_sat, colored_frac = color_stats(rgba)
        if mean_sat < COLOR_MEAN_SAT_MIN or colored_frac < COLOR_FRAC_MIN:
            continue
        w, h = image.size
        by_id[row["sprite_id"]].append(
            {
                "sprite_id": row["sprite_id"],
                "source_path": row["png_path"],
                "source_width": w,
                "source_height": h,
                "atlas_id": row["atlas_id"],
                "area": w * h,
                "mean_sat": mean_sat,
                "colored_frac": colored_frac,
            }
        )
    mono_ids = {r["sprite_id"] for r in rows} - set(by_id)
    skipped_mono = len(mono_ids)

    # Select best (largest) source per sprite_id and normalize to a square canvas.
    chosen: dict[str, dict] = {}
    for sprite_id, candidates in by_id.items():
        candidates.sort(key=lambda c: (-c["area"], -c["mean_sat"], c["source_path"]))
        best = dict(candidates[0])
        image = fit_square(load_rgba(assets_dir / best["source_path"]), size)
        best["image"] = image
        best["digest"] = content_hash(image)
        best["candidate_sources"] = len(candidates)
        chosen[sprite_id] = best

    # Deduplicate identical normalized artwork across different sprite IDs.
    groups: dict[str, list[str]] = defaultdict(list)
    for sprite_id, info in chosen.items():
        groups[info["digest"]].append(sprite_id)

    templates: list[dict] = []
    alias_map: dict[str, str] = {}
    for digest, ids in groups.items():
        ids_sorted = sorted(ids, key=lambda s: (len(s), s))
        # Prefer the member whose chosen source has the largest native resolution.
        primary = sorted(ids_sorted, key=lambda s: (-chosen[s]["area"], s))[0]
        info = chosen[primary]
        template_id = primary
        template_path = out_dir / f"{template_id}.png"
        core_path = masked_dir / f"{template_id}.png"
        # Rebuild from the primary source to guarantee deterministic output.
        image = fit_square(load_rgba(assets_dir / info["source_path"]), size)
        image.save(template_path, optimize=True)
        build_core_mask(image).save(core_path, optimize=True)
        for sid in ids_sorted:
            alias_map[sid] = template_id
        templates.append(
            {
                "template_id": template_id,
                "template_path": str(template_path),
                "core_path": str(core_path),
                "digest": digest,
                "aliases": ids_sorted,
                "source_path": info["source_path"],
                "source_width": info["source_width"],
                "source_height": info["source_height"],
                "source_atlas_id": info["atlas_id"],
                "candidate_sources": info["candidate_sources"],
                "mean_sat": round(info["mean_sat"], 2),
                "colored_frac": round(info["colored_frac"], 3),
            }
        )
    templates.sort(key=lambda t: (len(t["template_id"]), t["template_id"]))

    # Write per-sprite index.
    index_path = out_dir / "index.csv"
    with index_path.open("w", encoding="utf-8-sig", newline="") as fh:
        fieldnames = [
            "sprite_id",
            "template_id",
            "template_path",
            "core_path",
            "source_path",
            "source_width",
            "source_height",
            "source_atlas_id",
            "alias_count",
            "aliases",
            "candidate_sources",
            "mean_sat",
            "colored_frac",
        ]
        writer = csv.DictWriter(fh, fieldnames=fieldnames)
        writer.writeheader()
        for template in templates:
            for sid in template["aliases"]:
                info = chosen[sid]
                writer.writerow(
                    {
                        "sprite_id": sid,
                        "template_id": template["template_id"],
                        "template_path": f"{template['template_id']}.png",
                        "core_path": f"masked/{template['template_id']}.png",
                        "source_path": info["source_path"],
                        "source_width": info["source_width"],
                        "source_height": info["source_height"],
                        "source_atlas_id": info["atlas_id"],
                        "alias_count": len(template["aliases"]),
                        "aliases": "|".join(template["aliases"]),
                        "candidate_sources": info["candidate_sources"],
                        "mean_sat": round(info["mean_sat"], 2),
                        "colored_frac": round(info["colored_frac"], 3),
                    }
                )

    # Previews live in a subdirectory so they are never mistaken for templates.
    for old in out_dir.glob("preview-*.png"):
        old.unlink()
    for old in previews_dir.glob("preview-*.png"):
        old.unlink()
    preview_count = 0
    for start in range(0, len(templates), preview_per_sheet):
        chunk = templates[start : start + preview_per_sheet]
        entries = [
            {
                "template_path": Path(t["template_path"]),
                "label": t["template_id"] + (f"+{len(t['aliases']) - 1}" if len(t["aliases"]) > 1 else ""),
            }
            for t in chunk
        ]
        make_preview(entries, previews_dir / f"preview-{preview_count + 1:03d}.png")
        preview_count += 1

    stats = {
        "assets_dir": str(assets_dir),
        "out_dir": str(out_dir),
        "template_size": size,
        "mask_border_ratio": MASK_BORDER_RATIO,
        "mask_bottom_ratio": MASK_BOTTOM_RATIO,
        "source_index_rows": len(source_rows),
        "index_rows": len(rows),
        "unique_sprite_ids": len({r["sprite_id"] for r in rows}),
        "skipped_monochrome_sprite_ids": skipped_mono,
        "colored_sprite_ids": sum(len(v) for v in by_id.values()),
        "unique_colored_sprite_ids": len(by_id),
        "unique_templates": len(templates),
        "duplicate_alias_ids": sum(len(t["aliases"]) - 1 for t in templates),
        "preview_dir": str(previews_dir),
        "preview_sheets": preview_count,
    }
    (out_dir / "manifest.json").write_text(json.dumps(stats, ensure_ascii=False, indent=2), encoding="utf-8")
    return stats


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--assets-dir",
        default="outputs/bailian-heroes-assets",
        help="Extracted bailian-heroes-assets directory containing index.csv and icons/",
    )
    parser.add_argument("--out-dir", default="image_templates/items", help="Output template directory")
    parser.add_argument("--size", type=int, default=DEFAULT_SIZE, help="Canonical square template size")
    parser.add_argument("--preview-per-sheet", type=int, default=80)
    args = parser.parse_args()

    stats = build(Path(args.assets_dir), Path(args.out_dir), args.size, args.preview_per_sheet)
    print(json.dumps(stats, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
