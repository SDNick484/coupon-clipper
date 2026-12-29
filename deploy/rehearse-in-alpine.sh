#!/bin/sh
# Rehearse the installer inside a throwaway Alpine container, as root. Not for a real host.
#
#   docker run --rm -v "$PWD:/src:ro" alpine:3.22 sh /src/deploy/rehearse-in-alpine.sh
#
# Installs, edits the config the way an owner would, installs again, and checks that the
# second run kept every value, kept the data, and appended only the key that was missing.
# It checks the same for the MCP sidecar (coupon-clipper-mcp): its own user that cannot read the
# data, its venv, its own config file, and a start on a port other than the server's. Then it
# starts the server and the sidecar directly and asks both /healthz. Set REHEARSE_OPENRC=1 to
# also start them through OpenRC (needs a container that allows it).

set -eu

SRC=${SRC:-/src}
CONF=/etc/conf.d/coupon-clipper
DATA=/var/lib/coupon-clipper
MCP=coupon-clipper-mcp
MCP_CONF=/etc/conf.d/${MCP}
MCP_PREFIX=/opt/${MCP}
fail() {
	printf 'FAIL: %s\n' "$*" >&2
	exit 1
}
ok() { printf 'ok: %s\n' "$*"; }

sh "${SRC}/deploy/setup-coupon-clipper.sh" --no-start

id coupon-clipper >/dev/null || fail "user was not created"
[ -d "${DATA}" ] || fail "data dir missing"
[ -x /etc/init.d/coupon-clipper ] || fail "init script not installed"
[ -f "${DATA}/coupon-clipper.db" ] || fail "migrations did not create the database"
ok "first run created the user, data dir, init script, and database"

id "${MCP}" >/dev/null || fail "sidecar user was not created"
[ -x "/etc/init.d/${MCP}" ] || fail "sidecar init script not installed"
[ -f "${MCP_CONF}" ] || fail "sidecar config not written"
"${MCP_PREFIX}/venv/bin/python" -I -c 'import coupon_clipper_mcp, mcp, jwt, uvicorn' || fail "sidecar package or its dependencies are not importable"
if id -Gn "${MCP}" | tr ' ' '\n' | grep -qx coupon-clipper; then fail "sidecar user is in the server's group"; fi
if su -s /bin/sh -c "test -r '${DATA}' || test -x '${DATA}' || test -r '${DATA}/coupon-clipper.db'" "${MCP}"; then
	fail "the sidecar user can read the data directory"
fi
if su -s /bin/sh -c "cat '${DATA}/coupon-clipper.db' >/dev/null" "${MCP}" 2>/dev/null; then fail "the sidecar user can read the database"; fi
mcp_port_first=$(sed -n 's/^MCP_HTTP_PORT="\(.*\)"/\1/p' "${MCP_CONF}")
server_port_first=$(sed -n 's/^COUPON_CLIPPER_PORT="\(.*\)"/\1/p' "${CONF}")
case ${mcp_port_first} in *[!0-9]* | "") fail "sidecar port not set: '${mcp_port_first}'" ;; esac
[ "${mcp_port_first}" != "${server_port_first}" ] || fail "sidecar and server share port ${server_port_first}"
grep -q "^COUPON_CLIPPER_URL=\"http://127.0.0.1:${server_port_first}\"\$" "${MCP_CONF}" || fail "sidecar URL does not point at the server"
[ "$(stat -c '%a %U:%G' "${MCP_CONF}")" = "640 root:root" ] || fail "sidecar config is not 0640 root:root: $(stat -c '%a %U:%G' "${MCP_CONF}")"
if su -s /bin/sh -c "test -r '${MCP_CONF}'" "${MCP}"; then fail "the sidecar user can read its own config (OpenRC reads it as root)"; fi
ok "sidecar installed: own user without access to the data, own venv, config, and port ${mcp_port_first} (server ${server_port_first})"

# Owner edits: set values, drop one key, leave a sentinel in the data dir.
sed -i 's/^CF_ACCESS_AUD=.*/CF_ACCESS_AUD="example-aud"/' "${CONF}"
sed -i 's/^COUPON_CLIPPER_TRUSTED_NETWORKS=.*/COUPON_CLIPPER_TRUSTED_NETWORKS="127.0.0.0\/8,::1\/128,192.0.2.0\/24"/' "${CONF}"
port_before=$(sed -n 's/^COUPON_CLIPPER_PORT="\(.*\)"/\1/p' "${CONF}")
sed -i '/^COUPON_CLIPPER_THREADS=/d' "${CONF}"
echo keep >"${DATA}/sentinel"
db_before=$(sha256sum "${DATA}/coupon-clipper.db")

# The sidecar's owner edits: the Access settings that turn it on, and one key dropped.
sed -i 's/^MCP_PUBLIC_HOSTS=.*/MCP_PUBLIC_HOSTS="mcp.example.com"/' "${MCP_CONF}"
sed -i 's/^CF_ACCESS_TEAM_DOMAIN=.*/CF_ACCESS_TEAM_DOMAIN="example.cloudflareaccess.com"/' "${MCP_CONF}"
sed -i 's/^CF_ACCESS_AUD=.*/CF_ACCESS_AUD="example-mcp-aud"/' "${MCP_CONF}"
sed -i 's/^MCP_ALLOWED_EMAILS=.*/MCP_ALLOWED_EMAILS="user@example.com"/' "${MCP_CONF}"
sed -i '/^MCP_HTTP_PATH=/d' "${MCP_CONF}"

sh "${SRC}/deploy/setup-coupon-clipper.sh" --no-start

grep -q '^CF_ACCESS_AUD="example-aud"$' "${CONF}" || fail "AUD was overwritten"
grep -q '^COUPON_CLIPPER_TRUSTED_NETWORKS="127.0.0.0/8,::1/128,192.0.2.0/24"$' "${CONF}" || fail "trusted networks were overwritten"
grep -q "^COUPON_CLIPPER_PORT=\"${port_before}\"\$" "${CONF}" || fail "port changed"
grep -q '^COUPON_CLIPPER_THREADS="4"$' "${CONF}" || fail "the missing key was not appended"
[ "$(cat "${DATA}/sentinel")" = keep ] || fail "data dir contents changed"
[ "$(sha256sum "${DATA}/coupon-clipper.db")" = "${db_before}" ] || fail "an up-to-date database was changed"
ok "second run kept edited values, appended the missing key, and left the data alone"

grep -q '^MCP_PUBLIC_HOSTS="mcp.example.com"$' "${MCP_CONF}" || fail "sidecar public host was overwritten"
grep -q '^CF_ACCESS_TEAM_DOMAIN="example.cloudflareaccess.com"$' "${MCP_CONF}" || fail "sidecar team domain was overwritten"
grep -q '^CF_ACCESS_AUD="example-mcp-aud"$' "${MCP_CONF}" || fail "sidecar AUD was overwritten"
grep -q '^MCP_ALLOWED_EMAILS="user@example.com"$' "${MCP_CONF}" || fail "sidecar email list was overwritten"
grep -q "^MCP_HTTP_PORT=\"${mcp_port_first}\"\$" "${MCP_CONF}" || fail "sidecar port changed"
grep -q '^MCP_HTTP_PATH="/coupon-clipper/mcp"$' "${MCP_CONF}" || fail "the sidecar's missing key was not appended"
grep -q '^CF_ACCESS_AUD="example-aud"$' "${CONF}" || fail "the server's AUD changed"
[ "$(grep -c '^CF_ACCESS_AUD=' "${MCP_CONF}")" = 1 ] || fail "sidecar AUD is duplicated"
[ "$(stat -c '%a %U:%G' "${MCP_CONF}")" = "640 root:root" ] || fail "sidecar config's owner or mode changed"
ok "second run kept the sidecar's edited values and port, and appended only its missing key"

# A third run with nothing missing must not touch the config at all.
sha256sum "${CONF}" "${MCP_CONF}" >/tmp/conf.sha
sh "${SRC}/deploy/setup-coupon-clipper.sh" --no-start
sha256sum -c /tmp/conf.sha >/dev/null || fail "third run changed a config"
ok "a run with nothing missing leaves both configs byte-identical"

# The server answers.
su -s /bin/sh -c "exec /opt/coupon-clipper/venv/bin/python -I -m waitress --host=127.0.0.1 --port=${port_before} --call coupon_clipper.app:create_app" coupon-clipper >/tmp/server.log 2>&1 &
server_pid=$!
up=0
i=0
while [ "${i}" -lt 20 ]; do
	if wget -q -O /tmp/healthz.json "http://127.0.0.1:${port_before}/healthz" 2>/dev/null; then
		up=1
		break
	fi
	i=$((i + 1))
	sleep 1
done
[ "${up}" = 1 ] || {
	kill "${server_pid}" 2>/dev/null || true
	cat /tmp/server.log >&2
	fail "/healthz did not answer"
}
grep -q '"status":"ok"' /tmp/healthz.json || fail "/healthz said: $(cat /tmp/healthz.json)"
# No git in this container, so the installer could not know the commit: no stamp, and no `commit`.
[ ! -e /opt/coupon-clipper/COMMIT ] || fail "the installer stamped a commit it cannot know"
if grep -q commit /tmp/healthz.json; then fail "/healthz reports a commit without a COMMIT file: $(cat /tmp/healthz.json)"; fi
ok "waitress serves /healthz on loopback, without a commit when the installer had no git"

# The sidecar starts the way its init script starts it: settings read as root from its config,
# only the exported names passed on, run as its own user.
mcp_port=$(sed -n 's/^MCP_HTTP_PORT="\(.*\)"/\1/p' "${MCP_CONF}")
mcp_env_run() {
	(
		# shellcheck disable=SC1090
		. "${MCP_CONF}"
		export COUPON_CLIPPER_URL MCP_HTTP_BIND MCP_HTTP_PORT MCP_HTTP_PATH MCP_PUBLIC_HOSTS \
			CF_ACCESS_TEAM_DOMAIN CF_ACCESS_AUD MCP_ALLOWED_EMAILS MCP_ALLOWED_SERVICE_TOKENS
		exec su -m -s /bin/sh -c "$1" "${MCP}"
	)
}
mcp_env_run "exec ${MCP_PREFIX}/venv/bin/python -I -m coupon_clipper_mcp.http" >/tmp/mcp.log 2>&1 &
mcp_pid=$!
up=0
i=0
while [ "${i}" -lt 20 ]; do
	if wget -q -O /tmp/mcp-healthz.json "http://127.0.0.1:${mcp_port}/healthz" 2>/dev/null; then
		up=1
		break
	fi
	i=$((i + 1))
	sleep 1
done
[ "${up}" = 1 ] || {
	kill "${mcp_pid}" "${server_pid}" 2>/dev/null || true
	cat /tmp/mcp.log >&2
	fail "the sidecar's /healthz did not answer"
}
grep -Eq '"status": ?"ok"' /tmp/mcp-healthz.json || fail "the sidecar's /healthz said: $(cat /tmp/mcp-healthz.json)"
wget -q -O /dev/null "http://127.0.0.1:${mcp_port}/coupon-clipper/mcp/healthz" || fail "the sidecar's health check on its MCP path did not answer"
# Without an Access assertion the endpoint refuses, whoever asks.
if wget -q -O /dev/null --header 'content-type: application/json' --post-data '{}' "http://127.0.0.1:${mcp_port}/coupon-clipper/mcp" 2>/dev/null; then
	fail "the sidecar answered an anonymous MCP call"
fi
# As its own user, the sidecar reaches the server over HTTP (loopback is trusted) and gets the
# summary, with its freshness block.
su -s /bin/sh -c "${MCP_PREFIX}/venv/bin/python -I -c 'import sys; from coupon_clipper_mcp.client import CouponClipperClient as C; d = C(sys.argv[1]).get(\"/api/v1/summary\"); assert \"freshness\" in d, d; print(\"summary ok\")' http://127.0.0.1:${port_before}" "${MCP}" || {
	cat /tmp/mcp.log >&2
	fail "the sidecar user could not read the server's /api/v1/summary"
}
kill "${mcp_pid}" "${server_pid}" 2>/dev/null || true
ok "the sidecar's /healthz answers, refuses anonymous MCP calls, and reads the server as its own user"

if [ "${REHEARSE_OPENRC:-0}" = 1 ]; then
	mkdir -p /run/openrc
	touch /run/openrc/softlevel
	rc-service coupon-clipper start
	i=0
	until wget -q -O /dev/null "http://127.0.0.1:${port_before}/healthz" 2>/dev/null; do
		i=$((i + 1))
		[ "${i}" -lt 20 ] || fail "OpenRC service did not answer"
		sleep 1
	done
	rc-service "${MCP}" start
	i=0
	until wget -q -O /dev/null "http://127.0.0.1:${mcp_port}/healthz" 2>/dev/null; do
		i=$((i + 1))
		[ "${i}" -lt 20 ] || {
			tail -n 20 "/var/log/${MCP}.log" >&2 || true
			fail "OpenRC sidecar did not answer"
		}
		sleep 1
	done
	rc-service "${MCP}" stop
	rc-service coupon-clipper stop
	ok "OpenRC starts and stops the server and the sidecar"
fi

printf 'rehearsal passed\n'
