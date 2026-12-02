#!/bin/sh
# Install or upgrade the Coupon Clipper server on an Alpine host (OpenRC).
#
#   sh deploy/setup-coupon-clipper.sh [--no-start]
#
# Run as root from a checkout of the repo. Re-running it is an upgrade: it reinstalls the code,
# refreshes the init script, appends any conf.d keys that are missing, runs migrations, and
# restarts the service. It never overwrites existing data or config.
#
# Instance values (LAN range, Cloudflare Access settings, port) come from deploy/deploy.env,
# which is git-ignored (see deploy.env.example), and are used only for keys that conf.d lacks.
#
# --no-start installs everything but neither enables nor starts the service (used by CI).

set -eu

APP="coupon-clipper"
KNOWN_TAKEN_PORTS="8000 8765 8766 9000 8484 8485"
DEFAULT_PORT=8790
PORT_SCAN_SPAN=40
WAITRESS_SPEC="waitress>=3,<4"

: "${CC_PREFIX:=/opt/${APP}}"
: "${CC_DATA_DIR:=/var/lib/${APP}}"
: "${CC_LOG_DIR:=/var/log/${APP}}"
: "${CC_CONF_FILE:=/etc/conf.d/${APP}}"
: "${CC_INITD_FILE:=/etc/init.d/${APP}}"

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
SRC_DIR=$(cd "${SCRIPT_DIR}/.." && pwd)
VENV="${CC_PREFIX}/venv"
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

# merge_conf TEMPLATE TARGET
#
# Append the stanzas of TEMPLATE whose key is not set in TARGET, creating TARGET if it does not
# exist. A stanza is a run of non-blank lines holding one KEY="value" line and its comments.
# Existing lines are never touched. A CC_VALUE_<KEY> variable in the environment replaces the
# template value for a key that is being added. Names the keys it adds on stderr.
merge_conf() {
	_template=$1
	_target=$2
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
			install -m 0640 -o root -g "${APP}" "${_new}" "${_target}" 2>/dev/null ||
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

# port_problem PORT: print why the port cannot be used, or nothing if it is free.
port_problem() {
	if port_known_taken "$1"; then
		echo "known to be taken by another service on the app host"
	elif port_listening "$1"; then
		echo "already listening (ss -ltnp)"
	elif port_in_docker "$1"; then
		echo "published by a Docker container (docker ps)"
	fi
}

pick_port() {
	_requested=${COUPON_CLIPPER_PORT:-}
	if [ -n "${_requested}" ]; then
		case ${_requested} in
		*[!0-9]* | "") die "COUPON_CLIPPER_PORT must be a number, got '${_requested}'" ;;
		esac
		_why=$(port_problem "${_requested}")
		[ -z "${_why}" ] || die "port ${_requested} is not usable: ${_why}"
		echo "${_requested}"
		return 0
	fi
	_p=${DEFAULT_PORT}
	_end=$((DEFAULT_PORT + PORT_SCAN_SPAN))
	while [ "${_p}" -lt "${_end}" ]; do
		if [ -z "$(port_problem "${_p}")" ]; then
			echo "${_p}"
			return 0
		fi
		_p=$((_p + 1))
	done
	die "no free port between ${DEFAULT_PORT} and $((_end - 1)); set COUPON_CLIPPER_PORT in deploy.env"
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
	for f in coupon-clipper.initd coupon-clipper.confd; do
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

ensure_venv() {
	if [ -e "${VENV}" ] && ! "${VENV}/bin/python" -c 'pass' 2>/dev/null; then
		log "The virtualenv at ${VENV} is broken (a Python upgrade?); recreating it"
		rm -rf "${VENV}"
	fi
	if [ ! -d "${VENV}" ]; then
		_python=$(find_python) || die "Python 3.12 or newer is required and was not found"
		"${_python}" -m venv "${VENV}"
		log "Created virtualenv ${VENV} with $("${VENV}/bin/python" --version)"
	fi
}

install_code() {
	log "Installing the server and ${WAITRESS_SPEC}"
	TMP_DIR=$(mktemp -d)
	# Build from a copy so pip leaves no root-owned build directories in the checkout.
	cp -R "${SRC_DIR}/server" "${TMP_DIR}/server"
	"${VENV}/bin/pip" install --quiet --no-cache-dir --upgrade "${WAITRESS_SPEC}" "${TMP_DIR}/server"
	# The version number may not change between commits, so reinstall the code itself.
	"${VENV}/bin/pip" install --quiet --no-cache-dir --force-reinstall --no-deps "${TMP_DIR}/server"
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
	for _key in CF_ACCESS_TEAM_DOMAIN CF_ACCESS_AUD; do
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

main() {
	_start=1
	for _arg in "$@"; do
		case ${_arg} in
		--no-start) _start=0 ;;
		-h | --help)
			sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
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
	ensure_venv
	install_code
	install_conf
	install_initd
	run_migrations
	if [ "${_start}" = 1 ]; then
		start_service
	else
		log "--no-start: the service is installed but neither enabled nor started"
	fi
	log "Done. Edit ${CC_CONF_FILE} with vim for the LAN range and Cloudflare Access settings."
}

# The tests source this file to exercise single functions.
if [ -z "${COUPON_CLIPPER_LIB_ONLY:-}" ]; then
	main "$@"
fi
