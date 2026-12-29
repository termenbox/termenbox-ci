#!/usr/bin/env python3
"""Open the sealed logs of one finished run and keep them as clear text in the private logs repo.

Used by .github/workflows/log-collect.yaml. Reads from the environment: RUN_ID and SOURCE_REPO (the finished run),
GH_TOKEN (reads that run's artifacts), LOGS_TOKEN (contents write on the logs repo), LOG_OPEN_KEY (the private half of
the log seal) and RUNNER_TEMP. Each `<name>-log-sealed` artifact becomes `<name>.log`, scrubbed, attached to the release
`run-<id>`; releases older than KEEP_DAYS are deleted.

The artifacts are untrusted input: two members are read by their exact names, with bounded sizes, nothing is extracted by
path or executed, and the asset name is rebuilt from a restricted alphabet. This runs in a public repo, so it prints only
fixed messages and counts: never log text, the key, or what a command wrote.
"""
import datetime
import json
import os
import re
import subprocess
import sys
import tempfile
import zipfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ci_failure import scrub  # noqa: E402

LOGS_REPO = "termenbox/termenbox-ci-logs"
SUFFIX = "-log-sealed"
KEEP_DAYS = 14
MAX_ARTIFACTS = 200
MAX_ZIP_BYTES = 64 * 1024 * 1024
MAX_KEY_BYTES = 4096
MAX_LOG_BYTES = 20 * 1024 * 1024  # a longer log keeps its end
CUT = "[...cut...]\n"


class Failed(Exception):
    """Its message is printed: it must be fixed text."""


def run(what, args, token=None, stdin=None, stdout=subprocess.PIPE):
    env = dict(os.environ)
    env.pop("LOG_OPEN_KEY", None)
    env.pop("LOGS_TOKEN", None)
    if token:
        env["GH_TOKEN"] = token
    r = subprocess.run(args, env=env, input=stdin, stdout=stdout, stderr=subprocess.DEVNULL)
    if r.returncode != 0:
        raise Failed(what + " failed")
    return r.stdout


def gh_lines(what, path, jq, token):
    out = run(what, ["gh", "api", "--paginate", path, "--jq", jq], token)
    return [json.loads(line) for line in out.decode().splitlines() if line.strip()]


def artifacts(repo, run_id, token):
    """The newest sealed artifact of each name (a re-run uploads the same name again)."""
    found = {}
    jq = ".artifacts[] | {id, name, size_in_bytes, expired}"
    for a in gh_lines("listing the artifacts", f"repos/{repo}/actions/runs/{run_id}/artifacts?per_page=100", jq, token):
        if a["name"].endswith(SUFFIX) and (a["name"] not in found or a["id"] > found[a["name"]]["id"]):
            found[a["name"]] = a
    return sorted(found.values(), key=lambda a: a["name"])


def asset_name(artifact, taken):
    stem = re.sub(r"[^A-Za-z0-9._-]", "_", artifact[: -len(SUFFIX)]).lstrip(".-")[:100] or "job"
    name, n = f"{stem}.log", 1
    while name.lower() in taken:
        n += 1
        name = f"{stem}-{n}.log"
    taken.add(name.lower())
    return name


def member(archive, name, limit):
    with archive.open(name) as f:
        data = f.read(limit + 1)
    if len(data) > limit:
        raise Failed("a member is too large")
    return data


def open_sealed(artifact, repo, token, key_file, work):
    """The clear text of one artifact, as bytes, cut to its end."""
    if artifact["expired"] or artifact["size_in_bytes"] > MAX_ZIP_BYTES:
        raise Failed("an artifact is expired or too large")
    packed, sealed, plain = (os.path.join(work, n) for n in ("artifact.zip", "log.enc", "log"))
    with open(packed, "wb") as f:
        run("downloading an artifact", ["gh", "api", f"repos/{repo}/actions/artifacts/{int(artifact['id'])}/zip"], token, stdout=f)
    with zipfile.ZipFile(packed) as z:
        wrapped = member(z, "key.enc", MAX_KEY_BYTES)
        with open(sealed, "wb") as f:
            f.write(member(z, "quiet.log.enc", MAX_ZIP_BYTES))
    key = run("opening a key", ["openssl", "pkeyutl", "-decrypt", "-inkey", key_file, "-pkeyopt", "rsa_padding_mode:oaep"], stdin=wrapped)
    run("opening a log", ["openssl", "enc", "-d", "-aes-256-cbc", "-pbkdf2", "-pass", "stdin", "-in", sealed, "-out", plain], stdin=key)
    limit = int(os.environ.get("MAX_LOG_BYTES") or MAX_LOG_BYTES)
    with open(plain, "rb") as f:
        size = f.seek(0, os.SEEK_END)
        f.seek(max(0, size - limit))
        data = f.read()
    return CUT.encode() + data if size > limit else data


def write_logs(found, repo, token, work):
    """(paths of the clear logs, how many artifacts could not be read)."""
    key_file = os.path.join(work, "open.key")
    with open(os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
        f.write(os.environ["LOG_OPEN_KEY"].rstrip("\n") + "\n")
    secrets = {k: os.environ.get(k, "") for k in ("LOG_OPEN_KEY", "LOGS_TOKEN", "GH_TOKEN")}
    out = os.path.join(work, "out")
    os.mkdir(out)
    paths, taken, bad = [], set(), max(0, len(found) - MAX_ARTIFACTS)
    for a in found[:MAX_ARTIFACTS]:
        try:
            text = scrub(open_sealed(a, repo, token, key_file, work).decode("utf-8", "replace"), secrets)
        except Exception:  # one bad artifact must not lose the others
            bad += 1
            continue
        path = os.path.join(out, asset_name(a["name"], taken))
        with open(path, "w", encoding="utf-8") as f:
            f.write(text or "(empty log)\n")  # GitHub refuses an empty asset
        paths.append(path)
    os.remove(key_file)
    return paths, bad


def publish(paths, repo, run_id, token):
    if run("reading the logs repo", ["gh", "api", f"repos/{LOGS_REPO}", "--jq", ".private"], token).strip() != b"true":
        raise Failed("the logs repo is not private: nothing is uploaded")
    tag = f"run-{run_id}"
    exists = subprocess.run(["gh", "release", "view", tag, "-R", LOGS_REPO], env={**os.environ, "GH_TOKEN": token},
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
    if exists:
        run("uploading the logs", ["gh", "release", "upload", tag, *paths, "-R", LOGS_REPO, "--clobber"], token)
        run("publishing the release", ["gh", "release", "edit", tag, "-R", LOGS_REPO, "--draft=false"], token)
    else:
        notes = f"https://github.com/{repo}/actions/runs/{run_id}"
        run("creating the release", ["gh", "release", "create", tag, *paths, "-R", LOGS_REPO, "--title", tag, "--notes", notes], token)


def age_stamp(release):
    """When the logs were kept. Not `created_at` of the release: that is the date of the commit its tag points at."""
    return release.get("published_at") or max((a["created_at"] for a in release.get("assets") or []), default=None)


def prune(token):
    cutoff = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=KEEP_DAYS)
    jq = ".[] | {tag_name, published_at, assets: [.assets[] | {created_at}]}"
    for r in gh_lines("listing the releases", f"repos/{LOGS_REPO}/releases?per_page=100", jq, token):
        stamp = age_stamp(r)
        if not re.fullmatch(r"run-\d+", r["tag_name"]) or not stamp:
            continue
        if datetime.datetime.fromisoformat(stamp.replace("Z", "+00:00")) < cutoff:
            try:
                run("deleting a release", ["gh", "release", "delete", r["tag_name"], "-R", LOGS_REPO, "--yes", "--cleanup-tag"], token)
            except Failed:  # another collector may have deleted it; the next run tries again
                print("log_collect: an old release was not deleted")


def main():
    repo, run_id = os.environ["SOURCE_REPO"], os.environ["RUN_ID"]
    token, logs_token = os.environ["GH_TOKEN"], os.environ["LOGS_TOKEN"]
    if not run_id.isdigit() or not logs_token:
        raise Failed("bad input")
    found = artifacts(repo, run_id, token)
    bad = 0
    if found:
        if not os.environ.get("LOG_OPEN_KEY"):
            raise Failed("there is no open key")
        with tempfile.TemporaryDirectory(dir=os.environ.get("RUNNER_TEMP")) as work:
            paths, bad = write_logs(found, repo, token, work)
            if paths:
                publish(paths, repo, run_id, logs_token)
            print(f"log_collect: {len(paths)} log(s) kept")
    else:
        print("log_collect: no sealed log in this run")
    prune(logs_token)
    if bad:
        raise Failed(f"{bad} artifact(s) could not be read")


if __name__ == "__main__":
    try:
        main()
    except Failed as e:
        print(f"log_collect: {e}", file=sys.stderr)
        sys.exit(1)
    except Exception:  # never a traceback: it could carry log text
        print("log_collect: failed", file=sys.stderr)
        sys.exit(1)
