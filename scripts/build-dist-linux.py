#!/usr/bin/env python3
"""Rebuild dist/chrome (and dist/firefox) without PowerShell.

Replicates build.ps1's Write-Package for Linux sandboxes: copy root
.js/.html/.css + LICENSE + icon, minify via scripts/minify.mjs, then write
the browser manifest variant. No zips (smoke tests only need the unpacked
package).
"""
import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST = ROOT / "dist"


def write_package(browser: str, icon: str) -> None:
    pkg = DIST / browser
    if pkg.exists():
        shutil.rmtree(pkg)
    pkg.mkdir(parents=True)

    for f in ROOT.iterdir():
        if f.is_file() and (f.suffix in {".js", ".html", ".css"} or f.name == "LICENSE"):
            shutil.copy2(f, pkg / f.name)
    shutil.copy2(ROOT / icon, pkg / icon)

    subprocess.run(["node", str(ROOT / "scripts/minify.mjs"), str(pkg)], check=True)

    manifest = json.loads((ROOT / "manifest.json").read_text())
    if browser == "chrome":
        manifest["icons"] = {"128": icon}
        manifest.pop("browser_specific_settings", None)
        if "background" in manifest and "scripts" in manifest.get("background", {}):
            del manifest["background"]["scripts"]
    else:
        manifest["icons"] = {"96": icon}
        manifest.pop("minimum_chrome_version", None)
        bg = manifest.get("background", {})
        sw = bg.pop("service_worker", None) if "service_worker" in bg else None
        script = sw or "background.js"
        if "scripts" not in bg:
            bg["scripts"] = ["shared.js", script]
        manifest["background"] = bg
    manifest["action"]["default_icon"] = icon

    out = json.dumps(manifest, indent=2).replace("\\u003c", "<").replace("\\u003e", ">").replace("\\u0026", "&")
    (pkg / "manifest.json").write_text(out + "\n")
    json.loads((pkg / "manifest.json").read_text())  # validate like build.ps1
    print(f"[dist] built {pkg}")


if __name__ == "__main__":
    write_package("firefox", "ico.svg")
    write_package("chrome", "chrome.png")
