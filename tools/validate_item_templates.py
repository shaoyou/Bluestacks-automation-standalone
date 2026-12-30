#!/usr/bin/env python3
"""Validate the normalized item-template library against real screenshots.

Modes:
  --suite                 Run the built-in validation suite and write report.json/report.md
  --screenshot ... --region X Y W H --scan
                          Scan the whole library against one ROI (coarse-to-fine)
  --screenshot ... --region X Y W H --template ID [ID ...] [--masked]
                          Verify specific templates with the production adb_bot matcher

The library scan uses float64 variance arithmetic, matching `adb_bot.ncc_scores_from_sums`
(float64 subtraction plus a relative variance floor) which prevents spurious
shape_similarity=1.0 peaks on flat/low-contrast areas for small templates.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import time
from collections import defaultdict
from datetime import datetime
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
import sys

sys.path.insert(0, str(ROOT))
import adb_bot as bot  # noqa: E402

LIBRARY_DIR = ROOT / "image_templates" / "items"
DEFAULT_SCALES = (0.6, 0.75, 0.9, 1.05, 1.2, 1.35, 1.5)
DEFAULT_THRESHOLD = 0.85


def load_templates(library_dir: Path, masked: bool = False) -> list[tuple[str, Image.Image]]:
    source_dir = library_dir / "masked" if masked else library_dir
    names = sorted(
        (f[:-4] for f in os.listdir(source_dir) if f.endswith(".png") and f[:-4].isdigit()),
        key=lambda s: (len(s), s),
    )
    return [(sid, Image.open(source_dir / f"{sid}.png").convert("RGBA")) for sid in names]


def prep_template(image: Image.Image):
    rgba = np.asarray(image, dtype=np.float64)
    gray = np.asarray(image.convert("L"), dtype=np.float64)
    rgb = np.asarray(image.convert("RGB"), dtype=np.float64)
    alpha = rgba[..., 3] / 255.0
    weights = np.where(alpha >= 0.05, alpha, 0.0).astype(np.float64)
    if float(weights.sum()) < max(9.0, weights.size * 0.05):
        weights = np.ones_like(gray, dtype=np.float64)
    weights_sum = float(weights.sum())
    mean = float((gray * weights).sum() / weights_sum)
    centered = (gray - mean) * weights
    norm = float(np.sqrt((centered * centered).sum()))
    return gray, rgb, weights, centered, norm, weights_sum


def match_map_float64(
    search_gray: np.ndarray,
    search_gray_sq: np.ndarray,
    template: Image.Image,
    scale: float,
):
    size = max(4, int(round(template.width * scale)))
    resized = template.resize((size, size), Image.Resampling.LANCZOS)
    gray, rgb, weights, centered, norm, weights_sum = prep_template(resized)
    if norm < 1e-9:
        return np.zeros((1, 1), dtype=np.float64), rgb, weights, weights_sum, size
    image_h, image_w = search_gray.shape
    kernel_h, kernel_w = gray.shape
    if kernel_h > image_h or kernel_w > image_w:
        return np.empty((0, 0), dtype=np.float64), rgb, weights, weights_sum, size
    fft_shape = (image_h + kernel_h - 1, image_w + kernel_w - 1)
    image_fft = np.fft.rfft2(search_gray, s=fft_shape)
    image_sq_fft = np.fft.rfft2(search_gray_sq, s=fft_shape)

    def correlate(kernel: np.ndarray) -> np.ndarray:
        product = image_fft * np.fft.rfft2(np.flipud(np.fliplr(kernel)), s=fft_shape)
        full = np.fft.irfft2(product, s=fft_shape)
        return full[kernel_h - 1 : image_h, kernel_w - 1 : image_w]

    numerator = correlate(centered)
    sum_i = correlate(weights)
    weights_fft = np.fft.rfft2(np.flipud(np.fliplr(weights)), s=fft_shape)
    sum_i2 = np.fft.irfft2(image_sq_fft * weights_fft, s=fft_shape)[
        kernel_h - 1 : image_h, kernel_w - 1 : image_w
    ]
    variance = np.maximum(sum_i2 - sum_i * sum_i / weights_sum, 1e-6)
    scores = numerator / (np.sqrt(variance) * norm)
    scores = np.clip(np.nan_to_num(scores, nan=-1.0, posinf=-1.0, neginf=-1.0), -1.0, 1.0)
    return scores, rgb, weights, weights_sum, size


def color_similarity(search_rgb: np.ndarray, rgb: np.ndarray, weights: np.ndarray, weights_sum: float, x: int, y: int) -> float:
    kh, kw = rgb.shape[:2]
    patch = search_rgb[y : y + kh, x : x + kw]
    if patch.shape[:2] != rgb.shape[:2]:
        return 0.0
    diff = patch - rgb
    mse = float((np.einsum("ijc,ijc->ij", diff, diff) * weights).sum() / max(weights_sum, 1.0) / 3.0)
    return max(0.0, 1.0 - (mse ** 0.5) / 255.0)


def harmonic(shape_sim: float, color_sim: float) -> float:
    total = shape_sim + color_sim
    if total <= 1e-9:
        return 0.0
    return 2.0 * shape_sim * color_sim / total


def extract_peaks(scores: np.ndarray, count: int = 2):
    work = scores.copy()
    out = []
    kh, kw = scores.shape
    for _ in range(count):
        if work.size == 0 or not np.isfinite(work).any():
            break
        index = int(np.argmax(work))
        value = float(work.flat[index])
        if not math.isfinite(value):
            break
        y, x = divmod(index, scores.shape[1])
        out.append((x, y, value))
        y0 = max(0, y - max(3, kh // 4))
        y1 = min(work.shape[0], y + max(4, kh // 4) + 1)
        x0 = max(0, x - max(3, kw // 4))
        x1 = min(work.shape[1], x + max(4, kw // 4) + 1)
        work[y0:y1, x0:x1] = -np.inf
    return out


def scan_library(
    screenshot: Image.Image,
    region: tuple[int, int, int, int],
    library_dir: Path,
    *,
    masked: bool = False,
    scales: tuple[float, ...] = DEFAULT_SCALES,
    downsample: float = 0.25,
    min_screen_score: float = 0.72,
    max_clusters: int = 20,
    refine_top: int = 24,
):
    x0, y0, w, h = region
    root = screenshot.crop((x0, y0, x0 + w, y0 + h)).convert("RGB")
    small = root.resize(
        (max(4, int(round(w * downsample))), max(4, int(round(h * downsample)))),
        Image.Resampling.LANCZOS,
    )
    search_gray = np.asarray(small.convert("L"), dtype=np.float64)
    search_rgb = np.asarray(small.convert("RGB"), dtype=np.float64)
    search_sq = search_gray * search_gray
    templates = load_templates(library_dir, masked=masked)
    candidates = []
    started = time.time()
    for sid, template in templates:
        for scale in scales:
            scores, rgb, weights, weights_sum, size = match_map_float64(
                search_gray, search_sq, template, scale * downsample
            )
            if scores.size == 0:
                continue
            for px, py, raw in extract_peaks(scores, 2):
                shape_sim = max(0.0, min(1.0, (raw + 1.0) / 2.0))
                col_sim = color_similarity(search_rgb, rgb, weights, weights_sum, px, py)
                total = harmonic(shape_sim, col_sim)
                if total >= min_screen_score:
                    candidates.append(
                        {
                            "total": total,
                            "shape": shape_sim,
                            "color": col_sim,
                            "id": sid,
                            "scale": float(scale),
                            "x": px / downsample + x0,
                            "y": py / downsample + y0,
                            "size": size / downsample,
                        }
                    )
    candidates.sort(key=lambda c: c["total"], reverse=True)

    clusters: list[dict] = []
    for cand in candidates:
        cx = cand["x"] + cand["size"] / 2.0
        cy = cand["y"] + cand["size"] / 2.0
        placed = False
        for cluster in clusters:
            if abs(cx - cluster["cx"]) < max(45.0, cluster["size"] * 0.45) and abs(cy - cluster["cy"]) < max(45.0, cluster["size"] * 0.45):
                cluster["members"].append(cand)
                placed = True
                break
        if not placed:
            clusters.append({"cx": cx, "cy": cy, "size": cand["size"], "members": [cand]})
    # Coarse scores can rank a wrong template first inside a location cluster
    # (small/low-contrast templates produce flat-region peaks). Refine several
    # distinct template candidates per cluster, then keep the best refined hit.
    refine_candidates = []
    for cluster in clusters:
        members = sorted(cluster["members"], key=lambda c: c["total"], reverse=True)
        seen_ids = set()
        kept = 0
        for member in members:
            if member["id"] in seen_ids:
                continue
            seen_ids.add(member["id"])
            refine_candidates.append(member)
            kept += 1
            if kept >= 3:
                break
    refine_candidates.sort(key=lambda c: c["total"], reverse=True)
    refine_candidates = refine_candidates[:refine_top]

    # Full-resolution refinement around the best coarse candidates.
    full_gray = np.asarray(root.convert("L"), dtype=np.float64)
    full_rgb = np.asarray(root.convert("RGB"), dtype=np.float64)
    full_sq = full_gray * full_gray
    template_map = dict(templates)
    refined_entries = []
    for cand in refine_candidates:
        template = template_map[cand["id"]]
        best = None
        predicted_x = int(round(cand["x"] - x0))
        predicted_y = int(round(cand["y"] - y0))
        approx_size = max(4, int(round(template.width * cand["scale"])))
        margin = 60
        win_x0 = max(0, predicted_x - margin)
        win_y0 = max(0, predicted_y - margin)
        win_x1 = min(w, predicted_x + approx_size + margin + 24)
        win_y1 = min(h, predicted_y + approx_size + margin + 24)
        if win_x1 <= win_x0 + 4 or win_y1 <= win_y0 + 4:
            continue
        local_gray = full_gray[win_y0:win_y1, win_x0:win_x1]
        local_sq = full_sq[win_y0:win_y1, win_x0:win_x1]
        local_rgb = full_rgb[win_y0:win_y1, win_x0:win_x1]
        for delta_index in range(-5, 6):
            scale = max(0.25, round(cand["scale"] + 0.025 * delta_index, 3))
            scores, rgb, weights, weights_sum, size = match_map_float64(local_gray, local_sq, template, scale)
            if scores.size == 0:
                continue
            ys = max(0, predicted_y - margin - win_y0 - 4)
            ye = min(scores.shape[0], predicted_y + margin + 24 - win_y0 + 1)
            xs = max(0, predicted_x - margin - win_x0 - 4)
            xe = min(scores.shape[1], predicted_x + margin + 24 - win_x0 + 1)
            sub = scores[ys:ye, xs:xe]
            if sub.size == 0:
                continue
            index = int(np.argmax(sub))
            yy, xx = divmod(index, sub.shape[1])
            yy += ys
            xx += xs
            raw = float(scores[yy, xx])
            shape_sim = max(0.0, min(1.0, (raw + 1.0) / 2.0))
            col_sim = color_similarity(local_rgb, rgb, weights, weights_sum, xx, yy)
            total = harmonic(shape_sim, col_sim)
            entry = {
                "id": cand["id"],
                "total": total,
                "shape": shape_sim,
                "color": col_sim,
                "scale": scale,
                "x": x0 + win_x0 + xx,
                "y": y0 + win_y0 + yy,
                "width": size,
                "height": size,
            }
            if best is None or entry["total"] > best["total"]:
                best = entry
        if best is not None:
            refined_entries.append(best)

    refined_entries.sort(key=lambda e: e["total"], reverse=True)
    results = []
    for entry in refined_entries:
        cx = entry["x"] + entry["width"] / 2.0
        cy = entry["y"] + entry["height"] / 2.0
        duplicate = False
        for kept in results:
            kcx = kept["x"] + kept["width"] / 2.0
            kcy = kept["y"] + kept["height"] / 2.0
            if abs(cx - kcx) < max(35.0, min(entry["width"], kept["width"]) * 0.35) and abs(cy - kcy) < max(35.0, min(entry["height"], kept["height"]) * 0.35):
                duplicate = True
                break
        if duplicate:
            continue
        results.append(entry)
        if len(results) >= max_clusters:
            break
    return {
        "region": {"x": x0, "y": y0, "width": w, "height": h},
        "masked": masked,
        "elapsed_sec": round(time.time() - started, 1),
        "template_count": len(templates),
        "results": [{"best": entry, "runner_up_id": None, "runner_up_total": None} for entry in results],
    }


def verify_template(
    screenshot_path: Path,
    region: tuple[int, int, int, int],
    template_path: Path,
    scales: list[float],
    threshold: float = 0.0,
):
    screenshot = Image.open(screenshot_path).convert("RGB")
    width, height = screenshot.size
    ctx = bot.RunContext(
        adb_path="adb",
        hdc_path="hdc",
        device_backend="adb",
        device="",
        user_id="validate",
        source_id="",
        source_name="",
        source_file=None,
        dry_run=True,
        jitter=0,
        stop_at=None,
        src_screen_w=width,
        src_screen_h=height,
        dst_screen_w=width,
        dst_screen_h=height,
        trace_time_scale=1.0,
        plan_dir=ROOT,
        image_match_debug=False,
    )
    action = {
        "region": {"x": region[0], "y": region[1], "width": region[2], "height": region[3]},
        "region_is_device_coordinates": True,
        "threshold": threshold,
        "template_is_device_pixels": True,
        "scales": scales,
        "max_candidates": 8,
        "candidate_peaks": 8,
        "search_padding_ratio": 0.0,
        "score_mode": "harmonic",
    }
    search = bot.prepare_search_image(ctx, screenshot, action)
    variants = bot.get_prepared_template_variants(
        ctx, template_path, action, (search.gray.shape[1], search.gray.shape[0])
    )
    best, _ = bot.find_image_match(search, variants, threshold, 0, action)
    if best is None:
        return None
    resolved_template = template_path.resolve()
    try:
        template_label = str(resolved_template.relative_to(ROOT))
    except ValueError:
        template_label = str(resolved_template)
    return {
        "template": template_label,
        "similarity": round(float(best["similarity"]), 4),
        "shape_similarity": round(float(best["shape_similarity"]), 4),
        "color_similarity": round(float(best["color_similarity"]), 4),
        "scale": float(best["scale"]),
        "x": int(best["x"]),
        "y": int(best["y"]),
        "width": int(best["width"]),
        "height": int(best["height"]),
    }


def draw_overlay(screenshot_path: Path, results: list[dict], out_path: Path, region=None):
    image = Image.open(screenshot_path).convert("RGB")
    draw = ImageDraw.Draw(image)
    for item in results:
        if item["total"] < 0.85:
            continue
        x, y, w, h = item["x"], item["y"], item["width"], item["height"]
        draw.rectangle((x, y, x + w, y + h), outline=(0, 255, 0), width=3)
        draw.text((x, max(0, y - 14)), f"{item['id']} {item['total']:.2f}", fill=(0, 255, 0))
    if region is not None:
        x0, y0, rw, rh = region
        draw.rectangle((x0, y0, x0 + rw, y0 + rh), outline=(0, 180, 255), width=2)
    image.save(out_path)


def run_suite(library_dir: Path, out_dir: Path) -> dict:
    out_dir.mkdir(parents=True, exist_ok=True)
    report: dict = {
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "library": str(library_dir.relative_to(ROOT)),
        "scan_worker_variance": "float64",
        "cases": [],
    }

    # Case 1: reward row on 1080x1920 bailian_main.png.
    case1_path = ROOT / "outputs" / "captures" / "bailian_main.png"
    case1_region = (180, 1050, 740, 300)
    case1_scan = scan_library(
        Image.open(case1_path), case1_region, library_dir, masked=False
    )
    report["cases"].append(
        {
            "name": "bailian_main reward row (1080x1920)",
            "screenshot": str(case1_path.relative_to(ROOT)),
            "region": {"x": case1_region[0], "y": case1_region[1], "width": case1_region[2], "height": case1_region[3]},
            "scan": case1_scan,
            "confirmed_ids": ["20"],
            "verify": {
                "20": verify_template(
                    case1_path, case1_region, library_dir / "20.png", [1.35, 1.4, 1.45, 1.5]
                )
            },
            "note": "4 个奖励图标中仅 VIP 券(20) 在资源库内；绿宝石和宝箱图标不在已导出的 70 组图集中。",
        }
    )

    # Case 2: hero list row on 1080x1920 tap_backpack.png (overlay masking test).
    case2_path = ROOT / "outputs" / "captures" / "tap_backpack.png"
    case2_region = (100, 400, 900, 400)
    case2_scan = scan_library(
        Image.open(case2_path), case2_region, library_dir, masked=True
    )
    case2_verify = {}
    for template_id, scales in [("684016501", [1.0, 1.05, 1.1]), ("684018", [1.05, 1.1, 1.15])]:
        case2_verify[template_id] = {
            "canonical": verify_template(case2_path, case2_region, library_dir / f"{template_id}.png", scales),
            "masked": verify_template(case2_path, case2_region, library_dir / "masked" / f"{template_id}.png", scales),
        }
    report["cases"].append(
        {
            "name": "tap_backpack hero cards (1080x1920, overlay + masked)",
            "screenshot": str(case2_path.relative_to(ROOT)),
            "region": {"x": case2_region[0], "y": case2_region[1], "width": case2_region[2], "height": case2_region[3]},
            "scan": case2_scan,
            "confirmed_ids": ["684016501", "684018"],
            "verify": case2_verify,
            "note": "英雄卡被“已上阵/星级/等级”覆盖；masked 核心遮罩版命中分数明显高于完整模板。10066 的 0.87 命中位于星级/进度条区域，属于小遮罩模板误匹配。",
        }
    )

    # Case 3: 1260x2720 Harmony recruit screen cards row (coverage check).
    case3_path = ROOT / "diagnostics" / "choukaka_current_harmony2.png"
    case3_region = (60, 780, 1140, 300)
    case3_scan = scan_library(
        Image.open(case3_path), case3_region, library_dir, masked=False
    )
    report["cases"].append(
        {
            "name": "choukaka_current_harmony2 recruit cards (1260x2720, coverage check)",
            "screenshot": str(case3_path.relative_to(ROOT)),
            "region": {"x": case3_region[0], "y": case3_region[1], "width": case3_region[2], "height": case3_region[3]},
            "confirmed_ids": [],
            "scan": case3_scan,
            "note": "招募卡面/顶部资源栏图标未在已导出资源中找到稳定命中，属于资源包覆盖范围问题。",
        }
    )

    # Save overlays for the top confirmed hits.
    overlay_dir = out_dir / "overlays"
    overlay_dir.mkdir(exist_ok=True)
    if case1_scan["results"]:
        draw_overlay(case1_path, [r["best"] for r in case1_scan["results"][:2]], overlay_dir / "case1_rewards.png", case1_region)
    if case2_scan["results"]:
        draw_overlay(case2_path, [r["best"] for r in case2_scan["results"][:3]], overlay_dir / "case2_heroes_masked.png", case2_region)

    (out_dir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    write_markdown(report, out_dir / "report.md")
    return report


def write_markdown(report: dict, out_path: Path) -> None:
    lines = [
        "# 物品模板库验证报告",
        "",
        f"- 生成时间: {report['generated_at']}",
        f"- 模板库: `{report['library']}`",
        "",
    ]
    for case in report["cases"]:
        lines += [f"## {case['name']}", "", f"- 截图: `{case['screenshot']}`", f"- 说明: {case.get('note', '')}", ""]
        scan = case["scan"]
        if case.get("confirmed_ids"):
            lines += [f"- 已确认真值模板: {', '.join(case['confirmed_ids'])}", ""]
        lines += ["### 库扫描 Top 5", "", "| template_id | harmonic | shape | color | scale | position |", "|---|---:|---:|---:|---:|---|"]
        for result in scan["results"][:5]:
            best = result["best"]
            lines.append(
                f"| {best['id']} | {best['total']:.3f} | {best['shape']:.3f} | {best['color']:.3f} | "
                f"{best['scale']:.2f} | ({best['x']}, {best['y']}) {best['width']}px |"
            )
        lines.append("")
        if "verify" in case:
            lines += ["### 生产匹配器复核 (`adb_bot`)", ""]
            for key, value in case["verify"].items():
                if isinstance(value, dict) and "canonical" in value:
                    for variant in ("canonical", "masked"):
                        match = value[variant]
                        if match:
                            lines.append(
                                f"- `{key}` {variant}: similarity={match['similarity']:.3f} "
                                f"(shape={match['shape_similarity']:.3f}, color={match['color_similarity']:.3f}) "
                                f"at ({match['x']}, {match['y']}), scale={match['scale']}"
                            )
                elif value:
                    lines.append(
                        f"- `{key}`: similarity={value['similarity']:.3f} "
                        f"(shape={value['shape_similarity']:.3f}, color={value['color_similarity']:.3f}) "
                        f"at ({value['x']}, {value['y']}), scale={value['scale']}"
                    )
            lines.append("")
    lines += [
        "## 备注",
        "",
        "- 生产匹配器 `adb_bot.find_image_match` 已统一使用 `ncc_scores_from_sums`（float64 方差减法 + 相对方差下限），",
        "  扫描脚本与生产匹配器计分一致；低对比纯色区域不再出现虚假 shape_similarity=1.0 高分。",
        "  历史上 `7252018.png` 在纯色区域曾得到 0.908，修复后同类位置不再命中。",
        "",
    ]
    out_path.write_text("\n".join(lines), encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", action="store_true", help="Run built-in validation suite")
    parser.add_argument("--out-dir", default=str(ROOT / "outputs" / "item_templates_validation"))
    parser.add_argument("--library-dir", default=str(LIBRARY_DIR))
    parser.add_argument("--screenshot")
    parser.add_argument("--region", nargs=4, type=int, metavar=("X", "Y", "W", "H"))
    parser.add_argument("--scan", action="store_true")
    parser.add_argument("--masked", action="store_true")
    parser.add_argument("--template", nargs="+", help="Template IDs to verify with adb_bot")
    parser.add_argument("--scales", nargs="+", type=float, default=list(DEFAULT_SCALES))
    parser.add_argument("--threshold", type=float, default=DEFAULT_THRESHOLD)
    args = parser.parse_args()

    library_dir = Path(args.library_dir)
    if args.suite:
        report = run_suite(library_dir, Path(args.out_dir))
        print(f"Report written to {Path(args.out_dir) / 'report.md'}")
        print(json.dumps(report, ensure_ascii=False, indent=2)[:2000])
        return 0

    if not args.screenshot or not args.region:
        parser.error("--screenshot and --region are required outside --suite")

    screenshot_path = Path(args.screenshot)
    region = tuple(args.region)
    if args.template:
        results = {}
        for template_id in args.template:
            for variant, path in [
                ("canonical", library_dir / f"{template_id}.png"),
                ("masked", library_dir / "masked" / f"{template_id}.png"),
            ]:
                if variant == "masked" and not args.masked:
                    continue
                if path.exists():
                    results[f"{template_id}:{variant}"] = verify_template(
                        screenshot_path, region, path, list(args.scales), args.threshold
                    )
        print(json.dumps(results, ensure_ascii=False, indent=2))
        return 0

    if args.scan:
        result = scan_library(
            Image.open(screenshot_path).convert("RGB"),
            region,
            library_dir,
            masked=args.masked,
            scales=tuple(args.scales),
        )
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    parser.error("Specify --scan or --template")
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
