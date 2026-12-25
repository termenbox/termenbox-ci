#!/usr/bin/env python3
"""Tests for make_manifest.py: URLs come from the channel and the version, the tag only names the mirror copy."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("make_manifest.py")
NOTICES = ("tmux-COPYING", "tmux-libevent-LICENSE", "tmux-ncurses-COPYING")


def build(*args, image=None, image_ee=None, ee=()):
    with tempfile.TemporaryDirectory() as tmp:
        assets = Path(tmp)
        if image is not None:
            (assets / "image.json").write_text(json.dumps(image))
            args = (*args, "--image-digests", str(assets / "image.json"))
        if image_ee is not None:
            (assets / "image-ee.json").write_text(json.dumps(image_ee))
            args = (*args, "--image-digests-ee", str(assets / "image-ee.json"))
        for arch in ee:
            (assets / f"termenbox-server-ee-{arch}-linux").write_bytes(b"ee " + arch.encode())
        for arch in ("x86_64", "aarch64"):
            (assets / f"termenbox-server-{arch}-linux").write_bytes(b"server " + arch.encode())
            (assets / f"tmux-{arch}-linux").write_bytes(b"tmux " + arch.encode())
        for name in NOTICES:
            (assets / name).write_text(name)
        out = assets / "manifest.json"
        run = subprocess.run([sys.executable, str(SCRIPT), *args[:1], str(assets), str(out), *args[1:]], capture_output=True, text=True)
        return run, (json.loads(out.read_text()) if run.returncode == 0 else None)


class MakeManifest(unittest.TestCase):
    def test_a_plain_release_is_stable_and_downloads_from_the_project_host(self):
        run, m = build("1.2.3")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual((m["version"], m["channel"]), ("1.2.3", "stable"))
        self.assertEqual(m["binaries"]["x86_64"]["url"], "https://dl.termenbox.dev/stable/1.2.3/termenbox-server-x86_64-linux")

    def test_the_tag_does_not_change_the_address_and_the_version_stays_semver(self):
        run, m = build("0.1.36-nightly.20261022", "--channel", "nightly", "--tag", "v2026.10.22-nightly")
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual((m["version"], m["channel"]), ("0.1.36-nightly.20261022", "nightly"))
        for entry in (*m["binaries"].values(), *m["tmux"].values(), *m["tmux_notices"].values()):
            self.assertTrue(entry["url"].startswith("https://dl.termenbox.dev/nightly/0.1.36-nightly.20261022/"), entry["url"])
            self.assertNotIn("v2026.10.22-nightly", entry["url"])
            self.assertEqual(entry["mirror_url"], "https://github.com/termenbox/termenbox/releases/download/v2026.10.22-nightly/" + entry["url"].rsplit("/", 1)[1])

    def test_a_base_url_replaces_the_download_address_for_test_releases(self):
        run, m = build("9.0.1", "--base-url", "file:///release2/")
        self.assertEqual(run.returncode, 0, run.stderr)
        for entry in (*m["binaries"].values(), *m["tmux"].values(), *m["tmux_notices"].values()):
            self.assertTrue(entry["url"].startswith("file:///release2/"), entry["url"])
            self.assertNotIn("mirror_url", entry)
        self.assertEqual(m["binaries"]["x86_64"]["url"], "file:///release2/termenbox-server-x86_64-linux")

    def test_prereleases_validate_and_junk_is_refused(self):
        self.assertEqual(build("0.1.36-beta.2", "--channel", "beta")[0].returncode, 0)
        for bad in ("1.2", "v1.2.3", "01.2.3", "1.2.3-", "one"):
            self.assertNotEqual(build(bad)[0].returncode, 0, bad)
        self.assertNotEqual(build("1.2.3", "--channel", "gold")[0].returncode, 0)

    def test_image_digests_are_signed_in_and_only_well_formed_ones(self):
        good = {"x86_64": "sha256:" + "a" * 64, "aarch64": "sha256:" + "b" * 64}
        run, m = build("1.2.3", image=good)
        self.assertEqual((run.returncode, m["image"]), (0, good))
        self.assertNotIn("image", build("1.2.3")[1])
        for bad in ({"x86_64": good["x86_64"]}, {**good, "aarch64": "latest"}, {**good, "riscv": good["x86_64"]}):
            self.assertNotEqual(build("1.2.3", image=bad)[0].returncode, 0, bad)

    def test_ee_assets_go_under_binaries_ee_with_their_edition_and_free_ones_stay_as_they_were(self):
        run, m = build("1.2.3", ee=("x86_64", "aarch64"))
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(sorted(m["binaries_ee"]), ["aarch64", "x86_64"])
        for arch, e in m["binaries_ee"].items():
            self.assertEqual(e["edition"], "ee")
            self.assertEqual(e["url"], f"https://dl.termenbox.dev/stable/1.2.3/termenbox-server-ee-{arch}-linux")
        for e in m["binaries"].values():
            self.assertEqual(set(e), {"url", "mirror_url", "sha256"})
        self.assertNotIn("binaries_ee", build("1.2.3")[1])

    def test_an_ee_edition_with_one_architecture_is_refused(self):
        self.assertNotEqual(build("1.2.3", ee=("x86_64",))[0].returncode, 0)

    def test_ee_image_digests_are_signed_in_as_image_ee(self):
        good = {"x86_64": "sha256:" + "c" * 64, "aarch64": "sha256:" + "d" * 64}
        run, m = build("1.2.3", ee=("x86_64", "aarch64"), image_ee=good)
        self.assertEqual((run.returncode, m["image_ee"]), (0, good))
        self.assertNotIn("image_ee", build("1.2.3", ee=("x86_64", "aarch64"))[1])
        self.assertNotEqual(build("1.2.3", ee=("x86_64", "aarch64"), image_ee={"x86_64": good["x86_64"]})[0].returncode, 0)


if __name__ == "__main__":
    unittest.main()
