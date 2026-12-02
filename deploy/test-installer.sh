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
for f in setup-coupon-clipper.sh test-installer.sh rehearse-in-alpine.sh; do
	sh -n "${HERE}/${f}" || fail "sh -n ${f}"
done
sh -n "${HERE}/coupon-clipper.initd" || fail "sh -n coupon-clipper.initd"
if command -v shellcheck >/dev/null 2>&1; then
	shellcheck "${HERE}/setup-coupon-clipper.sh" "${HERE}/test-installer.sh" "${HERE}/rehearse-in-alpine.sh" "${HERE}/coupon-clipper.initd" ||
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
for key in COUPON_CLIPPER_DB COUPON_CLIPPER_TRUSTED_NETWORKS CF_ACCESS_TEAM_DOMAIN CF_ACCESS_AUD; do
	grep -Eq "^${key}=" "${TEMPLATE}" || fail "template lacks ${key}"
done
ok "template has every server setting"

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
# The original bytes must be a prefix of the new file (apart from the newline we add).
prefix_len=$(wc -c <"${WORK}/old.before")
head -c "${prefix_len}" "${WORK}/old" | cmp -s - "${WORK}/old.before" || fail "existing bytes were modified"
grep -q 'COUPON_CLIPPER_PORT' "${WORK}/added" && fail "port was reported as added"
cp "${WORK}/old" "${WORK}/old.after"
merge_conf "${TEMPLATE}" "${WORK}/old" 2>"${WORK}/added"
cmp -s "${WORK}/old" "${WORK}/old.after" || fail "re-merge of an upgraded file changed it"
ok "upgrade keeps existing values and appends only missing keys"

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

# The template and example must not carry real instance values.
if grep -En '192\.168\.' "${HERE}"/* >/dev/null 2>&1; then
	fail "a private address or hostname is in deploy/"
fi
ok "no private values in deploy/"

printf 'all deploy checks passed\n'
