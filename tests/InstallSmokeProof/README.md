# Quickstart image proof

The Quickstart install workflow builds the backend, frontend and artifact renderer
from its checkout, tags them with the seven-character workflow SHA, and places a
Docker archive in k3s's startup import directory before running the published
installer. Its identity step prints deployment image references and pod image IDs.
Backend and frontend deployments are required; the renderer is disabled by default,
but its image is available if chart changes enable it. The existing smoke and upgrade-in-place checks then exercise that checkout.

The images are selected the way a released chart selects them (#491): `image.tag` stays at its
empty default and `prepare-images.sh` sets the local chart's `appVersion` to the commit tag.
`verify-images.sh <tag>` then checks the deployments, every running pod's project image and the
runtime images in the backend configuration. After the upgrade-in-place,
`upgrade-images.sh` adds the same images under `<sha>-next` inside k3s and moves `appVersion`
to it, as the next release would; the installer runs again and `verify-images.sh` must find
every image moved.

The container workflow publishes SHA tags on pushes, but its PR builds are
cache-only. Building locally was chosen over polling for PR tags that never appear
or falling back to latest, which would hide backend startup regressions. This also
avoids package-write credentials for fork PRs. Build errors fail the job; they do
not silently test another commit. Provider runtime and browser images are not
started by the quickstart smoke and are outside this proof.

For a negative control, dispatch this workflow on the branch with
`inject_startup_failure=true`. It replaces the built backend's entrypoint with an exit of
1. The actual installer must fail its Helm readiness wait; diagnostics must show
`deliberate-startup-failure`. This dispatch is intentionally red. Dispatch again
with the default false for the healthy install and upgrade proof.

## Docker Hub

PostgreSQL, Garage and the images of k3s itself come from Docker Hub, which limits pulls without a sign-in
by address. Hosted runners share their addresses, and one run on main failed with `429 Too Many Requests` for
PostgreSQL, reported only as "agenthub-backend not ready" (#1157). `image-source.sh` therefore gives k3s a
`registries.yaml` with a pull-through mirror. When the mirror does not have an image, k3s asks Docker Hub after all.
If a pull fails anyway, `pull-errors.sh` names the image and the registry's answer before the other diagnostics.

Rejected: a Docker Hub account, because pull requests from forks get no secrets; loading the images with `docker pull`
before the installation, because that asks the same Docker Hub from the same address; the mirror as the default in the
chart or the installer, because it would decide for every installation whom it asks for images.

Two proofs, as `docker_hub` of a manual run:

- `blocked`: Docker Hub cannot be reached from the runner. The run must be green, so every image came from the mirror.
- `refused`: Docker Hub is blocked and the mirror answers 429 for PostgreSQL. The run is red on purpose, and the step
  "Image pulls that failed" must name `postgres:16-alpine` and the 429.

Nightly runs use main's checkout; PR runs use the tested merge SHA, matching the
container workflow's application version convention.

Builds read the same per-component amd64 cache scopes as build-images.yml through
the build action. They load locally and never publish images or use registry credentials.
