# Hangar Headlamp plugin image: ghcr.io/kalik1/hangar-headlamp-plugin:<version>
#
# A tiny image that only carries the built plugin folder at
#   /plugins/hangar-headlamp-plugin/ (main.js, package.json, ironrdp/)
# Headlamp's pod copies it into its plugins directory with an initContainer
# (see distribution/headlamp-values.yaml). The same image also works as an
# image volume.
#
# Build context: the repository root, with the plugin already built. CI
# passes the files of its plugin-build job; by hand, build IronRDP and the
# plugin first (third_party/ironrdp/README.md):
#   third_party/ironrdp/build.sh && (cd plugin && npm ci && npm run build)
#   podman build -f Containerfile --build-arg PLUGIN_VERSION=0.3.0 \
#     -t ghcr.io/kalik1/hangar-headlamp-plugin:0.3.0 .
#
# The files are architecture independent and the image only copies them (no
# RUN): a multi-platform build needs no emulation.

ARG BASE_IMAGE=docker.io/library/busybox:1.37-musl

FROM ${BASE_IMAGE}
ARG PLUGIN_VERSION=dev
LABEL org.opencontainers.image.title="Hangar Headlamp plugin" \
      org.opencontainers.image.description="Virtualization console for KubeVirt and CDI, as a Headlamp plugin, copied into Headlamp's plugins directory by an initContainer" \
      org.opencontainers.image.source="https://github.com/kalik1/hangar" \
      org.opencontainers.image.licenses="GPL-3.0-only" \
      org.opencontainers.image.version="${PLUGIN_VERSION}" \
      io.hangar.headlamp-plugin.path="/plugins/hangar-headlamp-plugin"
# The plugin folder as `headlamp-plugin extract` lays it out: package.json and
# everything the build put in dist/.
COPY plugin/package.json plugin/dist/ /plugins/hangar-headlamp-plugin/
# Headlamp's uid/gid in its own image and chart (securityContext 100:101).
USER 100:101
CMD ["sh", "-c", "cp -R /plugins/hangar-headlamp-plugin/. /hangar-plugin/"]
