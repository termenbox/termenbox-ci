import copy
import hashlib
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import check_manifest  # noqa: E402

V, C = "1.2.3-beta.1", "beta"
BASE = f"https://dl.termenbox.dev/{C}/{V}"
TAG = f"v{V}"
MIRROR = f"https://github.com/termenbox/termenbox/releases/download/{TAG}"
NAMES = [f"termenbox-server-{a}-linux" for a in ("x86_64", "aarch64")] + [f"tmux-{a}-linux" for a in ("x86_64", "aarch64")] + list(check_manifest.NOTICES)


def build(assets):
    def entry(name):
        data = name.encode()
        (assets / name).write_bytes(data)
        return {"url": f"{BASE}/{name}", "mirror_url": f"{MIRROR}/{name}", "sha256": hashlib.sha256(data).hexdigest()}
    return {
        "version": V, "channel": C, "freeze": False, "issued_at": int(time.time()), "notes": "",
        "binaries": {a: entry(f"termenbox-server-{a}-linux") for a in ("x86_64", "aarch64")},
        "tmux": {a: entry(f"tmux-{a}-linux") for a in ("x86_64", "aarch64")},
        "tmux_notices": {n: entry(n) for n in check_manifest.NOTICES},
    }


def add_ee(m, assets):
    for a in ("x86_64", "aarch64"):
        name = f"termenbox-server-ee-{a}-linux"
        (assets / name).write_bytes(name.encode())
    m["binaries_ee"] = {a: {"url": f"{BASE}/termenbox-server-ee-{a}-linux", "mirror_url": f"{MIRROR}/termenbox-server-ee-{a}-linux", "sha256": hashlib.sha256(f"termenbox-server-ee-{a}-linux".encode()).hexdigest(), "edition": "ee"} for a in ("x86_64", "aarch64")}
    m["image_ee"] = {a: "sha256:" + "e" * 64 for a in ("x86_64", "aarch64")}


class CheckManifest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.assets = Path(self.dir.name)
        self.m = build(self.assets)

    def tearDown(self):
        self.dir.cleanup()

    def refused(self, m, version=V, channel=C, because=None):
        with self.assertRaises(SystemExit) as raised:
            check_manifest.check(m, self.assets, version, channel, TAG)
        self.assertIn("manifest refused", str(raised.exception))
        if because:
            self.assertIn(because, str(raised.exception))

    def test_the_manifest_of_the_built_files_passes(self):
        check_manifest.check(self.m, self.assets, V, C, TAG)
        self.m["image"] = {a: "sha256:" + "a" * 64 for a in ("x86_64", "aarch64")}
        check_manifest.check(self.m, self.assets, V, C, TAG)

    def test_a_manifest_that_ships_no_tmux_passes(self):
        del self.m["tmux"], self.m["tmux_notices"]
        check_manifest.check(self.m, self.assets, V, C, TAG)

    def test_tmux_without_its_notices_or_the_reverse_is_refused(self):
        for key in ("tmux", "tmux_notices"):
            m = copy.deepcopy(self.m)
            del m[key]
            self.refused(m, because="together or not at all")

    def test_another_version_or_channel_is_refused(self):
        self.refused(self.m, version="1.2.3")
        self.refused(self.m, channel="stable")

    def test_a_changed_file_or_hash_is_refused(self):
        (self.assets / "tmux-x86_64-linux").write_bytes(b"other")
        self.refused(self.m)

    def test_an_address_off_the_download_path_is_refused(self):
        self.m["binaries"]["x86_64"]["url"] = "https://example.com/termenbox-server-x86_64-linux"
        self.refused(self.m)

    def test_a_missing_or_foreign_mirror_address_is_refused(self):
        for mutate, because in (
            (lambda m: m["binaries"]["x86_64"].pop("mirror_url"), "must hold exactly"),
            (lambda m: m["binaries"]["x86_64"].update(mirror_url=f"{BASE}/termenbox-server-x86_64-linux"), "mirror address"),
            (lambda m: m["binaries"]["x86_64"].update(mirror_url=m["binaries"]["x86_64"]["mirror_url"].replace(TAG, "v0.0.1")), "mirror address"),
        ):
            m = copy.deepcopy(self.m)
            mutate(m)
            self.refused(m, because=because)

    def test_an_extra_key_or_entry_is_refused(self):
        for mutate in (lambda m: m.update(run="x"), lambda m: m["binaries"].update(riscv=m["binaries"]["x86_64"]), lambda m: m["tmux"]["x86_64"].update(extra=1)):
            m = copy.deepcopy(self.m)
            mutate(m)
            self.refused(m)

    def test_a_freeze_a_stale_time_or_a_bad_image_is_refused(self):
        for mutate in (lambda m: m.update(freeze=True), lambda m: m.update(issued_at=1), lambda m: m.update(issued_at=True), lambda m: m.update(image={"x86_64": "latest"})):
            m = copy.deepcopy(self.m)
            mutate(m)
            self.refused(m)

    def test_the_command_line_exits_non_zero_on_a_refusal(self):
        import json
        path = self.assets / "m.json"
        path.write_text(json.dumps(self.m))
        script = str(Path(__file__).parent / "check_manifest.py")
        ok = subprocess.run([sys.executable, script, str(path), str(self.assets), V, C, TAG], capture_output=True)
        self.assertEqual(ok.returncode, 0)
        bad = subprocess.run([sys.executable, script, str(path), str(self.assets), V, "stable", TAG], capture_output=True)
        self.assertNotEqual(bad.returncode, 0)
        args = [sys.executable, script, str(path), str(self.assets), V, C]
        self.assertEqual(subprocess.run(args, capture_output=True, env={"TAG": TAG}).returncode, 0)
        self.assertNotEqual(subprocess.run(args, capture_output=True, env={}).returncode, 0)

    def test_an_ee_edition_of_the_built_files_passes(self):
        add_ee(self.m, self.assets)
        check_manifest.check(self.m, self.assets, V, C, TAG)

    def test_an_ee_entry_must_name_ee_and_a_free_one_may_only_name_free(self):
        add_ee(self.m, self.assets)
        for mutate, because in (
            (lambda m: m["binaries_ee"]["x86_64"].pop("edition"), "must name the edition ee"),
            (lambda m: m["binaries_ee"]["x86_64"].update(edition="free"), "must name the edition ee"),
            (lambda m: m["binaries"]["x86_64"].update(edition="ee"), "must name the edition free or none"),
            (lambda m: m["binaries"]["x86_64"].update(edition="gold"), "must name the edition free or none"),
        ):
            m = copy.deepcopy(self.m)
            mutate(m)
            self.refused(m, because=because)
        self.m["binaries"]["x86_64"]["edition"] = "free"
        check_manifest.check(self.m, self.assets, V, C, TAG)

    def test_a_partial_or_malformed_ee_edition_is_refused(self):
        add_ee(self.m, self.assets)
        for mutate, because in (
            (lambda m: m["binaries_ee"].pop("aarch64"), "binaries_ee must list exactly"),
            (lambda m: m["binaries_ee"]["x86_64"].update(sha256="0" * 64), "does not match its hash"),
            (lambda m: m["image_ee"].update(x86_64="latest"), "image_ee must hold one sha256 digest"),
        ):
            m = copy.deepcopy(self.m)
            mutate(m)
            self.refused(m, because=because)

    def test_an_ee_asset_that_is_not_among_the_built_files_is_refused(self):
        add_ee(self.m, self.assets)
        (self.assets / "termenbox-server-ee-x86_64-linux").unlink()
        self.refused(self.m, because="is not among the built files")


if __name__ == "__main__":
    unittest.main()
