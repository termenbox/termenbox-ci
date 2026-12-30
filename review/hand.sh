#!/usr/bin/env bash
# Hands a file from one job to a later one through a public artifact, with a key pair: a random key encrypts
# the file, the public key encrypts that key. This gives secrecy, not authenticity: anyone with the public key can
# make such a pair, so never trust an opened file because it opened.
#   bash review/hand.sh seal <file> <dir> [pair]          writes <dir>/<name>.enc and <dir>/<name>.key.enc
#   bash review/hand.sh open <dir> <name> <out> [pair]    needs the private half; it is piped, never written
# The pair is `log` (the log seal's, private half in LOG_OPEN_KEY) or `digest` (the Dev digest's own, private half in
# DIGEST_OPEN_KEY: it opens that hand-over and nothing else).
set -euo pipefail
oaep=(-pkeyopt rsa_padding_mode:oaep)
case "$1" in seal) pair="${4:-log}" ;; *) pair="${5:-log}" ;; esac
case "$pair" in log) private=LOG_OPEN_KEY ;; digest) private=DIGEST_OPEN_KEY ;; *) echo "hand.sh: unknown pair"; exit 2 ;; esac
case "$1" in
  seal)
    n="$(basename "$2")"; k="$(openssl rand -hex 32)"
    mkdir -p "$3"
    printf '%s' "$k" | openssl pkeyutl -encrypt -pubin -inkey "$(dirname "$0")/../.github/keys/$pair-seal.pub.pem" "${oaep[@]}" -out "$3/$n.key.enc"
    printf '%s' "$k" | openssl enc -aes-256-cbc -pbkdf2 -salt -pass stdin -in "$2" -out "$3/$n.enc"
    ;;
  open)
    k="$(openssl pkeyutl -decrypt -inkey <(printf '%s\n' "${!private}") "${oaep[@]}" -in "$2/$3.key.enc")"
    printf '%s' "$k" | openssl enc -d -aes-256-cbc -pbkdf2 -pass stdin -in "$2/$3.enc" -out "$4"
    ;;
  *) echo "usage: hand.sh seal|open"; exit 2 ;;
esac
