#!/usr/bin/env python3
"""Export sprites from a pulled Bailian Heroes (华为快游戏) Cocos cache directory.

Input is a bundle cache directory such as `.../gamecaches/resources` containing
`<timestamp>.json` SpriteAtlas assets and `<timestamp>.astc` textures.

Key steps:
  1. Parse Cocos SpriteAtlas JSON and derive the expected texture size from the
     packed frame rects (bbox + 3px padding; rotated frames swap width/height).
  2. Pair each atlas JSON with its ASTC texture. Download timestamps (encoded in
     the cache filenames) give the first candidate; when several textures share
     the same dimensions, decode candidates and pick the one whose sprite trim /
     padding statistics fit the atlas layout best.
  3. Decode ASTC with astcenc and export each frame to PNG, restoring rotated
     frames (90° CCW), originalSize canvas and sprite offset.
  4. Write an index.csv compatible with tools/build_item_templates.py and a
     manifest.json recording pairing hashes for incremental re-exports.

Example:
  python3 tools/export_bailian_assets.py \
    --cache-dir /tmp/blyx_cache/resources \
    --out-dir outputs/bailian-heroes-assets-v2 \
    --astcenc /tmp/astcenc/bin/astcenc \
    --include-regex '^[0-9]+$' --include-regex 'farm_icon_|zhongzi|bozhong|caizhai'
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import subprocess
import tempfile
from collections import defaultdict
from datetime import datetime
from pathlib import Path

import numpy as np
from PIL import Image


def md5_file(path: Path) -> str:
    digest = hashlib.md5()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_astc_header(path: Path) -> tuple[int, int] | None:
    with path.open("rb") as fh:
        header = fh.read(16)
    if len(header) < 16 or header[:4] != bytes.fromhex("13aba15c"):
        return None
    width = int.from_bytes(header[7:10], "little")
    height = int.from_bytes(header[10:13], "little")
    return width, height


def parse_sprite_atlas(path: Path):
    try:
        data = json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        return None
    if not isinstance(data, list) or len(data) < 6:
        return None
    dependency = data[1][0] if isinstance(data[1], list) and data[1] else ""
    if not isinstance(dependency, str) or not dependency.endswith("@6c48a"):
        return None
    frames: list[dict] = []

    def walk(value):
        if isinstance(value, dict):
            if "name" in value and "rect" in value and "originalSize" in value:
                frames.append(value)
            for child in value.values():
                walk(child)
        elif isinstance(value, list):
            for child in value:
                walk(child)

    walk(data)
    if not frames:
        return None
    max_x = 0
    max_y = 0
    for frame in frames:
        rect = frame["rect"]
        if frame.get("rotated"):
            width, height = rect["height"], rect["width"]
        else:
            width, height = rect["width"], rect["height"]
        max_x = max(max_x, int(rect["x"]) + int(width))
        max_y = max(max_y, int(rect["y"]) + int(height))
    filename = path.name
    timestamp = int(filename.split(".", 1)[0][:10]) if filename.split(".", 1)[0][:10].isdigit() else 0
    return {
        "uuid": dependency.split("@")[0],
        "json_path": path,
        "frames": frames,
        "expected_dims": (max_x + 3, max_y + 3),
        "timestamp": timestamp,
        "md5": md5_file(path),
    }


def layout_score(alpha: np.ndarray, frames: list[dict]) -> float:
    """Higher (closer to 0) means frame rects fit a tightly-trimmed packed atlas."""
    height, width = alpha.shape
    margins = []
    ring_ratios = []
    valid = 0
    for frame in frames:
        rect = frame["rect"]
        x, y, w, h = int(rect["x"]), int(rect["y"]), int(rect["width"]), int(rect["height"])
        if frame.get("rotated"):
            rw, rh = h, w
        else:
            rw, rh = w, h
        x0, y0, x1, y1 = x, y, x + rw, y + rh
        if x0 < 0 or y0 < 0 or x1 > width or y1 > height:
            return -1e9
        region = alpha[y0:y1, x0:x1]
        mask = region > 10
        if int(mask.sum()) < 5:
            continue
        valid += 1
        ys, xs = np.where(mask)
        margins.append((xs.min() + ys.min() + (rw - 1 - xs.max()) + (rh - 1 - ys.max())) / 4.0)
        pad = 2
        ry0, ry1 = max(0, y0 - pad), min(height, y1 + pad)
        rx0, rx1 = max(0, x0 - pad), min(width, x1 + pad)
        ring = np.ones((ry1 - ry0, rx1 - rx0), dtype=bool)
        ring[y0 - ry0 : y1 - ry0, x0 - rx0 : x1 - rx0] = False
        ring_values = (alpha[ry0:ry1, rx0:rx1] > 10)[ring]
        if ring_values.size:
            ring_ratios.append(float(ring_values.mean()))
    if valid == 0:
        return 0.0
    return -(float(np.mean(margins)) + float(np.mean(ring_ratios)) * 5.0)


def decode_astc(astcenc: str, src: Path, dst: Path) -> None:
    result = subprocess.run(
        [astcenc, "-dl", str(src), str(dst)],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
    if result.returncode != 0:
        raise RuntimeError(f"astcenc failed for {src}: {result.stderr[-300:]}")


def extract_sprite(atlas: Image.Image, frame: dict) -> Image.Image | None:
    rect = frame["rect"]
    original = frame["originalSize"]
    ow, oh = int(original["width"]), int(original["height"])
    if ow <= 0 or oh <= 0:
        return None
    x, y, w, h = int(rect["x"]), int(rect["y"]), int(rect["width"]), int(rect["height"])
    rotated = bool(frame.get("rotated"))
    crop = atlas.crop((x, y, x + (h if rotated else w), y + (w if rotated else h)))
    if rotated:
        crop = crop.rotate(90, expand=True)
    canvas = Image.new("RGBA", (ow, oh), (0, 0, 0, 0))
    offset = frame.get("offset") or {"x": 0, "y": 0}
    left = (ow - crop.width) // 2 + int(round(offset.get("x", 0)))
    top = (oh - crop.height) // 2 - int(round(offset.get("y", 0)))
    left = max(0, min(ow - crop.width, left))
    top = max(0, min(oh - crop.height, top))
    canvas.alpha_composite(crop, (left, top))
    return canvas


def safe_name(name: str) -> str:
    return re.sub(r"[^0-9A-Za-z_.-]+", "_", name).strip("_") or "unnamed"


def export(
    cache_dir: Path,
    out_dir: Path,
    astcenc: str,
    include_patterns: list[str],
    atlas_uuids: set[str] | None,
    max_sprite_dim: int,
    force: bool,
) -> dict:
    patterns = [re.compile(pattern) for pattern in include_patterns]
    out_dir.mkdir(parents=True, exist_ok=True)
    icons_dir = out_dir / "icons"
    icons_dir.mkdir(exist_ok=True)
    manifest_path = out_dir / "manifest.json"
    previous_manifest = {}
    if manifest_path.exists():
        try:
            previous_manifest = json.loads(manifest_path.read_text(encoding="utf-8")).get("atlases", {})
        except Exception:
            previous_manifest = {}

    astcs = []
    for path in sorted(cache_dir.glob("*.astc")):
        dims = read_astc_header(path)
        if dims is None:
            continue
        stem = path.name.split(".", 1)[0]
        timestamp = int(stem[:10]) if stem[:10].isdigit() else 0
        astcs.append({"path": path, "dims": dims, "timestamp": timestamp, "name": path.name})
    astcs_by_dims = defaultdict(list)
    for item in astcs:
        astcs_by_dims[item["dims"]].append(item)

    # Latest SpriteAtlas content per texture UUID.
    atlases_by_uuid: dict[str, dict] = {}
    for path in sorted(cache_dir.glob("*.json")):
        record = parse_sprite_atlas(path)
        if record is None:
            continue
        if atlas_uuids is not None and record["uuid"] not in atlas_uuids:
            continue
        old = atlases_by_uuid.get(record["uuid"])
        if old is None or record["timestamp"] >= old["timestamp"]:
            atlases_by_uuid[record["uuid"]] = record

    # Pair atlases with ASTC textures.
    pairings = {}
    for uuid, record in sorted(atlases_by_uuid.items()):
        candidates = list(astcs_by_dims.get(record["expected_dims"], []))
        if not candidates:
            width, height = record["expected_dims"]
            for (aw, ah), items in astcs_by_dims.items():
                if abs(aw - width) <= 3 and abs(ah - height) <= 3:
                    candidates.extend(items)
        if not candidates:
            pairings[uuid] = {"atlas": record, "astc": None, "score": None, "confidence": "missing_texture"}
            continue
        candidates.sort(key=lambda item: abs(item["timestamp"] - record["timestamp"]))
        if len(candidates) == 1:
            pairings[uuid] = {"atlas": record, "astc": candidates[0], "score": None, "confidence": "unique_dims"}
            continue
        # Ambiguous dimensions: score up to 8 nearby candidates using trim/padding fit.
        sample = candidates[:8]
        scored = []
        with tempfile.TemporaryDirectory(prefix="bailian_export_") as tmp_name:
            tmp = Path(tmp_name)
            for candidate in sample:
                decoded = tmp / (candidate["path"].stem + ".png")
                try:
                    decode_astc(astcenc, candidate["path"], decoded)
                    with Image.open(decoded) as image:
                        alpha = np.asarray(image.convert("RGBA"))[..., 3].astype(np.float32)
                    scored.append((layout_score(alpha, record["frames"]), candidate))
                except Exception:
                    continue
        if not scored:
            pairings[uuid] = {"atlas": record, "astc": candidates[0], "score": None, "confidence": "timing_fallback"}
            continue
        scored.sort(key=lambda item: item[0], reverse=True)
        best_score, best_astc = scored[0]
        second_score = scored[1][0] if len(scored) > 1 else None
        gap = best_score - second_score if second_score is not None else 999.0
        confidence = "layout_scored" if best_score > -1.5 and gap > 0.5 else "low_confidence"
        pairings[uuid] = {"atlas": record, "astc": best_astc, "score": best_score, "confidence": confidence}

    # Export frames.
    index_rows = []
    manifest_atlases = {}
    stats = {"atlases": len(pairings), "exported_sprites": 0, "decoded_atlases": 0, "skipped_cached": 0}
    with tempfile.TemporaryDirectory(prefix="bailian_export_") as tmp_name:
        tmp = Path(tmp_name)
        for uuid, pairing in sorted(pairings.items()):
            record = pairing["atlas"]
            astc = pairing["astc"]
            manifest_entry = {
                "json": record["json_path"].name,
                "json_md5": record["md5"],
                "expected_dims": list(record["expected_dims"]),
                "astc": astc["name"] if astc else None,
                "confidence": pairing["confidence"],
                "score": pairing["score"],
                "exported": 0,
            }
            previous = previous_manifest.get(uuid)
            if (
                not force
                and astc is not None
                and previous
                and previous.get("json_md5") == record["md5"]
                and previous.get("astc") == astc["name"]
                and previous.get("astc_md5") == md5_file(astc["path"])
            ):
                manifest_atlases[uuid] = previous
                stats["skipped_cached"] += 1
                continue
            if astc is None:
                manifest_atlases[uuid] = manifest_entry
                continue

            decoded = tmp / (astc["path"].stem + ".png")
            if not decoded.exists():
                decode_astc(astcenc, astc["path"], decoded)
                stats["decoded_atlases"] += 1
            atlas_image = Image.open(decoded).convert("RGBA")
            atlas_out_dir = icons_dir / uuid
            exported = 0
            for frame in record["frames"]:
                name = str(frame.get("name", ""))
                if not any(pattern.search(name) for pattern in patterns):
                    continue
                original = frame["originalSize"]
                ow, oh = int(original["width"]), int(original["height"])
                if ow <= 0 or oh <= 0 or ow > max_sprite_dim or oh > max_sprite_dim:
                    continue
                sprite = extract_sprite(atlas_image, frame)
                if sprite is None:
                    continue
                atlas_out_dir.mkdir(parents=True, exist_ok=True)
                png_name = safe_name(name) + ".png"
                png_path = atlas_out_dir / png_name
                sprite.save(png_path, optimize=True)
                index_rows.append(
                    {
                        "sprite_id": name,
                        "width": ow,
                        "height": oh,
                        "png_path": str(png_path.relative_to(out_dir)).replace(os.sep, "/"),
                        "atlas_id": uuid,
                        "source_json": record["json_path"].name,
                        "source_astc": astc["name"],
                    }
                )
                exported += 1
            manifest_entry["exported"] = exported
            manifest_entry["astc_md5"] = md5_file(astc["path"])
            manifest_atlases[uuid] = manifest_entry
            stats["exported_sprites"] += exported

    # If incremental skipped atlases, merge their previous index rows? Keep it simple:
    # build index from all rows present on disk for already manifest-listed sprites.
    index_path = out_dir / "index.csv"
    if previous_manifest and stats["skipped_cached"] and index_path.exists():
        existing_rows = list(csv.DictReader(index_path.open(encoding="utf-8-sig")))
        processed_uuids = {row["atlas_id"] for row in index_rows}
        merged = [row for row in existing_rows if row["atlas_id"] not in processed_uuids]
        merged.extend(index_rows)
        index_rows = merged
    fieldnames = ["sprite_id", "width", "height", "png_path", "atlas_id", "source_json", "source_astc"]
    with index_path.open("w", encoding="utf-8-sig", newline="") as fh:
        writer = csv.DictWriter(fh, fieldnames=fieldnames, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(sorted(index_rows, key=lambda row: (len(row["sprite_id"]), row["sprite_id"], row["atlas_id"])))

    manifest = {
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "cache_dir": str(cache_dir),
        "include_patterns": include_patterns,
        "stats": stats,
        "atlases": manifest_atlases,
    }
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache-dir", required=True, help="Pulled bundle cache dir containing .json/.astc")
    parser.add_argument("--out-dir", required=True, help="Output directory for icons/index.csv/manifest.json")
    parser.add_argument("--astcenc", default=os.environ.get("ASTCENC", "/tmp/astcenc/bin/astcenc"))
    parser.add_argument(
        "--include-regex",
        action="append",
        default=None,
        help="Sprite name regex; may be passed multiple times (default: numeric IDs only)",
    )
    parser.add_argument("--atlas-uuid", action="append", default=None, help="Only export these texture UUIDs")
    parser.add_argument("--max-sprite-dim", type=int, default=512)
    parser.add_argument("--force", action="store_true", help="Ignore incremental manifest cache")
    args = parser.parse_args()

    include_patterns = args.include_regex or [r"^[0-9]+$"]
    manifest = export(
        Path(args.cache_dir),
        Path(args.out_dir),
        args.astcenc,
        include_patterns,
        set(args.atlas_uuid) if args.atlas_uuid else None,
        args.max_sprite_dim,
        args.force,
    )
    print(json.dumps(manifest["stats"], ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
