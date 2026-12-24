#!/usr/bin/env bash
# Prints where a CI job takes a Docker Hub image from: Google's public mirror of Docker Hub when the mirror has the
# pinned digest, otherwise Docker Hub itself. Docker Hub can refuse GitHub's runners, and the mirror does not promise
# to keep an image. The answer is the image it was given, with or without the mirror in front: the name and the digest
# never change, so both places serve the same content.
# Usage: bash scripts/ci-image.sh owner/name[:tag]@sha256:<64 hex digits>
set -euo pipefail

mirror=mirror.gcr.io
image="${1:-}"
if [[ ! "$image" =~ ^[a-z0-9_-]+/[a-z0-9._-]+(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$ ]]; then
  echo "ci-image: not a Docker Hub image pinned by digest: $image" >&2
  exit 2
fi
name="${image%%@*}"
name="${name%%:*}"
digest="${image##*@}"
accept='Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'

# No sign-in and no key: the mirror answers anyone. curl tries again after a timeout or a server error, not after "not found".
if curl -fsS -o /dev/null --max-time 20 --retry 2 --retry-delay 2 -H "$accept" "https://$mirror/v2/$name/manifests/$digest"; then
  echo "ci-image: $name from $mirror" >&2
  echo "$mirror/$image"
else
  echo "ci-image: $mirror did not give $name@$digest, so it comes from Docker Hub" >&2
  echo "$image"
fi
