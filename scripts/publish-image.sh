#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "${script_dir}/.." && pwd)

image_repository=${IMAGE_REPOSITORY:-jerrinot/questdb-markout-demo}
platforms=${PLATFORMS:-linux/amd64,linux/arm64}
questdb_image=${QUESTDB_IMAGE:-questdb/questdb:nightly}
buildx_builder=${BUILDX_BUILDER:-}
progress=${PROGRESS:-auto}

usage() {
    cat <<EOF
Usage: $(basename "$0") [TAG ...]

Build and push the all-in-one image for every platform in PLATFORMS.
When no tag is supplied, the script publishes "latest".

Environment variables:
  IMAGE_REPOSITORY  Target repository (default: jerrinot/questdb-markout-demo)
  PLATFORMS         Comma-separated platforms (default: linux/amd64,linux/arm64)
  QUESTDB_IMAGE     QuestDB base image (default: questdb/questdb:nightly)
  BUILDX_BUILDER    Optional Buildx builder name
  PROGRESS          Buildx progress format (default: auto)

Examples:
  $(basename "$0") latest nightly
  IMAGE_REPOSITORY=acme/demo $(basename "$0") v1.0.0 latest
EOF
}

if [[ ${1:-} == "-h" || ${1:-} == "--help" ]]; then
    usage
    exit 0
fi

if (( $# == 0 )); then
    set -- latest
fi

command -v docker >/dev/null || {
    echo "docker is required" >&2
    exit 1
}
docker buildx version >/dev/null

declare -a tags=()
declare -a tag_args=()
declare -A seen_tags=()
for tag in "$@"; do
    if [[ ! ${tag} =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]]; then
        echo "invalid image tag: ${tag}" >&2
        exit 2
    fi
    if [[ -n ${seen_tags[${tag}]:-} ]]; then
        continue
    fi
    seen_tags["${tag}"]=1
    tags+=("${tag}")
    tag_args+=(--tag "${image_repository}:${tag}")
done

declare -a builder_args=()
if [[ -n ${buildx_builder} ]]; then
    builder_args+=(--builder "${buildx_builder}")
    builder_info=$(docker buildx inspect "${buildx_builder}" --bootstrap)
else
    builder_info=$(docker buildx inspect --bootstrap)
fi

IFS=',' read -r -a requested_platforms <<<"${platforms}"
for platform in "${requested_platforms[@]}"; do
    if [[ ${builder_info} != *"${platform}"* ]]; then
        echo "the selected Buildx builder does not advertise ${platform}" >&2
        echo "install emulation or select a builder with BUILDX_BUILDER" >&2
        exit 1
    fi
done

echo "Publishing ${image_repository}"
echo "  tags:      ${tags[*]}"
echo "  platforms: ${platforms}"
echo "  QuestDB:   ${questdb_image}"

docker buildx build \
    "${builder_args[@]}" \
    --pull \
    --platform "${platforms}" \
    --file "${repo_root}/Dockerfile.all-in-one" \
    --build-arg "QUESTDB_IMAGE=${questdb_image}" \
    --progress "${progress}" \
    "${tag_args[@]}" \
    --push \
    "${repo_root}"

for tag in "${tags[@]}"; do
    image="${image_repository}:${tag}"
    published=$(docker buildx imagetools inspect "${image}")
    for platform in "${requested_platforms[@]}"; do
        if [[ ${published} != *"Platform:    ${platform}"* ]]; then
            echo "${image} is missing published platform ${platform}" >&2
            exit 1
        fi
    done
    echo
    echo "Verified ${image} (${platforms})"
    echo "${published}"
done
