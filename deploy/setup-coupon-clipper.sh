#!/bin/sh
# Install or upgrade the Coupon Clipper server and its read-only MCP sidecar on an Alpine host
# (OpenRC).
#
#   sh deploy/setup-coupon-clipper.sh [--no-start]
#
# Run as root from a checkout of the repo. Re-running it is an upgrade: it reinstalls the code,
# refreshes the init scripts, appends any conf.d keys that are missing, runs migrations, and
# restarts the services. It never overwrites existing data or config.
#
# Instance values (LAN range, Cloudflare Access settings, ports) come from deploy/deploy.env,
# which is git-ignored (see deploy.env.example), and are used only for keys that conf.d lacks.
#
# The sidecar (coupon-clipper-mcp, see docs/mcp-setup.md) gets its own user, venv, and
# /etc/conf.d/coupon-clipper-mcp. It starts only once that file names a public host and its
# Cloudflare Access settings.
#
# On a host where ha-deploy deploys the server (/opt/coupon-clipper/current exists; see "Continuous
# deployment" in README.md) it leaves the server's code, init script, database, and service alone:
# it only appends missing conf.d keys and installs or upgrades the sidecar.
#
# --no-start installs everything but neither enables nor starts a service (used by CI).

set -eu

APP="coupon-clipper"
KNOWN_TAKEN_PORTS="8000 8765 8766 9000 8484 8485"
DEFAULT_PORT=8790
DEFAULT_MCP_PORT=8830
PORT_SCAN_SPAN=40
MCP_APP="coupon-clipper-mcp"
REPO="SDNick484/coupon-clipper"
# deploy/release/build.sh pins the same version.
WAITRESS_SPEC="waitress>=3,<4"

: "${CC_PREFIX:=/opt/${APP}}"
: "${CC_DATA_DIR:=/var/lib/${APP}}"
: "${CC_LOG_DIR:=/var/log/${APP}}"
: "${CC_CONF_FILE:=/etc/conf.d/${APP}}"
: "${CC_INITD_FILE:=/etc/init.d/${APP}}"

: "${MCP_PREFIX:=/opt/${MCP_APP}}"
: "${MCP_CONF_FILE:=/etc/conf.d/${MCP_APP}}"
: "${MCP_INITD_FILE:=/etc/init.d/${MCP_APP}}"
: "${MCP_LOG_FILE:=/var/log/${MCP_APP}.log}"

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
SRC_DIR=$(cd "${SCRIPT_DIR}/.." && pwd)
VENV="${CC_PREFIX}/venv"
MCP_VENV="${MCP_PREFIX}/venv"
TMP_DIR=""

log() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() {
	printf 'error: %s\n' "$*" >&2
	exit 1
}

cleanup() {
	if [ -n "${TMP_DIR}" ]; then
		rm -rf "${TMP_DIR}"
	fi
}

# Does ha-deploy deploy the server here? A dangling link counts: the deployer still owns it.
is_adopted() {
	[ -e "${CC_PREFIX}/current" ] || [ -L "${CC_PREFIX}/current" ]
}

# stamp_commit PREFIX: write the commit being installed to PREFIX/COMMIT, for /healthz (commit.sh is
# shared with the sibling MCP servers). Only known when git is here and SRC_DIR is a checkout;
# otherwise the stamp is removed. Call it only after pip succeeded.
stamp_commit() {
	# shellcheck disable=SC1091
	. "${SRC_DIR}/mcp/deploy/alpine/commit.sh"
	_pinned=$(commit_source "${SRC_DIR}" "${REPO}")
	write_commit "$1" "$(printf '%s\n' "${_pinned}" | sed -n 2p)" "${REPO}"
}

# A value that is safe to write inside double quotes in a conf.d file.
check_safe_value() {
	case $2 in
	*[\"\\\$\`]*) die "$1 contains a double quote, backslash, dollar sign, or backtick" ;;
	esac
}

# conf_has FILE KEY: is KEY set on an active (uncommented) line?
conf_has() {
	[ -f "$1" ] && grep -Eq "^[[:space:]]*(export[[:space:]]+)?$2=" "$1"
}

# conf_get FILE KEY: the last value of KEY, without quotes.
conf_get() {
	[ -f "$1" ] || return 0
	sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$2=[\"']\{0,1\}\([^\"']*\)[\"']\{0,1\}.*/\2/p" "$1" | tail -n 1
}

# merge_conf TEMPLATE TARGET [GROUP]
#
# Append the stanzas of TEMPLATE whose key is not set in TARGET, creating TARGET if it does not
# exist. A stanza is a run of non-blank lines holding one KEY="value" line and its comments.
# Existing lines are never touched. A CC_VALUE_<KEY> variable in the environment replaces the
# template value for a key that is being added. Names the keys it adds on stderr. A new file is
# root:GROUP 0640 (GROUP defaults to the server's group).
merge_conf() {
	_template=$1
	_target=$2
	_group=${3:-${APP}}
	_fresh=0
	[ -f "${_target}" ] || _fresh=1
	_new=$(mktemp)
	_src=${_target}
	[ "${_fresh}" = 1 ] && _src=/dev/null

	awk -v fresh="${_fresh}" '
		FILENAME == ARGV[1] {
			line = $0
			sub(/^[ \t]*(export[ \t]+)?/, "", line)
			if (match(line, /^[A-Za-z_][A-Za-z0-9_]*=/)) {
				have[substr(line, 1, RLENGTH - 1)] = 1
			}
			next
		}
		function flush(   i, out) {
			if (n == 0) return
			if (key == "") {
				emit = (fresh == 1)
			} else {
				emit = !(key in have)
			}
			if (emit) {
				if (printed > 0) print ""
				for (i = 1; i <= n; i++) print buf[i]
				printed++
				if (key != "") print key | "cat 1>&2"
			}
			n = 0
			key = ""
		}
		/^[ \t]*$/ { flush(); next }
		{
			n++
			buf[n] = $0
			if (match($0, /^[A-Za-z_][A-Za-z0-9_]*=/)) {
				key = substr($0, 1, RLENGTH - 1)
				env = "CC_VALUE_" key
				if (env in ENVIRON) {
					buf[n] = key "=\"" ENVIRON[env] "\""
				}
			}
		}
		END { flush() }
	' "${_src}" "${_template}" >"${_new}"

	if [ -s "${_new}" ]; then
		if [ "${_fresh}" = 1 ]; then
			install -m 0640 -o root -g "${_group}" "${_new}" "${_target}" 2>/dev/null ||
				install -m 0640 "${_new}" "${_target}"
		else
			# Make sure the last existing line ends in a newline, then add a blank separator.
			if [ -s "${_target}" ] && [ "$(tail -c 1 "${_target}" | od -An -tx1 | tr -d ' \n')" != "0a" ]; then
				printf '\n' >>"${_target}"
			fi
			if [ -s "${_target}" ]; then
				printf '\n' >>"${_target}"
			fi
			cat "${_new}" >>"${_target}"
		fi
	fi
	rm -f "${_new}"
}

port_listening() {
	ss -ltn 2>/dev/null | awk -v p="$1" '$4 ~ ("[:.]" p "$") { found = 1 } END { exit !found }'
}

port_in_docker() {
	command -v docker >/dev/null 2>&1 || return 1
	docker ps --format '{{.Ports}}' 2>/dev/null | grep -Eq "(:|, )$1->"
}

port_known_taken() {
	for _k in ${KNOWN_TAKEN_PORTS}; do
		[ "${_k}" = "$1" ] && return 0
	done
	return 1
}

# port_problem PORT [OURS]: print why the port cannot be used, or nothing if it is free. OURS is
# a port this installer has chosen or read for another of its services, which is not listening yet.
port_problem() {
	if [ -n "${2:-}" ] && [ "$1" = "$2" ]; then
		echo "the server's own port"
	elif port_known_taken "$1"; then
		echo "known to be taken by another service on the app host"
	elif port_listening "$1"; then
		echo "already listening (ss -ltnp)"
	elif port_in_docker "$1"; then
		echo "published by a Docker container (docker ps)"
	fi
}

# pick_free_port NAME REQUESTED START OURS: REQUESTED if it is set and usable (else die), otherwise
# the first usable port from START, within PORT_SCAN_SPAN. NAME is the setting to point at in errors.
pick_free_port() {
	_name=$1
	_requested=$2
	_start=$3
	_ours=$4
	if [ -n "${_requested}" ]; then
		case ${_requested} in
		*[!0-9]*) die "${_name} must be a number, got '${_requested}'" ;;
		esac
		_why=$(port_problem "${_requested}" "${_ours}")
		[ -z "${_why}" ] || die "port ${_requested} is not usable: ${_why}"
		echo "${_requested}"
		return 0
	fi
	_p=${_start}
	_end=$((_start + PORT_SCAN_SPAN))
	while [ "${_p}" -lt "${_end}" ]; do
		if [ -z "$(port_problem "${_p}" "${_ours}")" ]; then
			echo "${_p}"
			return 0
		fi
		_p=$((_p + 1))
	done
	die "no free port between ${_start} and $((_end - 1)); set ${_name} in deploy.env"
}

pick_port() {
	pick_free_port COUPON_CLIPPER_PORT "${COUPON_CLIPPER_PORT:-}" "${DEFAULT_PORT}" ""
}

# pick_mcp_port SERVER_PORT: the sidecar's port, never the server's.
pick_mcp_port() {
	pick_free_port MCP_HTTP_PORT "${MCP_HTTP_PORT:-}" "${DEFAULT_MCP_PORT}" "$1"
}

python_ok() {
	"$1" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)' 2>/dev/null
}

find_python() {
	for _py in python3.12 python3.13 python3.14 python3; do
		if command -v "${_py}" >/dev/null 2>&1 && python_ok "${_py}"; then
			command -v "${_py}"
			return 0
		fi
	done
	return 1
}

preflight() {
	[ "$(id -u)" = 0 ] || die "run as root"
	[ -f /etc/alpine-release ] || die "this installer targets Alpine Linux (OpenRC)"
	[ -f "${SRC_DIR}/server/pyproject.toml" ] || die "no server/pyproject.toml under ${SRC_DIR}; run from a checkout"
	[ -f "${SRC_DIR}/mcp/pyproject.toml" ] || die "no mcp/pyproject.toml under ${SRC_DIR}; run from a checkout"
	for f in coupon-clipper.initd coupon-clipper.confd coupon-clipper-mcp.initd coupon-clipper-mcp.confd; do
		[ -f "${SCRIPT_DIR}/${f}" ] || die "missing ${SCRIPT_DIR}/${f}"
	done
}

install_packages() {
	log "Installing system packages"
	apk add --no-cache python3 py3-pip iproute2-ss openrc >/dev/null
}

ensure_user() {
	if ! getent group "${APP}" >/dev/null 2>&1; then
		addgroup -S "${APP}"
	fi
	if ! id "${APP}" >/dev/null 2>&1; then
		adduser -S -D -H -h "${CC_DATA_DIR}" -s /sbin/nologin -G "${APP}" "${APP}"
		log "Created system user ${APP}"
	fi
}

ensure_dirs() {
	if [ ! -d "${CC_DATA_DIR}" ]; then
		install -d -o "${APP}" -g "${APP}" -m 0750 "${CC_DATA_DIR}"
		log "Created ${CC_DATA_DIR}"
	fi
	if [ ! -d "${CC_LOG_DIR}" ]; then
		install -d -o "${APP}" -g "${APP}" -m 0750 "${CC_LOG_DIR}"
	fi
	install -d -m 0755 "${CC_PREFIX}"
}

# ensure_venv DIR: a working virtualenv at DIR, recreated if a Python upgrade broke it.
ensure_venv() {
	_venv=$1
	if [ -e "${_venv}" ] && ! "${_venv}/bin/python" -c 'pass' 2>/dev/null; then
		log "The virtualenv at ${_venv} is broken (a Python upgrade?); recreating it"
		rm -rf "${_venv}"
	fi
	if [ ! -d "${_venv}" ]; then
		_python=$(find_python) || die "Python 3.12 or newer is required and was not found"
		"${_python}" -m venv "${_venv}"
		log "Created virtualenv ${_venv} with $("${_venv}/bin/python" --version)"
	fi
}

install_code() {
	log "Installing the server and ${WAITRESS_SPEC}"
	[ -n "${TMP_DIR}" ] || TMP_DIR=$(mktemp -d)
	# Build from a copy so pip leaves no root-owned build directories in the checkout.
	cp -R "${SRC_DIR}/server" "${TMP_DIR}/server"
	"${VENV}/bin/pip" install --quiet --no-cache-dir --upgrade "${WAITRESS_SPEC}" "${TMP_DIR}/server"
	# The version number may not change between commits, so reinstall the code itself.
	"${VENV}/bin/pip" install --quiet --no-cache-dir --force-reinstall --no-deps "${TMP_DIR}/server"
	stamp_commit "${CC_PREFIX}"
}

load_instance_values() {
	_env_file=${DEPLOY_ENV:-${SCRIPT_DIR}/deploy.env}
	if [ -f "${_env_file}" ]; then
		log "Reading instance values from ${_env_file}"
		# shellcheck disable=SC1090
		. "${_env_file}"
	fi
}

# Environment for merge_conf: values for keys that conf.d does not have yet.
prepare_conf_values() {
	if ! conf_has "${CC_CONF_FILE}" COUPON_CLIPPER_PORT; then
		_port=$(pick_port)
		check_safe_value COUPON_CLIPPER_PORT "${_port}"
		CC_VALUE_COUPON_CLIPPER_PORT=${_port}
		export CC_VALUE_COUPON_CLIPPER_PORT
	fi
	if [ -n "${COUPON_CLIPPER_BIND:-}" ] && ! conf_has "${CC_CONF_FILE}" COUPON_CLIPPER_BIND; then
		check_safe_value COUPON_CLIPPER_BIND "${COUPON_CLIPPER_BIND}"
		CC_VALUE_COUPON_CLIPPER_BIND=${COUPON_CLIPPER_BIND}
		export CC_VALUE_COUPON_CLIPPER_BIND
	fi
	if [ -n "${COUPON_CLIPPER_LAN_RANGE:-}" ] && ! conf_has "${CC_CONF_FILE}" COUPON_CLIPPER_TRUSTED_NETWORKS; then
		check_safe_value COUPON_CLIPPER_LAN_RANGE "${COUPON_CLIPPER_LAN_RANGE}"
		case ${COUPON_CLIPPER_LAN_RANGE} in
		*[!0-9a-fA-F:./,\ ]*) die "COUPON_CLIPPER_LAN_RANGE must be comma-separated CIDR ranges" ;;
		esac
		# Loopback stays trusted: the MCP sidecar calls the server on localhost.
		CC_VALUE_COUPON_CLIPPER_TRUSTED_NETWORKS="127.0.0.0/8,::1/128,${COUPON_CLIPPER_LAN_RANGE}"
		export CC_VALUE_COUPON_CLIPPER_TRUSTED_NETWORKS
	fi
	for _key in COUPON_CLIPPER_LAN_HOSTS CF_ACCESS_TEAM_DOMAIN CF_ACCESS_AUD; do
		eval "_val=\${${_key}:-}"
		if [ -n "${_val}" ] && ! conf_has "${CC_CONF_FILE}" "${_key}"; then
			check_safe_value "${_key}" "${_val}"
			export "CC_VALUE_${_key}=${_val}"
		fi
	done
}

install_conf() {
	prepare_conf_values
	if [ -f "${CC_CONF_FILE}" ]; then
		_state="existing"
	else
		_state="new"
	fi
	_added=$(merge_conf "${SCRIPT_DIR}/coupon-clipper.confd" "${CC_CONF_FILE}" 2>&1 >/dev/null | tr '\n' ' ')
	if [ "${_state}" = new ]; then
		log "Wrote ${CC_CONF_FILE}"
	elif [ -n "${_added}" ]; then
		log "Added missing keys to ${CC_CONF_FILE}: ${_added}"
	else
		log "${CC_CONF_FILE} already has every key; left unchanged"
	fi

	_trusted=$(conf_get "${CC_CONF_FILE}" COUPON_CLIPPER_TRUSTED_NETWORKS)
	case ${_trusted} in
	*127.0.0.0/8*) ;;
	*) warn "COUPON_CLIPPER_TRUSTED_NETWORKS in ${CC_CONF_FILE} lacks 127.0.0.0/8; the MCP sidecar needs loopback" ;;
	esac
	_port=$(conf_get "${CC_CONF_FILE}" COUPON_CLIPPER_PORT)
	if port_known_taken "${_port}"; then
		warn "port ${_port} in ${CC_CONF_FILE} is known to be taken by another service"
	fi
	if ! su -s /bin/sh -c "test -r '${CC_CONF_FILE}'" "${APP}"; then
		warn "${CC_CONF_FILE} is not readable by ${APP}; the server will ignore it (fix with chgrp ${APP} and chmod 640)"
	fi
}

install_initd() {
	install -m 0755 "${SCRIPT_DIR}/coupon-clipper.initd" "${CC_INITD_FILE}"
}

run_migrations() {
	log "Running migrations"
	su -s /bin/sh -c "'${VENV}/bin/coupon-clipper' migrate" "${APP}"
}

start_service() {
	if ! rc-update show default | grep -q "^[[:space:]]*${APP}[[:space:]]"; then
		rc-update add "${APP}" default >/dev/null
	fi
	rc-service "${APP}" restart
	_port=$(conf_get "${CC_CONF_FILE}" COUPON_CLIPPER_PORT)
	_i=0
	while [ "${_i}" -lt 20 ]; do
		if wget -q -O /dev/null "http://127.0.0.1:${_port}/healthz" 2>/dev/null; then
			log "Service is up: http://127.0.0.1:${_port}/healthz answers"
			return 0
		fi
		_i=$((_i + 1))
		sleep 1
	done
	die "the service did not answer on port ${_port}; see ${CC_LOG_DIR}/${APP}.log"
}

# ---- the MCP sidecar ----------------------------------------------------------------------------

# A user and group of its own, in no group of the server's: no home, no shell, and no way to read
# the data directory. The sidecar reaches the server only over HTTP.
ensure_mcp_user() {
	if ! getent group "${MCP_APP}" >/dev/null 2>&1; then
		addgroup -S "${MCP_APP}"
	fi
	if ! id "${MCP_APP}" >/dev/null 2>&1; then
		adduser -S -D -H -h /var/empty -s /sbin/nologin -G "${MCP_APP}" "${MCP_APP}"
		log "Created system user ${MCP_APP}"
	fi
	install -d -m 0755 "${MCP_PREFIX}"
}

# mcp_can_read PATH: can the sidecar's user read, or search into, PATH?
mcp_can_read() {
	su -s /bin/sh -c "test -r '$1' || test -x '$1'" "${MCP_APP}" 2>/dev/null
}

# The sidecar must not be able to open the server's data. Refuse to go on if it can: that is the
# promise docs/mcp-setup.md makes, and a loosened mode on the data directory would break it.
check_mcp_isolation() {
	_db=$(conf_get "${CC_CONF_FILE}" COUPON_CLIPPER_DB)
	for _path in "${CC_DATA_DIR}" "${_db:-${CC_DATA_DIR}/coupon-clipper.db}"; do
		if [ -e "${_path}" ] && mcp_can_read "${_path}"; then
			die "the ${MCP_APP} user can read ${_path}; it must not (chmod 750 and chgrp ${APP} the data directory, and keep ${MCP_APP} out of group ${APP})"
		fi
	done
	if [ -f "${CC_CONF_FILE}" ] && mcp_can_read "${CC_CONF_FILE}"; then
		warn "${CC_CONF_FILE} is readable by ${MCP_APP}; it only needs the sidecar's own file (chmod 640, group ${APP})"
	fi
	if id -Gn "${MCP_APP}" | tr ' ' '\n' | grep -qx "${APP}"; then
		die "${MCP_APP} is in group ${APP}; remove it (it must not share the server's group)"
	fi
}

install_mcp_code() {
	log "Installing the MCP sidecar"
	[ -n "${TMP_DIR}" ] || TMP_DIR=$(mktemp -d)
	# Build from a copy of just the package, so pip leaves nothing in the checkout.
	mkdir "${TMP_DIR}/mcp"
	cp "${SRC_DIR}/mcp/pyproject.toml" "${TMP_DIR}/mcp/"
	cp -R "${SRC_DIR}/mcp/src" "${TMP_DIR}/mcp/src"
	"${MCP_VENV}/bin/pip" install --quiet --no-cache-dir --upgrade "${TMP_DIR}/mcp"
	"${MCP_VENV}/bin/pip" install --quiet --no-cache-dir --force-reinstall --no-deps "${TMP_DIR}/mcp"
	stamp_commit "${MCP_PREFIX}"
}

# clear_conf_values: forget every CC_VALUE_<KEY> an earlier merge_conf call used, so the server's
# values (its Access AUD tag above all) cannot leak into the sidecar's file.
clear_conf_values() {
	for _v in $(env | sed -n 's/^\(CC_VALUE_[A-Za-z0-9_]*\)=.*/\1/p'); do
		unset "${_v}"
	done
}

# Environment for merge_conf: values for sidecar keys that its conf.d file does not have yet.
prepare_mcp_conf_values() {
	clear_conf_values
	_server_port=$(conf_get "${CC_CONF_FILE}" COUPON_CLIPPER_PORT)
	_server_port=${_server_port:-${DEFAULT_PORT}}
	if ! conf_has "${MCP_CONF_FILE}" MCP_HTTP_PORT; then
		_port=$(pick_mcp_port "${_server_port}")
		check_safe_value MCP_HTTP_PORT "${_port}"
		export CC_VALUE_MCP_HTTP_PORT="${_port}"
	fi
	if ! conf_has "${MCP_CONF_FILE}" COUPON_CLIPPER_URL; then
		export CC_VALUE_COUPON_CLIPPER_URL="http://127.0.0.1:${_server_port}"
	fi
	# deploy.env names for the sidecar's keys. The team domain is the account's, shared with the
	# server; the AUD tag is the sidecar's own Access application, so it has its own name.
	for _pair in MCP_PUBLIC_HOSTS:MCP_PUBLIC_HOSTS MCP_ALLOWED_EMAILS:MCP_ALLOWED_EMAILS \
		CF_ACCESS_TEAM_DOMAIN:CF_ACCESS_TEAM_DOMAIN CF_ACCESS_AUD:MCP_CF_ACCESS_AUD; do
		_key=${_pair%%:*}
		_var=${_pair#*:}
		eval "_val=\${${_var}:-}"
		if [ -n "${_val}" ] && ! conf_has "${MCP_CONF_FILE}" "${_key}"; then
			check_safe_value "${_var}" "${_val}"
			export "CC_VALUE_${_key}=${_val}"
		fi
	done
}

install_mcp_conf() {
	prepare_mcp_conf_values
	if [ -f "${MCP_CONF_FILE}" ]; then
		_state="existing"
	else
		_state="new"
	fi
	# Root only: OpenRC reads it as root, and the service never needs to.
	_added=$(merge_conf "${SCRIPT_DIR}/coupon-clipper-mcp.confd" "${MCP_CONF_FILE}" root 2>&1 >/dev/null | tr '\n' ' ')
	clear_conf_values
	if [ "${_state}" = new ]; then
		log "Wrote ${MCP_CONF_FILE}"
	elif [ -n "${_added}" ]; then
		log "Added missing keys to ${MCP_CONF_FILE}: ${_added}"
	else
		log "${MCP_CONF_FILE} already has every key; left unchanged"
	fi

	_mcp_port=$(conf_get "${MCP_CONF_FILE}" MCP_HTTP_PORT)
	_server_port=$(conf_get "${CC_CONF_FILE}" COUPON_CLIPPER_PORT)
	if [ -n "${_mcp_port}" ] && [ "${_mcp_port}" = "${_server_port}" ]; then
		warn "MCP_HTTP_PORT in ${MCP_CONF_FILE} is the server's port (${_server_port}); set another"
	elif port_known_taken "${_mcp_port}"; then
		warn "port ${_mcp_port} in ${MCP_CONF_FILE} is known to be taken by another service"
	fi
}

install_mcp_initd() {
	install -m 0755 "${SCRIPT_DIR}/coupon-clipper-mcp.initd" "${MCP_INITD_FILE}"
}

install_mcp() {
	ensure_mcp_user
	ensure_venv "${MCP_VENV}"
	install_mcp_code
	install_mcp_conf
	install_mcp_initd
	check_mcp_isolation
}

# mcp_configured: the three settings the sidecar needs before it may face the tunnel.
mcp_configured() {
	for _key in MCP_PUBLIC_HOSTS CF_ACCESS_TEAM_DOMAIN CF_ACCESS_AUD; do
		[ -n "$(conf_get "${MCP_CONF_FILE}" "${_key}")" ] || return 1
	done
}

wait_for_mcp() {
	_bind=$(conf_get "${MCP_CONF_FILE}" MCP_HTTP_BIND)
	case ${_bind} in
	"" | 0.0.0.0 | ::) _bind=127.0.0.1 ;;
	esac
	_port=$(conf_get "${MCP_CONF_FILE}" MCP_HTTP_PORT)
	_i=0
	while [ "${_i}" -lt 20 ]; do
		if wget -q -O /dev/null "http://${_bind}:${_port}/healthz" 2>/dev/null; then
			log "Sidecar is up: http://${_bind}:${_port}/healthz answers"
			return 0
		fi
		_i=$((_i + 1))
		sleep 1
	done
	tail -n 10 "${MCP_LOG_FILE}" 2>/dev/null || true
	die "the sidecar did not answer on port ${_port}; see ${MCP_LOG_FILE}"
}

# Start (or restart) the sidecar if it is configured and its port is free. Unconfigured, it stays
# installed and off: it must not run without Cloudflare Access in front of the tunnel route.
start_mcp_service() {
	_port=$(conf_get "${MCP_CONF_FILE}" MCP_HTTP_PORT)
	if rc-service "${MCP_APP}" status >/dev/null 2>&1; then
		rc-service "${MCP_APP}" restart
		wait_for_mcp
	elif ! mcp_configured; then
		log "${MCP_APP} is installed but off until it is configured: set MCP_PUBLIC_HOSTS,"
		log "CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD, and MCP_ALLOWED_EMAILS in ${MCP_CONF_FILE} with vim,"
		log "then run this installer again (docs/mcp-setup.md)"
	else
		case ${_port} in
		"" | *[!0-9]*)
			warn "MCP_HTTP_PORT in ${MCP_CONF_FILE} is not a number ('${_port}'); ${MCP_APP} not started"
			return 0
			;;
		esac
		_why=$(port_problem "${_port}" "$(conf_get "${CC_CONF_FILE}" COUPON_CLIPPER_PORT)")
		if [ -n "${_why}" ]; then
			warn "port ${_port} is not usable (${_why}); set another MCP_HTTP_PORT in ${MCP_CONF_FILE} and run this installer again. ${MCP_APP} not started."
			return 0
		fi
		if ! rc-update show default | grep -q "^[[:space:]]*${MCP_APP}[[:space:]]"; then
			rc-update add "${MCP_APP}" default >/dev/null
		fi
		rc-service "${MCP_APP}" restart
		wait_for_mcp
	fi
}

main() {
	_start=1
	for _arg in "$@"; do
		case ${_arg} in
		--no-start) _start=0 ;;
		-h | --help)
			sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
			return 0
			;;
		*) die "unknown argument: ${_arg}" ;;
		esac
	done

	trap cleanup EXIT
	preflight
	load_instance_values
	install_packages
	ensure_user
	ensure_dirs
	if is_adopted; then
		log "The server is deployed by ha-deploy (${CC_PREFIX}/current): leaving its code, init script,"
		log "database, and service alone"
		install_conf
	else
		ensure_venv "${VENV}"
		install_code
		install_conf
		install_initd
		run_migrations
		if [ "${_start}" = 1 ]; then
			start_service
		fi
	fi
	# After the server is up, so a sidecar problem leaves an upgraded, running server behind.
	install_mcp
	if [ "${_start}" = 1 ]; then
		start_mcp_service
	else
		log "--no-start: the services are installed but neither enabled nor started"
	fi
	log "Done. Edit ${CC_CONF_FILE} with vim for the LAN range and Cloudflare Access settings,"
	log "and ${MCP_CONF_FILE} for the sidecar (docs/mcp-setup.md)."
}

# The tests source this file to exercise single functions.
if [ -z "${COUPON_CLIPPER_LIB_ONLY:-}" ]; then
	main "$@"
fi
