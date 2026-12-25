#!/usr/bin/env python3
"""Refuses a manifest that is not exactly what make_manifest.py writes for the build's own files.

usage: check_manifest.py MANIFEST ASSET_DIR VERSION CHANNEL [TAG]   (TAG, when not given, is the environment's)

The signing job runs this before it signs. The manifest and the assets come from jobs that ran the
source's code, so nothing in them is trusted: the key set is fixed, version and channel are the ones this run
was started with, every address is on the download host under channel and version, every mirror address is the same file in this
run's release (TAG) of the product repository, and every hash is the
SHA-256 of the file in ASSET_DIR. "binaries_ee" and "image_ee", when present, are the EE edition: the same shape,
each binary naming "edition": "ee" (a free one may name "free" or nothing).
"""
import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path

BASE = "https://dl.termenbox.dev"
MIRROR = "https://github.com/termenbox/termenbox/releases/download"
ARCHES = ("x86_64", "aarch64")
NOTICES = ("tmux-COPYING", "tmux-libevent-LICENSE", "tmux-ncurses-COPYING")
TOP = {"version", "channel", "freeze", "issued_at", "notes", "binaries", "tmux", "tmux_notices", "image", "binaries_ee", "image_ee"}
REQUIRED = {"version", "channel", "freeze", "issued_at", "notes", "binaries"}
TMUX = {"tmux", "tmux_notices"}  # a release that ships no tmux lists neither; one that ships it lists both


def fail(message):
    sys.exit(f"manifest refused: {message}")


def check_file(entry, name, base, mirror, assets, edition=None):
    keys = {"url", "sha256", "mirror_url"}
    if edition and isinstance(entry, dict) and "edition" in entry:
        keys.add("edition")
    if not isinstance(entry, dict) or set(entry) != keys:
        fail(f"{name} must hold exactly url, mirror_url and sha256")
    if edition == "ee" and entry.get("edition") != "ee":
        fail(f"{name} must name the edition ee")
    if edition == "free" and entry.get("edition", "free") != "free":
        fail(f"{name} must name the edition free or none")
    if entry["url"] != f"{base}/{name}":
        fail(f"{name} has the address {entry['url']!r}")
    if entry["mirror_url"] != f"{mirror}/{name}":
        fail(f"{name} has the mirror address {entry['mirror_url']!r}")
    path = assets / name
    if not path.is_file():
        fail(f"{name} is not among the built files")
    if entry["sha256"] != hashlib.sha256(path.read_bytes()).hexdigest():
        fail(f"{name} does not match its hash")


def check(manifest, assets, version, channel, tag, now=None):
    if not isinstance(manifest, dict):
        fail("not an object")
    extra, missing = set(manifest) - TOP, REQUIRED - set(manifest)
    if extra or missing:
        fail(f"unexpected keys {sorted(extra)}, missing keys {sorted(missing)}")
    if len(TMUX & set(manifest)) == 1:
        fail("tmux and tmux_notices are listed together or not at all")
    if manifest["version"] != version or manifest["channel"] != channel:
        fail("version or channel is not the one of this run")
    if manifest["freeze"] is not False:
        fail("a release is not a freeze")
    issued = manifest["issued_at"]
    if not isinstance(issued, int) or isinstance(issued, bool) or abs(issued - (now or time.time())) > 86400:
        fail("issued_at is not a time within a day of now")
    if not isinstance(manifest["notes"], str):
        fail("notes is not text")
    base = f"{BASE}/{channel}/{version}"
    mirror = f"{MIRROR}/{tag}"
    groups = [("binaries", {a: f"termenbox-server-{a}-linux" for a in ARCHES}, "free")]
    if "tmux" in manifest:
        groups += [("tmux", {a: f"tmux-{a}-linux" for a in ARCHES}, None), ("tmux_notices", {n: n for n in NOTICES}, None)]
    if "binaries_ee" in manifest:
        groups.append(("binaries_ee", {a: f"termenbox-server-ee-{a}-linux" for a in ARCHES}, "ee"))
    for group, files, edition in groups:
        section = manifest[group]
        if not isinstance(section, dict) or set(section) != set(files):
            fail(f"{group} must list exactly {sorted(files)}")
        for key, name in files.items():
            check_file(section[key], name, base, mirror, assets, edition)
    for key in ("image", "image_ee"):
        if key in manifest:
            image = manifest[key]
            if not isinstance(image, dict) or set(image) != set(ARCHES) or not all(isinstance(d, str) and re.fullmatch(r"sha256:[0-9a-f]{64}", d) for d in image.values()):
                fail(f"{key} must hold one sha256 digest per architecture")


def main(argv):
    tag = argv[5] if len(argv) == 6 else os.environ.get("TAG")
    if len(argv) not in (5, 6) or not tag:
        sys.exit(__doc__)
    manifest = json.loads(Path(argv[1]).read_text())
    check(manifest, Path(argv[2]), argv[3], argv[4], tag)
    print("manifest matches the built files")


if __name__ == "__main__":
    main(sys.argv)
