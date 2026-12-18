#!/usr/bin/env python3
"""Sync the plugin's built-in DEFAULT_TIER_BY_MODEL from the live Magpie routing groups.

Compares the flash/plus/pro/ultra group members in Magpie's providers.json with
the built-in DEFAULT_TIER_BY_MODEL in model-name.middleware.js. If they differ,
updates that built-in map (and mirrors it into package.json / options.example.json),
commits, and pushes main.

Usage:
  python scripts/sync-tier-map.py           # update + commit + push when changed
  python scripts/sync-tier-map.py --dry-run # show diff only, no write
"""
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PKG = REPO / "package.json"
EXAMPLE = REPO / "options.example.json"
MIDDLEWARE = REPO / "model-name.middleware.js"
TIERS = ("flash", "plus", "pro", "ultra")


def _candidate_dirs():
    """Default data folders for a Homebrew (macOS) or Scoop (Windows) install."""
    home = Path.home()
    out = []
    # macOS: installed Magpie keeps its data in ~/.config/magpie (or XDG_CONFIG_HOME).
    xdg = os.environ.get("XDG_CONFIG_HOME")
    if xdg:
        out.append(Path(xdg) / "magpie")
    out.append(home / ".config" / "magpie")
    out.append(home / "Library" / "Application Support" / "magpie")
    # Windows: Scoop portable data lives under the persist folder.
    scoop = os.environ.get("SCOOP") or str(home / "scoop")
    out.append(Path(scoop) / "persist" / "magpie-ai-latest" / "data")
    appdata = os.environ.get("APPDATA")
    if appdata:
        out.append(Path(appdata) / "magpie")
    return out


def _data_dir_from_magpie_data():
    """Ask the installed magpie where it keeps its files: `magpie data`."""
    candidates = [shutil.which("magpie")]
    if sys.platform == "darwin":
        candidates += ["/opt/homebrew/bin/magpie", "/usr/local/bin/magpie"]
    elif os.name == "nt":
        candidates += [str(Path.home() / "scoop" / "shims" / "magpie.exe")]
    for exe in candidates:
        if not exe or not Path(exe).exists():
            continue
        try:
            r = subprocess.run([exe, "data"], capture_output=True, text=True, timeout=15)
        except Exception:
            continue
        if r.returncode != 0:
            continue
        files_dir = None
        for line in r.stdout.splitlines():
            s = line.strip()
            if s.startswith("files:"):
                files_dir = s.split(":", 1)[1].strip()
            elif files_dir and (s.startswith("→") or s.startswith("->")):
                files_dir = s[1:].strip() if s.startswith("→") else s[2:].strip()
            elif files_dir and s.startswith("cache:"):
                break
        if files_dir and Path(files_dir).is_dir():
            return Path(files_dir)
    return None


def data_dir() -> Path:
    env = os.environ.get("MAGPIE_DATA")
    if env:
        p = Path(env).expanduser()
        # Accept either the data folder itself or a path straight to providers.json.
        return p.parent if p.name == "providers.json" else p
    from_cli = _data_dir_from_magpie_data()
    if from_cli:
        return from_cli
    for cand in _candidate_dirs():
        if (cand / "providers.json").exists():
            return cand
    raise SystemExit(
        "cannot find Magpie data folder; make sure `magpie` is on PATH "
        "(brew install magpie on macOS, scoop install magpie on Windows) "
        "or set MAGPIE_DATA to the folder holding providers.json"
    )


def providers_path() -> Path:
    return data_dir() / "providers.json"

def build_tier_map() -> dict:
    data = json.loads(providers_path().read_text(encoding="utf-8"))
    groups = {g.get("id"): g for g in data.get("groups", []) if isinstance(g, dict)}
    tiers: dict[str, list[str]] = {}
    for tier in TIERS:
        g = groups.get(tier)
        if not g:
            continue
        for member in g.get("members", []):
            # "provider/model:effort" / ":fast" -> "provider/model"
            model = str(member).split(":", 1)[0]
            if model not in tiers:
                tiers[model] = []
            if tier not in tiers[model]:
                tiers[model].append(tier)
    # Same shape the plugin expects: string for one tier, array for shared models.
    out = {}
    for model in sorted(tiers):
        vals = tiers[model]
        out[model] = vals[0] if len(vals) == 1 else vals
    return out


def write_json(path: Path, data: dict) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")


def read_builtin_map(text: str) -> dict:
    m = re.search(r"var DEFAULT_TIER_BY_MODEL\s*=\s*(\{.*?\});", text, re.S)
    if not m:
        raise SystemExit("DEFAULT_TIER_BY_MODEL not found in model-name.middleware.js")
    return json.loads(m.group(1))


def format_builtin_map(tier_map: dict) -> str:
    lines = ["var DEFAULT_TIER_BY_MODEL = {"]
    items = list(tier_map.items())
    for i, (k, v) in enumerate(items):
        val = json.dumps(v, ensure_ascii=False)
        comma = "," if i < len(items) - 1 else ""
        lines.append(f"  {json.dumps(k, ensure_ascii=False)}: {val}{comma}")
    lines.append("};")
    return "\n".join(lines)


def run(args, cwd):
    return subprocess.run(args, cwd=cwd, capture_output=True, text=True,
                          env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})


def main() -> int:
    dry = "--dry-run" in sys.argv
    new_map = build_tier_map()

    mw_text = MIDDLEWARE.read_text(encoding="utf-8")
    old_map = read_builtin_map(mw_text)
    pkg = json.loads(PKG.read_text(encoding="utf-8"))
    magpie = pkg.setdefault("magpie", {})
    options = magpie.setdefault("options", {})
    pkg_map = options.get("tierByModel") or {}

    if old_map == new_map and pkg_map == new_map:
        print("no change: DEFAULT_TIER_BY_MODEL matches Magpie groups")
        return 0

    added = sorted(set(new_map) - set(old_map))
    removed = sorted(set(old_map) - set(new_map))
    changed = sorted(k for k in set(new_map) & set(old_map) if new_map[k] != old_map[k])
    print("DEFAULT_TIER_BY_MODEL differs:")
    if added:
        print("  added:", ", ".join(f"{k}={new_map[k]}" for k in added))
    if removed:
        print("  removed:", ", ".join(f"{k}={old_map[k]}" for k in removed))
    if changed:
        for k in changed:
            print(f"  changed: {k}: {old_map[k]} -> {new_map[k]}")
    if dry:
        return 0

    # Refuse to touch a dirty repo; the next run can retry.
    st = run(["git", "status", "--porcelain"], REPO)
    if st.returncode != 0:
        print(st.stderr or st.stdout, file=sys.stderr)
        return 1
    if st.stdout.strip():
        print("repo has uncommitted changes; refusing to commit:\n" + st.stdout, file=sys.stderr)
        return 1

    new_block = format_builtin_map(new_map)
    mw_text2, n = re.subn(r"var DEFAULT_TIER_BY_MODEL\s*=\s*\{.*?\};", new_block, mw_text, count=1, flags=re.S)
    if n != 1:
        raise SystemExit("failed to replace DEFAULT_TIER_BY_MODEL in model-name.middleware.js")
    MIDDLEWARE.write_text(mw_text2, encoding="utf-8", newline="\n")

    options["tierByModel"] = new_map
    write_json(PKG, pkg)
    if EXAMPLE.exists():
        ex = json.loads(EXAMPLE.read_text(encoding="utf-8"))
        if isinstance(ex, dict) and "tierByModel" in ex:
            ex["tierByModel"] = new_map
        else:
            ex = {"tierByModel": new_map}
        write_json(EXAMPLE, ex)

    files = ["model-name.middleware.js", "package.json"] + (["options.example.json"] if EXAMPLE.exists() else [])
    for cmd in (["git", "add", *files],
                ["git", "commit", "-m", "chore: sync built-in tier map from Magpie groups"]):
        r = run(cmd, REPO)
        if r.returncode != 0:
            print((r.stderr or r.stdout).strip(), file=sys.stderr)
            return 1

    push = run(["git", "push", "origin", "main"], REPO)
    if push.returncode != 0:
        # Remote may have moved; rebase our one commit and retry once.
        pull = run(["git", "pull", "--rebase", "origin", "main"], REPO)
        if pull.returncode != 0:
            print((pull.stderr or pull.stdout).strip(), file=sys.stderr)
            return 1
        push = run(["git", "push", "origin", "main"], REPO)
    if push.returncode != 0:
        print((push.stderr or push.stdout).strip(), file=sys.stderr)
        return 1
    print("updated, committed and pushed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
