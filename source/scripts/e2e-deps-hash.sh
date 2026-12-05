#!/bin/sh
# Computes a 16-char hash of the e2e image inputs (package.json,
# package-lock.json, and the Dockerfile). Used to decide whether
# the epiq-e2e Docker image needs rebuilding.

set -u

for f in package.json package-lock.json source/test/e2e/Dockerfile; do
	if [ ! -f "$f" ]; then
		echo "e2e-deps-hash: missing $f" >&2
		exit 1
	fi
done

hash=$(cat package.json package-lock.json source/test/e2e/Dockerfile |
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum | cut -c1-16
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 | cut -c1-16
	else
		echo "e2e-deps-hash: no sha256 tool found" >&2
		exit 1
	fi
)

if [ -z "$hash" ]; then
	echo "e2e-deps-hash: empty hash" >&2
	exit 1
fi

echo "$hash"
