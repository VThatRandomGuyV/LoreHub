#!/bin/sh
# Backup of the host's configuration and keys (docs/operations.md, "Lore server backup and
# restore"): the Lore server's configuration and TLS key, the token issuer's private key, and
# LoreHub's configuration and tokens. Run as root: most of these files are readable by their
# owner alone. The Lore store itself is backed up separately (a snapshot taken with the server
# stopped); the LoreHub job and report stores by backup.sh.
#
#   scripts/ops/config-backup.sh <destination directory> <absolute path>...
#
# For example (the documented layout; adjust to yours):
#   scripts/ops/config-backup.sh /mnt/backup/config /etc/lorehub /etc/lorehub-runner \
#     /etc/lore-issuer /etc/lore/config /etc/systemd/system/lorehub-api.service ...
#
# Writes <destination>/config-<UTC time>/ (0700) with config.tar (owners and modes kept,
# numeric ids) and SHA256SUMS. The archive holds private keys and tokens: keep the destination
# root-only, and off this host if it is to survive the host's loss.
#
# Check a backup against the live files without changing anything:
#   tar -C / --numeric-owner --compare -f <backup>/config.tar
# Restore (root, services stopped; overwrites the listed files):
#   (cd <backup> && sha256sum -c SHA256SUMS) && tar -C / --numeric-owner -xpf <backup>/config.tar
set -eu
dest=${1:?usage: config-backup.sh <destination directory> <absolute path>...}
shift
[ "$#" -gt 0 ] || { echo "config-backup: name at least one absolute path to back up" >&2; exit 2; }
for p in "$@"; do
  case $p in
    /*) ;;
    *) echo "config-backup: absolute paths only: $p" >&2; exit 2 ;;
  esac
  [ -e "$p" ] || { echo "config-backup: missing: $p" >&2; exit 1; }
done
# The archive's member names are relative to /, so a restore is tar -C /.
for p in "$@"; do
  shift
  set -- "$@" "${p#/}"
done

umask 077
out="$dest/config-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$dest"
mkdir "$out"
tar -C / --numeric-owner -cpf "$out/config.tar" -- "$@"
(cd "$out" && sha256sum config.tar > SHA256SUMS)
echo "config backup: $out"
