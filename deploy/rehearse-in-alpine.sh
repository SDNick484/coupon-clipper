#!/bin/sh
# Rehearse the installer inside a throwaway Alpine container, as root. Not for a real host.
#
#   docker run --rm -v "$PWD:/src:ro" alpine:3.22 sh /src/deploy/rehearse-in-alpine.sh
#
# Installs, edits the config the way an owner would, installs again, and checks that the
# second run kept every value, kept the data, and appended only the key that was missing.
# Then starts the server directly and asks /healthz. Set REHEARSE_OPENRC=1 to also start it
# through OpenRC (needs a container that allows it).

set -eu

SRC=${SRC:-/src}
CONF=/etc/conf.d/coupon-clipper
DATA=/var/lib/coupon-clipper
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

# Owner edits: set values, drop one key, leave a sentinel in the data dir.
sed -i 's/^CF_ACCESS_AUD=.*/CF_ACCESS_AUD="example-aud"/' "${CONF}"
sed -i 's/^COUPON_CLIPPER_TRUSTED_NETWORKS=.*/COUPON_CLIPPER_TRUSTED_NETWORKS="127.0.0.0\/8,::1\/128,192.0.2.0\/24"/' "${CONF}"
port_before=$(sed -n 's/^COUPON_CLIPPER_PORT="\(.*\)"/\1/p' "${CONF}")
sed -i '/^COUPON_CLIPPER_THREADS=/d' "${CONF}"
echo keep >"${DATA}/sentinel"
db_before=$(sha256sum "${DATA}/coupon-clipper.db")

sh "${SRC}/deploy/setup-coupon-clipper.sh" --no-start

grep -q '^CF_ACCESS_AUD="example-aud"$' "${CONF}" || fail "AUD was overwritten"
grep -q '^COUPON_CLIPPER_TRUSTED_NETWORKS="127.0.0.0/8,::1/128,192.0.2.0/24"$' "${CONF}" || fail "trusted networks were overwritten"
grep -q "^COUPON_CLIPPER_PORT=\"${port_before}\"\$" "${CONF}" || fail "port changed"
grep -q '^COUPON_CLIPPER_THREADS="4"$' "${CONF}" || fail "the missing key was not appended"
[ "$(cat "${DATA}/sentinel")" = keep ] || fail "data dir contents changed"
[ "$(sha256sum "${DATA}/coupon-clipper.db")" = "${db_before}" ] || fail "an up-to-date database was changed"
ok "second run kept edited values, appended the missing key, and left the data alone"

# A third run with nothing missing must not touch the config at all.
sha256sum "${CONF}" >/tmp/conf.sha
sh "${SRC}/deploy/setup-coupon-clipper.sh" --no-start
sha256sum -c /tmp/conf.sha >/dev/null || fail "third run changed the config"
ok "a run with nothing missing leaves the config byte-identical"

# The server answers.
su -s /bin/sh -c "exec /opt/coupon-clipper/venv/bin/waitress-serve --host=127.0.0.1 --port=${port_before} --call coupon_clipper.app:create_app" coupon-clipper >/tmp/server.log 2>&1 &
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
kill "${server_pid}" 2>/dev/null || true
[ "${up}" = 1 ] || {
	cat /tmp/server.log >&2
	fail "/healthz did not answer"
}
grep -q '"status":"ok"' /tmp/healthz.json || fail "/healthz said: $(cat /tmp/healthz.json)"
ok "waitress serves /healthz on loopback"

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
	rc-service coupon-clipper stop
	ok "OpenRC starts and stops the service"
fi

printf 'rehearsal passed\n'
