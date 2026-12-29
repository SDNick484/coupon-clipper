#!/bin/sh
# Build one release for ha-deploy's release mode (deploy/app.toml names this as `build`).
#
# ha-deploy runs it as an unprivileged build user, in a read-only export of the commit (no .git),
# with only PATH, HOME, HADEPLOY_OUT, and HADEPLOY_SHA set. Everything the server needs to run goes
# into $HADEPLOY_OUT, which ha-deploy then installs as /opt/coupon-clipper/releases/<sha> and
# stamps with COMMIT (what /healthz reports). The output is the venv and nothing else: this script
# must not write COMMIT or .ha-deploy, and no link may leave the tree.
#
# The release runs from a different path than it was built in:
#   - `venv --copies`: a default venv links bin/python3 to /usr/bin/python3, which leaves the tree.
#   - the init script starts `venv/bin/python -m waitress`, never a console script: the first line
#     of one is the interpreter's build-time path.
# It starts nothing, so nothing outlives it.
set -eu
: "${HADEPLOY_OUT:?run by ha-deploy, or set HADEPLOY_OUT to an empty directory}"

# The same pin as deploy/setup-coupon-clipper.sh (server/tests/test_release.py compares them).
WAITRESS_SPEC="waitress>=3,<4"

# setuptools writes build/ and *.egg-info beside the sources, and the export is read-only: build
# from a copy.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R server "$work/server"
chmod -R u+w "$work/server"

python3 -m venv --copies "$HADEPLOY_OUT/venv"
"$HADEPLOY_OUT/venv/bin/python" -m pip install --quiet --disable-pip-version-check --no-cache-dir \
	"$WAITRESS_SPEC" "$work/server"
