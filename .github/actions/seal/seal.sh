# bash seal.sh <out-dir>: seals $RUNNER_TEMP/quiet.log to the public key into <out-dir> and removes the plaintext. Used by the
# seal and finish actions. RESULTS=true adds the `results` marker.
set -eo pipefail
# The key comes from this action's own checkout (the ci repo), never from the workspace that holds the source.
pub="$(dirname "$0")/../../keys/log-seal.pub.pem"
f="$RUNNER_TEMP/quiet.log"; [ -f "$f" ] || : > "$f"
d="$1"; rm -rf "$d"; mkdir -p "$d"
if openssl pkey -pubin -in "$pub" -noout 2>/dev/null; then
  k="$(openssl rand -hex 32)"
  printf '%s' "$k" | openssl pkeyutl -encrypt -pubin -inkey "$pub" -pkeyopt rsa_padding_mode:oaep -out "$d/key.enc" 2>/dev/null \
    && printf '%s' "$k" | openssl enc -aes-256-cbc -pbkdf2 -salt -pass stdin -in "$f" -out "$d/quiet.log.enc" 2>/dev/null \
    || rm -f "$d"/*
fi
[ -f "$d/key.enc" ] || echo "no seal key: this job's log is not kept"
# The marker is only a flag for the aggregating job; the log itself stays sealed (AES-CBC is not authenticated, which is fine:
# a tampered artifact can only fail to open or post scrubbed attacker text to the private repo).
if [ "$RESULTS" = true ] && [ -f "$d/key.enc" ]; then : > "$d/results"; fi
rm -f "$f"
