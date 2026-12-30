#!/usr/bin/env python3
"""从连接的手机（华为快游戏 百炼英雄）导出原始精灵资源。

流程:
  1. 自动定位手机上的游戏目录 (com.petal.litegames / com.blyxkyy.boomegg.huawei)；
  2. 拉取 gamecaches/resources 完整缓存；
  3. 增量拉取 cache/fastappEngine/<game>/ 中最近 N 小时的新下载临时文件
     （重启/更新后游戏会先下载为 tmpfile*.tmp，内容仍是 JSON SpriteAtlas 或 ASTC）；
  4. 整理成统一缓存目录（.json / .astc 命名），调用 export_bailian_assets.py
     解码 ASTC 并按帧切出 PNG；
  5. 输出 <out-dir>/icons/<图集UUID>/<精灵名>.png、index.csv、manifest.json。

示例:
  python3 tools/export_resources_from_phone.py
  python3 tools/export_resources_from_phone.py --out-dir outputs/bailian-heroes-assets-latest --temp-hours 6
  python3 tools/export_resources_from_phone.py --offline-cache-dir cache/resources --out-dir /tmp/export_test
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import export_bailian_assets as exporter  # noqa: E402

REMOTE_ROOT = "/sdcard/Android/data/com.petal.litegames"
GAME_PACKAGE_SUFFIX = "com.blyxkyy.boomegg.huawei"
DEFAULT_PATTERNS = [
    r"^[0-9]+$",
    r"farm_icon_|farm_jindu|zhongzi|bozhong|caizhai|shumiao",
]
ASTC_MAGIC = bytes.fromhex("13aba15c")


def adb_command(adb: str, serial: str | None, *args: str) -> list[str]:
    command = [adb]
    if serial:
        command += ["-s", serial]
    command += list(args)
    return command


def run_adb(adb: str, serial: str | None, *args: str, timeout: float | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(
        adb_command(adb, serial, *args),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=timeout,
    )


def detect_device(adb: str, requested: str | None) -> str:
    if requested:
        return requested
    result = run_adb(adb, None, "devices")
    devices = []
    for line in result.stdout.splitlines()[1:]:
        parts = line.split()
        if len(parts) >= 2 and parts[1] == "device":
            devices.append(parts[0])
    if not devices:
        raise RuntimeError("没有检测到已连接的 adb 设备，请确认 USB 调试已开启")
    if len(devices) > 1:
        print(f"[warn] 检测到多个设备 {devices}，使用第一个: {devices[0]}（可用 --device 指定）")
    return devices[0]


def find_remote_dirs(adb: str, serial: str) -> tuple[str, str | None, str | None]:
    result = run_adb(
        adb,
        serial,
        "shell",
        f"ls -dt {REMOTE_ROOT}/files/fastappEngine/games/*{GAME_PACKAGE_SUFFIX} 2>/dev/null | head -1",
    )
    game_dir = result.stdout.strip().splitlines()[0].strip() if result.stdout.strip() else ""
    if not game_dir:
        raise RuntimeError(f"手机上找不到 {GAME_PACKAGE_SUFFIX} 缓存目录，请确认已打开过百炼英雄")

    resources_dir = f"{game_dir}/gamecaches/resources"

    temp_result = run_adb(
        adb,
        serial,
        "shell",
        f"ls -dt {REMOTE_ROOT}/cache/fastappEngine/*{GAME_PACKAGE_SUFFIX} 2>/dev/null | head -1",
    )
    temp_dir = temp_result.stdout.strip().splitlines()[0].strip() if temp_result.stdout.strip() else None
    return game_dir, resources_dir, temp_dir


def list_recent_temp_files(adb: str, serial: str, temp_dir: str, hours: float) -> list[tuple[str, int]]:
    minutes = max(1, int(round(hours * 60)))
    command = (
        f"find '{temp_dir}' -maxdepth 1 -type f -mmin -{minutes} "
        "-exec stat -c '%s %n' {} + 2>/dev/null"
    )
    result = run_adb(adb, serial, "shell", command, timeout=120)
    items: list[tuple[str, int]] = []
    for line in result.stdout.splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) == 2 and parts[0].isdigit():
            items.append((parts[1].strip(), int(parts[0])))
    return items


def pull_resources(adb: str, serial: str, remote_dir: str, local_dir: Path) -> None:
    local_dir.parent.mkdir(parents=True, exist_ok=True)
    if local_dir.exists():
        shutil.rmtree(local_dir)
    print(f"[pull] 拉取 {remote_dir} -> {local_dir} ...")
    result = subprocess.run(
        adb_command(adb, serial, "pull", remote_dir, str(local_dir)),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    if result.returncode != 0 or not local_dir.exists():
        raise RuntimeError(f"adb pull resources 失败: {result.stdout[-300:]} {result.stderr[-300:]}")
    print(f"[pull] resources 完成，文件数: {sum(1 for _ in local_dir.iterdir())}")


def pull_temp_files(
    adb: str,
    serial: str,
    remote_temp_dir: str,
    local_temp_dir: Path,
    hours: float,
    workers: int,
) -> int:
    items = list_recent_temp_files(adb, serial, remote_temp_dir, hours)
    if not items:
        print(f"[pull] 最近 {hours}h 没有新的 temp 缓存文件")
        return 0
    local_temp_dir.mkdir(parents=True, exist_ok=True)
    pending: list[tuple[str, Path, int]] = []
    for remote, size in items:
        destination = local_temp_dir / os.path.basename(remote)
        if destination.exists() and destination.stat().st_size == size:
            continue
        pending.append((remote, destination, size))
    total_mb = sum(size for _, _, size in pending) / 1048576.0
    print(f"[pull] 最近 {hours}h temp 文件 {len(items)} 个，待拉取 {len(pending)} 个（{total_mb:.1f} MB）")
    if not pending:
        return 0

    def pull_one(item: tuple[str, Path, int]) -> bool:
        remote, destination, size = item
        for _attempt in range(2):
            result = subprocess.run(
                adb_command(adb, serial, "pull", remote, str(destination)),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if result.returncode == 0 and destination.exists() and destination.stat().st_size == size:
                return True
        return False

    completed = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        for index, ok in enumerate(pool.map(pull_one, pending), 1):
            if ok:
                completed += 1
            if index % 200 == 0 or index == len(pending):
                print(f"[pull] temp 进度 {index}/{len(pending)}")
    if completed != len(pending):
        print(f"[warn] temp 文件有 {len(pending) - completed} 个拉取失败")
    return completed


def build_merged_cache(resources_dir: Path, temp_dir: Path, merged_dir: Path) -> dict:
    if merged_dir.exists():
        shutil.rmtree(merged_dir)
    merged_dir.mkdir(parents=True, exist_ok=True)
    counts = {"resources_json": 0, "resources_astc": 0, "temp_json": 0, "temp_astc": 0}

    def link_file(source: Path, destination: Path) -> None:
        if destination.exists() or destination.is_symlink():
            destination.unlink()
        destination.symlink_to(source.resolve())

    for pattern, key in [("*.json", "resources_json"), ("*.astc", "resources_astc")]:
        for source in sorted(resources_dir.glob(pattern)):
            link_file(source, merged_dir / source.name)
            counts[key] += 1

    if temp_dir.exists():
        for source in sorted(temp_dir.iterdir()):
            if not source.is_file():
                continue
            match = re.search(r"(\d{10,})", source.name)
            if not match:
                continue
            try:
                with source.open("rb") as fh:
                    header = fh.read(16)
            except OSError:
                continue
            extension = None
            if header[:4] == ASTC_MAGIC:
                extension = ".astc"
            else:
                try:
                    data = source.read_bytes()
                except OSError:
                    continue
                if b'"cc.SpriteAtlas"' in data and b'"originalSize"' in data:
                    extension = ".json"
            if extension is None:
                continue
            stem = match.group(1)
            destination = merged_dir / f"{stem}{extension}"
            suffix = 1
            while destination.exists() or destination.is_symlink():
                destination = merged_dir / f"{stem}_{suffix}{extension}"
                suffix += 1
            link_file(source, destination)
            counts["temp_json" if extension == ".json" else "temp_astc"] += 1
    return counts


def resolve_astcenc(requested: str | None) -> str:
    candidates = [
        requested,
        os.environ.get("ASTCENC"),
        "/tmp/astcenc/bin/astcenc",
        str(Path.cwd() / "cache/tools/astcenc/bin/astcenc"),
        shutil.which("astcenc"),
    ]
    for candidate in candidates:
        if candidate and Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return str(Path(candidate))
    # Auto-download the official macOS universal build as a fallback.
    if sys.platform != "darwin":
        raise RuntimeError("未找到 astcenc，请通过 --astcenc 或环境变量 ASTCENC 指定")
    tools_dir = Path.cwd() / "cache" / "tools"
    archive = tools_dir / "astcenc-5.7.1-macos-universal.zip"
    tools_dir.mkdir(parents=True, exist_ok=True)
    url = (
        "https://github.com/ARM-software/astc-encoder/releases/download/5.7.1/"
        "astcenc-5.7.1-macos-universal.zip"
    )
    print(f"[astcenc] 未找到 astcenc，下载到 {archive} ...")
    urllib.request.urlretrieve(url, archive)
    with zipfile.ZipFile(archive) as zf:
        zf.extractall(tools_dir / "astcenc")
    binary = tools_dir / "astcenc" / "bin" / "astcenc"
    if not binary.is_file():
        raise RuntimeError("下载 astcenc 后找不到可执行文件")
    binary.chmod(binary.stat().st_mode | 0o111)
    return str(binary)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out-dir", default="outputs/bailian-heroes-assets-latest")
    parser.add_argument("--cache-dir", default="cache/phone", help="本地手机缓存工作目录")
    parser.add_argument("--adb", default="adb")
    parser.add_argument("--device", default=None, help="adb 设备序列号")
    parser.add_argument("--temp-hours", type=float, default=6.0, help="拉取最近多少小时的 temp 下载文件，0 禁用")
    parser.add_argument("--pull-workers", type=int, default=4)
    parser.add_argument("--astcenc", default=None)
    parser.add_argument("--include-regex", action="append", default=None, help="额外导出精灵名正则")
    parser.add_argument("--atlas-uuid", action="append", default=None, help="只导出指定纹理 UUID（调试用）")
    parser.add_argument("--max-sprite-dim", type=int, default=512)
    parser.add_argument("--force", action="store_true", help="忽略 manifest 增量缓存重新导出")
    parser.add_argument("--reuse-resources", action="store_true", help="跳过重新拉取 resources，使用本地已有缓存")
    parser.add_argument("--offline-cache-dir", default=None, help="不连接手机，直接导出这个本地缓存目录")
    args = parser.parse_args()

    patterns = list(DEFAULT_PATTERNS)
    if args.include_regex:
        patterns.extend(args.include_regex)
    astcenc = resolve_astcenc(args.astcenc)

    if args.offline_cache_dir:
        cache_dir = Path(args.offline_cache_dir)
        print(f"[offline] 直接使用本地缓存: {cache_dir}")
        manifest = exporter.export(
            cache_dir,
            Path(args.out_dir),
            astcenc,
            patterns,
            set(args.atlas_uuid) if args.atlas_uuid else None,
            args.max_sprite_dim,
            args.force,
        )
        print(json.dumps(manifest["stats"], ensure_ascii=False, indent=2))
        print(f"[done] 资源已导出到 {Path(args.out_dir).resolve()}")
        return 0

    serial = detect_device(args.adb, args.device)
    game_dir, remote_resources, remote_temp = find_remote_dirs(args.adb, serial)
    print(f"[device] {serial}")
    print(f"[device] game_dir: {game_dir}")

    cache_root = Path(args.cache_dir)
    local_resources = cache_root / "resources"
    local_temp = cache_root / "temp"
    merged_dir = cache_root / "merged"

    if not args.reuse_resources or not local_resources.exists():
        pull_resources(args.adb, serial, remote_resources, local_resources)
    else:
        print(f"[pull] 复用本地 resources: {local_resources}")

    if remote_temp and args.temp_hours > 0:
        print(f"[device] temp_dir: {remote_temp}")
        pull_temp_files(args.adb, serial, remote_temp, local_temp, args.temp_hours, args.pull_workers)
    elif args.temp_hours <= 0:
        print("[pull] 已跳过 temp 缓存拉取 (--temp-hours 0)")

    merged_counts = build_merged_cache(local_resources, local_temp, merged_dir)
    print(f"[merge] 统一缓存目录: {merged_dir} -> {merged_counts}")

    manifest = exporter.export(
        merged_dir,
        Path(args.out_dir),
        astcenc,
        patterns,
        set(args.atlas_uuid) if args.atlas_uuid else None,
        args.max_sprite_dim,
        args.force,
    )
    print(json.dumps(manifest["stats"], ensure_ascii=False, indent=2))
    print(f"[done] 资源已导出到 {Path(args.out_dir).resolve()}")
    print(f"[next] 生成模板: python3 tools/generate_templates.py --assets-dir {args.out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
