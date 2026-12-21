#!/usr/bin/env python3
"""Add a game, or a new mod version for an existing game, to games.json.

New game:
    python tools/add_game.py my-game --name "My Game" --version 1.0.0 --zip path/to/mods.zip
        --cover path/to/picture.png --package com.studio.mygame --desc "One line." --note "First release"

New version of a game that is already listed (only these are needed):
    python tools/add_game.py my-game --version 1.1.0 --zip path/to/mods.zip --note "What changed"

The zip is copied to games/<id>/mods-<version>.zip; its size, sha256 and file list are recorded.
Old versions stay listed, so the loader and the website can offer them. Then commit and push.
"""
import argparse
import datetime
import hashlib
import json
import os
import re
import shutil
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MANIFEST = os.path.join(ROOT, "games.json")


def version_key(v):
    return [int(n) for n in re.findall(r"\d+", v)]


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("id", help="short id, lowercase letters, digits and dashes")
    ap.add_argument("--version", required=True, help="mod pack version, like 1.2.0")
    ap.add_argument("--zip", required=True, help="the mods .zip to publish")
    ap.add_argument("--name")
    ap.add_argument("--cover", help="picture for the game button (png, jpg, webp, svg)")
    ap.add_argument("--package", help="Android package name the loader starts")
    ap.add_argument("--desc", help="one-line description")
    ap.add_argument("--note", action="append", default=[], help="changelog line, repeatable")
    ap.add_argument("--date", default=datetime.date.today().isoformat())
    a = ap.parse_args()

    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", a.id):
        sys.exit("id must be lowercase letters, digits and dashes")
    if not re.fullmatch(r"\d+(\.\d+)*", a.version):
        sys.exit("version must look like 1.2.0")
    if not os.path.isfile(a.zip):
        sys.exit("zip not found: " + a.zip)

    data = {"schema": 1, "games": []}
    if os.path.exists(MANIFEST):
        with open(MANIFEST, encoding="utf-8") as f:
            data = json.load(f)
    game = next((g for g in data["games"] if g["id"] == a.id), None)
    if game is None:
        if not a.name:
            sys.exit("new game: --name is required")
        game = {"id": a.id, "name": a.name, "package": "", "description": "", "cover": "", "versions": []}
        data["games"].append(game)
    if any(v["version"] == a.version for v in game["versions"]):
        sys.exit("%s already has version %s; published versions are never overwritten" % (a.id, a.version))
    if a.version in data.get("removed", {}).get(a.id, []):
        sys.exit("%s v%s was published before and deleted. Use a new number, or headsets with the old one will not get this one" % (a.id, a.version))

    folder = os.path.join(ROOT, "games", a.id)
    os.makedirs(folder, exist_ok=True)
    for key, value in (("name", a.name), ("package", a.package), ("description", a.desc)):
        if value:
            game[key] = value
    if a.cover:
        ext = os.path.splitext(a.cover)[1].lower() or ".png"
        shutil.copyfile(a.cover, os.path.join(folder, "cover" + ext))
        game["cover"] = "games/%s/cover%s" % (a.id, ext)

    rel = "games/%s/mods-%s.zip" % (a.id, a.version)
    dest = os.path.join(ROOT, *rel.split("/"))
    shutil.copyfile(a.zip, dest)
    with open(dest, "rb") as f:
        digest = hashlib.sha256(f.read()).hexdigest()
    with zipfile.ZipFile(dest) as z:  # the launcher lists these on the game's Mods tab
        files = [{"name": i.filename, "size": i.file_size} for i in z.infolist() if not i.is_dir()]
    runs = sorted((f["name"] for f in files if re.search(r"(^|/)run\.sh$", f["name"])), key=lambda n: n.count("/"))
    if not runs:
        print("warning: no run.sh in this zip, so the launcher cannot start it")
    game["versions"].append({"version": a.version, "date": a.date, "zip": rel, "entry": runs[0] if runs else "",
                             "size": os.path.getsize(dest), "sha256": digest, "notes": a.note, "files": files})
    game["versions"].sort(key=lambda v: version_key(v["version"]), reverse=True)

    with open(MANIFEST, "w", encoding="utf-8", newline="\n") as f:
        json.dump(data, f, indent=2)
        f.write("\n")
    print("%s v%s added (%d version%s listed). Commit and push to publish."
          % (game["name"], a.version, len(game["versions"]), "" if len(game["versions"]) == 1 else "s"))


if __name__ == "__main__":
    main()
