#!/bin/sh
# Checks for deploy/ that need no Alpine and no root: syntax, shellcheck, and the conf.d merge.
#
#   sh deploy/test-installer.sh
#
# CI runs this, and also runs the installer twice in an Alpine container (see ci.yml).

set -eu

HERE=$(cd "$(dirname "$0")" && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "${WORK}"' EXIT

fail() {
	printf 'FAIL: %s\n' "$*" >&2
	exit 1
}
ok() { printf 'ok: %s\n' "$*"; }

# 1. Syntax and shellcheck.
for f in setup-coupon-clipper.sh test-installer.sh rehearse-in-alpine.sh release/build.sh release/rehearse.sh; do
	sh -n "${HERE}/${f}" || fail "sh -n ${f}"
done
for f in coupon-clipper.initd coupon-clipper-mcp.initd; do
	sh -n "${HERE}/${f}" || fail "sh -n ${f}"
done
if command -v shellcheck >/dev/null 2>&1; then
	shellcheck "${HERE}/setup-coupon-clipper.sh" "${HERE}/test-installer.sh" "${HERE}/rehearse-in-alpine.sh" "${HERE}/release/build.sh" "${HERE}/release/rehearse.sh" "${HERE}/coupon-clipper.initd" "${HERE}/coupon-clipper-mcp.initd" ||
		fail "shellcheck"
	ok "shellcheck clean"
else
	fail "shellcheck is not installed; a skipped check is not a pass"
fi
ok "sh -n clean"

# 2. The conf.d merge, using the installer's own function.
COUPON_CLIPPER_LIB_ONLY=1
export COUPON_CLIPPER_LIB_ONLY
# shellcheck disable=SC1091
. "${HERE}/setup-coupon-clipper.sh"

TEMPLATE="${HERE}/coupon-clipper.confd"
CONF="${WORK}/conf"

# Every key the server reads must be in the template.
for key in COUPON_CLIPPER_DB COUPON_CLIPPER_TRUSTED_NETWORKS COUPON_CLIPPER_LAN_HOSTS CF_ACCESS_TEAM_DOMAIN \
	CF_ACCESS_AUD; do
	grep -Eq "^${key}=" "${TEMPLATE}" || fail "template lacks ${key}"
done
ok "template has every server setting"

# Every setting the sidecar's init script passes on must be in its template, and the one left out on
# purpose (absent means the shared default) must stay a comment.
MCP_TEMPLATE="${HERE}/coupon-clipper-mcp.confd"
passed_on=$(sed -n '/^[[:space:]]*export COUPON_CLIPPER_URL/,/MCP_AUTOMATION_TIERS$/p' "${HERE}/coupon-clipper-mcp.initd" |
	grep -Eo '[A-Z][A-Z_]+')
[ -n "${passed_on}" ] || fail "found no settings in the sidecar init script's export list"
for key in ${passed_on}; do
	if [ "${key}" = MCP_AUTOMATION_TIERS ]; then
		grep -Eq "^[[:space:]]*MCP_AUTOMATION_TIERS=" "${MCP_TEMPLATE}" && fail "MCP_AUTOMATION_TIERS must stay commented out"
	else
		grep -Eq "^${key}=" "${MCP_TEMPLATE}" || fail "sidecar template lacks ${key}"
	fi
done
for key in COUPON_CLIPPER_URL MCP_HTTP_BIND MCP_HTTP_PORT MCP_HTTP_PATH MCP_PUBLIC_HOSTS CF_ACCESS_TEAM_DOMAIN CF_ACCESS_AUD \
	MCP_ALLOWED_EMAILS MCP_ALLOWED_SERVICE_TOKENS; do
	grep -Eq "^${key}=" "${MCP_TEMPLATE}" || fail "sidecar template lacks ${key}"
	grep -Eq "${key}" "${HERE}/coupon-clipper-mcp.initd" || fail "sidecar init script does not pass on ${key}"
done
# The sidecar is never handed the server's database path, and its template never names it.
grep -q COUPON_CLIPPER_DB "${HERE}/coupon-clipper-mcp.initd" && fail "sidecar init script passes on the database path"
grep -Eq '^COUPON_CLIPPER_DB=' "${MCP_TEMPLATE}" && fail "sidecar template sets the database path"
ok "sidecar template and init script agree on every setting"

# Fresh install: everything is written, overrides apply, loopback stays trusted.
CC_VALUE_COUPON_CLIPPER_PORT=8791 CC_VALUE_COUPON_CLIPPER_TRUSTED_NETWORKS="127.0.0.0/8,::1/128,192.0.2.0/24" \
	merge_conf "${TEMPLATE}" "${CONF}" 2>"${WORK}/added"
[ "$(conf_get "${CONF}" COUPON_CLIPPER_PORT)" = 8791 ] || fail "port override not applied"
case $(conf_get "${CONF}" COUPON_CLIPPER_TRUSTED_NETWORKS) in
127.0.0.0/8,::1/128,192.0.2.0/24) ;;
*) fail "trusted networks override not applied" ;;
esac
[ "$(conf_get "${CONF}" CF_ACCESS_AUD)" = "" ] || fail "CF_ACCESS_AUD should be an empty placeholder"
conf_has "${CONF}" CF_ACCESS_AUD || fail "CF_ACCESS_AUD key missing on fresh install"
ok "fresh install writes every key with overrides"

# Second run: nothing added, file byte-identical.
cp "${CONF}" "${WORK}/conf.before"
merge_conf "${TEMPLATE}" "${CONF}" 2>"${WORK}/added"
cmp -s "${CONF}" "${WORK}/conf.before" || fail "second run changed the config"
[ ! -s "${WORK}/added" ] || fail "second run reported added keys: $(cat "${WORK}/added")"
ok "second run leaves the config byte-identical"

# Upgrade: an owner-edited file keeps its values; only missing keys are appended.
cat >"${WORK}/old" <<'CONF'
# my notes
COUPON_CLIPPER_PORT="8800"
COUPON_CLIPPER_TRUSTED_NETWORKS="127.0.0.0/8,::1/128,198.51.100.0/24"
export CF_ACCESS_AUD="example-aud"
#COUPON_CLIPPER_THREADS="2"
CONF
printf 'CF_ACCESS_TEAM_DOMAIN=team.example.com' >>"${WORK}/old" # no trailing newline
cp "${WORK}/old" "${WORK}/old.before"
CC_VALUE_COUPON_CLIPPER_PORT=8791 merge_conf "${TEMPLATE}" "${WORK}/old" 2>"${WORK}/added"
[ "$(conf_get "${WORK}/old" COUPON_CLIPPER_PORT)" = 8800 ] || fail "existing port was changed"
[ "$(conf_get "${WORK}/old" CF_ACCESS_AUD)" = "example-aud" ] || fail "existing AUD was changed"
[ "$(conf_get "${WORK}/old" CF_ACCESS_TEAM_DOMAIN)" = "team.example.com" ] || fail "unterminated last line was damaged"
[ "$(conf_get "${WORK}/old" COUPON_CLIPPER_THREADS)" = 4 ] || fail "key that was only commented out was not added"
[ "$(conf_get "${WORK}/old" COUPON_CLIPPER_BIND)" = "0.0.0.0" ] || fail "missing key was not added"
conf_has "${WORK}/old" COUPON_CLIPPER_LAN_HOSTS || fail "COUPON_CLIPPER_LAN_HOSTS was not added on upgrade"
[ "$(conf_get "${WORK}/old" COUPON_CLIPPER_LAN_HOSTS)" = "" ] || fail "COUPON_CLIPPER_LAN_HOSTS should be added empty"
# The original bytes must be a prefix of the new file (apart from the newline we add).
prefix_len=$(wc -c <"${WORK}/old.before")
head -c "${prefix_len}" "${WORK}/old" | cmp -s - "${WORK}/old.before" || fail "existing bytes were modified"
grep -q 'COUPON_CLIPPER_PORT' "${WORK}/added" && fail "port was reported as added"
cp "${WORK}/old" "${WORK}/old.after"
merge_conf "${TEMPLATE}" "${WORK}/old" 2>"${WORK}/added"
cmp -s "${WORK}/old" "${WORK}/old.after" || fail "re-merge of an upgraded file changed it"
ok "upgrade keeps existing values and appends only missing keys"

# The sidecar's file: its own port and URL are filled in, its AUD tag is its own, and the server's
# AUD value (still in the environment from the server's merge) does not leak into it.
MCPCONF="${WORK}/mcpconf"
CC_VALUE_CF_ACCESS_AUD=server-aud
CC_VALUE_COUPON_CLIPPER_PORT=8791
export CC_VALUE_CF_ACCESS_AUD CC_VALUE_COUPON_CLIPPER_PORT
clear_conf_values
[ -z "${CC_VALUE_CF_ACCESS_AUD:-}${CC_VALUE_COUPON_CLIPPER_PORT:-}" ] || fail "clear_conf_values left a CC_VALUE_ variable"
CC_VALUE_MCP_HTTP_PORT=8833 CC_VALUE_COUPON_CLIPPER_URL=http://127.0.0.1:8791 merge_conf "${MCP_TEMPLATE}" "${MCPCONF}" root 2>"${WORK}/added"
[ "$(conf_get "${MCPCONF}" MCP_HTTP_PORT)" = 8833 ] || fail "sidecar port override not applied"
[ "$(conf_get "${MCPCONF}" COUPON_CLIPPER_URL)" = "http://127.0.0.1:8791" ] || fail "sidecar URL override not applied"
[ "$(conf_get "${MCPCONF}" MCP_HTTP_PATH)" = "/coupon-clipper/mcp" ] || fail "sidecar path default missing"
conf_has "${MCPCONF}" CF_ACCESS_AUD || fail "sidecar AUD key missing"
[ "$(conf_get "${MCPCONF}" CF_ACCESS_AUD)" = "" ] || fail "sidecar AUD must be an empty placeholder"
conf_has "${MCPCONF}" MCP_AUTOMATION_TIERS && fail "MCP_AUTOMATION_TIERS was written"
# A sidecar file the owner edited keeps every value, and a key that is missing is appended.
sed -i 's/^MCP_ALLOWED_EMAILS=.*/MCP_ALLOWED_EMAILS="user@example.com"/; /^MCP_HTTP_PATH=/d' "${MCPCONF}"
cp "${MCPCONF}" "${WORK}/mcpconf.before"
merge_conf "${MCP_TEMPLATE}" "${MCPCONF}" root 2>"${WORK}/added"
[ "$(conf_get "${MCPCONF}" MCP_ALLOWED_EMAILS)" = "user@example.com" ] || fail "sidecar email list was overwritten"
[ "$(conf_get "${MCPCONF}" MCP_HTTP_PORT)" = 8833 ] || fail "sidecar port was overwritten"
[ "$(conf_get "${MCPCONF}" MCP_HTTP_PATH)" = "/coupon-clipper/mcp" ] || fail "missing sidecar key was not appended"
[ "$(cat "${WORK}/added")" = MCP_HTTP_PATH ] || fail "only MCP_HTTP_PATH should have been added, got: $(cat "${WORK}/added")"
prefix_len=$(wc -c <"${WORK}/mcpconf.before")
head -c "${prefix_len}" "${MCPCONF}" | cmp -s - "${WORK}/mcpconf.before" || fail "existing sidecar config bytes were modified"
ok "sidecar config: own values, no leak from the server's, upgrade keeps edits"

# On a host that ha-deploy deploys to, the installer must know the server is not its own.
CC_PREFIX="${WORK}/opt"
mkdir -p "${CC_PREFIX}"
if is_adopted; then fail "a plain install was taken for an adopted one"; fi
ln -s releases/none "${CC_PREFIX}/current"
is_adopted || fail "a current link was not taken for an adopted install"
ok "an install that ha-deploy adopted is recognized"

# Values that could break out of the quotes are refused.
if (check_safe_value K 'a"b') 2>/dev/null; then fail "double quote accepted"; fi
# shellcheck disable=SC2016
if (check_safe_value K 'a${b}') 2>/dev/null; then fail "dollar sign accepted"; fi
check_safe_value K 'example.cloudflareaccess.com'
ok "unsafe values refused"

# Port rules: known-taken ports are refused.
for p in 8000 8765 8766 9000 8484 8485; do
	[ -n "$(port_problem "${p}")" ] || fail "port ${p} should be refused"
done
ok "known-taken ports refused"

# The sidecar's port is never the server's, even though nothing listens on the server's yet.
_p=$(pick_free_port MCP_HTTP_PORT "" 8790 8790)
[ "${_p}" != 8790 ] || fail "the sidecar was offered the server's port"
case ${_p} in *[!0-9]* | "") fail "no port picked: '${_p}'" ;; esac
if (pick_free_port MCP_HTTP_PORT 8790 8790 8790) >/dev/null 2>&1; then fail "requesting the server's port was accepted"; fi
if (pick_free_port MCP_HTTP_PORT 8485 8830 8790) >/dev/null 2>&1; then fail "a known-taken port was accepted"; fi
if (pick_free_port MCP_HTTP_PORT eighty 8830 8790) >/dev/null 2>&1; then fail "a non-numeric port was accepted"; fi
ok "sidecar port is free and distinct from the server's"

# The template and example must not carry real instance values.
if grep -rEn '192\.168\.' "${HERE}" >/dev/null 2>&1; then
	fail "a private address or hostname is in deploy/"
fi
ok "no private values in deploy/"

printf 'all deploy checks passed\n'
