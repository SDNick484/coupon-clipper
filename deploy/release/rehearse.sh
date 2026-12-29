#!/bin/sh
# CI: rehearse ha-deploy's release mode against this repo, with the real deployer, in a
# throwaway Alpine container of the deploy host's release.
#
#   docker run --rm -v "$PWD:/src:ro" alpine:3.24 sh /src/deploy/release/rehearse.sh
#
# It installs ha-deploy (pinned below), then:
#   0. runs the plain install (deploy/setup-coupon-clipper.sh), which starts the server and the MCP
#      sidecar, and puts a marker in /etc/conf.d/coupon-clipper and in /var/lib/coupon-clipper;
#      /healthz reports the commit under test (A)
#   1. adopts the running install into release mode at A: `ha-deploy manifest-check` passes, the
#      build runs unprivileged, the server restarts from /opt/coupon-clipper/current, /healthz
#      reports A, and the markers survive
#   2. deploys a second commit (B) and sees /healthz report B
#   3. deploys a commit that cannot start (C) and sees the deployer put B back by itself
#   4. removes what the plain install left in /opt/coupon-clipper and checks that the server and
#      the coupon-clipper command need only `current`; then runs the installer again and checks
#      that it left the releases and the server alone
# The MCP sidecar is the real one, and is not in the manifest. After every step it must answer its
# own /healthz and read the server as its own user, and it must have restarted with the server.
# Prints "ALL OK" last. It tests the commit that is checked out (HEAD), not uncommitted changes.
# What it cannot show: OpenRC as PID 1, the real network and tunnel, and the real settings and data.
set -eu

# The ha-deploy commit this was written against (docs/contract.md, schema 1). Bump it with the
# contract.
HA_DEPLOY_REPO=https://github.com/SDNick484/ha-deploy
HA_DEPLOY_SHA=0937d9738b5f4f50d03361e2a17309cc462715c3

ID=coupon-clipper
SERVICE=coupon-clipper
SVC_USER=coupon-clipper
DEST=/opt/coupon-clipper
CONF=/etc/conf.d/coupon-clipper
DATA=/var/lib/coupon-clipper
LOG=/var/log/coupon-clipper/coupon-clipper.log
MCP=coupon-clipper-mcp
MCP_PREFIX=/opt/coupon-clipper-mcp
MCP_CONF=/etc/conf.d/coupon-clipper-mcp
MCP_LOG=/var/log/coupon-clipper-mcp.log
CHECKOUT=/srv/apps/coupon-clipper
ORIGIN=/srv/origin/coupon-clipper.git
WORK=/srv/origin/work
STATE=/var/lib/ha-deploy-status/$ID.json

step() { printf '\n==== %s\n' "$*"; }
dump() {
	# shellcheck disable=SC2012  # newest two by mtime; the deployer names these logs
	for f in $(ls -t /var/log/ha-deploy/$ID/*.log 2>/dev/null | head -n 2); do
		printf '\n---- %s\n' "$f"
		tail -n 60 "$f"
	done
	for f in "$LOG" "$MCP_LOG" "$STATE"; do
		[ -f "$f" ] && {
			printf '\n---- %s\n' "$f"
			tail -n 30 "$f"
		}
	done
	return 0
}
fail() {
	printf '\nFAIL: %s\n' "$*" >&2
	echo "::error title=Release rehearsal failed::$*"
	dump
	exit 1
}
ok() { printf 'ok: %s\n' "$*"; }
as_deploy() { su -s /bin/sh deploy -c "cd / && $*"; }
git_deploy() { as_deploy "git -c user.name=Rehearsal -c user.email=rehearsal@example.com $*"; }
as_service() { su -s /bin/sh $SVC_USER -c "cd / && $*"; }
conf_value() { sed -n "s/^$2=\"\(.*\)\"/\1/p" "$1"; }
# json_field URL FIELD: a field of the JSON at URL, or nothing
json_field() {
	curl -s -m 5 "$1" 2>/dev/null |
		python3 -c 'import json, sys; print(json.load(sys.stdin).get(sys.argv[1]) or "")' "$2" 2>/dev/null || true
}
health_commit() { json_field "$HEALTH" commit; }
wait_commit() {
	for _ in $(seq 150); do
		[ "$(health_commit)" = "$1" ] && return 0
		sleep 0.2
	done
	return 1
}
state() { python3 -c 'import json, sys; print(eval(sys.argv[2], {"s": json.load(open(sys.argv[1]))}))' "$STATE" "$1"; }

# pid_of MODULE: the process running `<python> -I -m MODULE`, from /proc (busybox ps cuts long
# command lines short). The supervisor's own command line holds the same words, so match argv[0].
pid_of() {
	for d in /proc/[0-9]*; do
		if tr '\0' ' ' <"$d/cmdline" 2>/dev/null | grep -q "^[^ ]*/venv/bin/python -I -m $1\( \|\$\)"; then
			echo "${d#/proc/}"
			return 0
		fi
	done
	return 0
}
server_pid() { pid_of waitress; }
mcp_pid() { pid_of coupon_clipper_mcp.http; }
# The interpreter the server was started with (its argv[0]).
server_argv0() {
	pid=$(server_pid)
	[ -z "$pid" ] || tr '\0' '\n' <"/proc/$pid/cmdline" | sed -n 1p
}
# The file that interpreter really is (`current` resolved when it started). Read as the service
# user: without CAP_SYS_PTRACE, root may not read another user's /proc/<pid>/exe.
server_exe() {
	pid=$(server_pid)
	[ -z "$pid" ] || as_service "readlink /proc/$pid/exe" 2>/dev/null || true
}
# runs_release SHA WHAT: the server was started through `current`, and runs that release's python.
runs_release() {
	[ "$(server_argv0)" = "$DEST/current/venv/bin/python" ] || fail "$2: the server was started as '$(server_argv0)'"
	case $(server_exe) in
	"$DEST/releases/$1/venv/bin/"*) ;;
	*) fail "$2: the server runs '$(server_exe)', expected releases/$1" ;;
	esac
}
markers_intact() {
	grep -q '^# rehearsal marker$' $CONF || fail "$1 lost the marker in $CONF"
	[ "$(cat $DATA/marker)" = marker ] || fail "$1 lost the marker in $DATA"
	[ -s $DATA/coupon-clipper.db ] || fail "$1 lost the database in $DATA"
}
# mcp_answers WHAT: the sidecar is up and healthy (which needs a 200 from the server's /healthz), it
# reads the server as its own user, and it is not the process the last call saw.
MCP_PID=""
mcp_answers() {
	for _ in $(seq 100); do
		[ "$(json_field "$MCP_HEALTH" status)" = ok ] && break
		sleep 0.2
	done
	[ "$(json_field "$MCP_HEALTH" status)" = ok ] || fail "$1: the sidecar's /healthz does not say ok"
	rc-service $MCP status >/dev/null 2>&1 || fail "$1: OpenRC says the sidecar is not started"
	su -s /bin/sh -c "cd / && $MCP_PREFIX/venv/bin/python -I -c 'import sys; from coupon_clipper_mcp.client import CouponClipperClient as C; assert \"freshness\" in C(sys.argv[1]).get(\"/api/v1/summary\")' ${HEALTH%/healthz}" $MCP ||
		fail "$1: the sidecar's user could not read the server's summary"
	pid=$(mcp_pid)
	if [ -z "$pid" ] || [ "$pid" = "$MCP_PID" ]; then
		fail "$1: the sidecar did not restart with the server (pid '$pid')"
	fi
	MCP_PID=$pid
}
# What is in DEST, as one line: "current releases " once the plain install's files are gone.
dest_holds() { find $DEST -mindepth 1 -maxdepth 1 | sed "s#^$DEST/##" | sort | tr '\n' ' '; }
# Everything about the releases that the installer must not change.
releases_print() {
	readlink $DEST/current
	find $DEST/releases -exec stat -c '%n %F %s %Y %a %U:%G' {} + | sort
}

step "What the host already has: OpenRC, git, curl"
apk add --no-cache openrc git curl python3 >/dev/null
# OpenRC in a container: it needs to believe it has booted, and that the network (which the
# services `need`) is provided by the host
printf 'rc_sys="docker"\nrc_provide="loopback net"\n' >>/etc/rc.conf
mkdir -p /run/openrc /etc/logrotate.d && touch /run/openrc/softlevel

step "ha-deploy at ${HA_DEPLOY_SHA%"${HA_DEPLOY_SHA#???????}"}"
git clone -q "$HA_DEPLOY_REPO" /tmp/ha-deploy
git -C /tmp/ha-deploy -c advice.detachedHead=false checkout -q "$HA_DEPLOY_SHA"
sh /tmp/ha-deploy/install.sh >/tmp/ha-deploy-install.log 2>&1 || {
	cat /tmp/ha-deploy-install.log
	fail "ha-deploy's install.sh failed"
}

step "The repo: A is the commit under test, B is a good change, C cannot start"
A=$(git -c safe.directory=/src -C /src rev-parse HEAD)
# The deployer fetches from a clone of /src, and git does not fetch from a shallow clone
[ "$(git -c safe.directory=/src -C /src rev-parse --is-shallow-repository)" = false ] ||
	fail "/src is a shallow clone: check it out with its whole history (fetch-depth: 0)"
install -d -o deploy -g deploy /srv/origin /srv/apps
git -c safe.directory='*' clone -q --bare file:///src "$ORIGIN"
chown -R deploy:deploy "$ORIGIN"
git_deploy "clone -q $ORIGIN $WORK"
git_deploy "-C $WORK checkout -q -B main $A"
# B's build also records who ran it
as_deploy "echo 'id -un >\"\$HADEPLOY_OUT/built-by\"' >>$WORK/deploy/release/build.sh"
as_deploy "echo '# rehearsal: release B' >>$WORK/server/coupon_clipper/__init__.py"
git_deploy "-C $WORK commit -q -am B"
B=$(as_deploy "git -C $WORK rev-parse HEAD")
as_deploy "echo 'raise SystemExit(\"rehearsal: release C cannot start\")' >$WORK/server/coupon_clipper/app.py"
git_deploy "-C $WORK commit -q -am C"
C=$(as_deploy "git -C $WORK rev-parse HEAD")
git_deploy "-C $WORK push -q -f $ORIGIN $A:refs/heads/main"
git_deploy "clone -q -b main $ORIGIN $CHECKOUT"
# The build verb takes no source from the deploy user: it fetches the repository the registry pins
# from GitHub itself. B and C exist only here, so root's git configuration sends that URL to ORIGIN
# (the deployer's own container test does the same).
git config --system "url.file://$ORIGIN.insteadOf" https://github.com/SDNick484/coupon-clipper.git
git config --system --add safe.directory "$ORIGIN"
echo "A=$A B=$B C=$C"

step "0. the plain install, running, with a marker in the settings and in the data"
# The sidecar starts only once it has its public host and Access settings. Nothing here asks
# Cloudflare for anything: no request carries an assertion.
cat >/tmp/deploy.env <<'ENV'
MCP_PUBLIC_HOSTS="mcp.example.com"
CF_ACCESS_TEAM_DOMAIN="team.example.cloudflareaccess.com"
MCP_CF_ACCESS_AUD="example-mcp-aud"
MCP_ALLOWED_EMAILS="user@example.com"
ENV
run_installer() { DEPLOY_ENV=/tmp/deploy.env sh /src/deploy/setup-coupon-clipper.sh >"$1" 2>&1; }
run_installer /tmp/setup-0.log || {
	cat /tmp/setup-0.log
	fail "the installer failed"
}
HEALTH=http://127.0.0.1:$(conf_value $CONF COUPON_CLIPPER_PORT)/healthz
MCP_HEALTH=http://127.0.0.1:$(conf_value $MCP_CONF MCP_HTTP_PORT)/healthz
echo '# rehearsal marker' >>$CONF
as_service "echo marker >$DATA/marker"
wait_commit "$A" || fail "the plain install does not report A on $HEALTH ('$(health_commit)')"
[ "$(server_argv0)" = $DEST/venv/bin/python ] || fail "the plain install runs '$(server_argv0)'"
mcp_answers "after the plain install"
# Through the tunnel and with no login: /healthz gives its two fields, everything else is refused.
curl -s -H 'Cf-Ray: x' "$HEALTH" | python3 -c 'import json, sys; assert json.load(sys.stdin) == {"status": "ok", "commit": sys.argv[1]}' "$A" ||
	fail "without a login /healthz says: $(curl -s -H 'Cf-Ray: x' "$HEALTH")"
for path in /api/v1/schema-version /api/v1/summary /; do
	code=$(curl -s -o /dev/null -w '%{http_code}' -H 'Cf-Ray: x' "${HEALTH%/healthz}$path")
	[ "$code" = 401 ] || fail "without a login $path answers $code, expected 401"
done
# A host installed before this repo had a manifest has an older init script, which does not know
# `current`: adoption has to replace it.
# shellcheck disable=SC2016  # the init script's own variable, not this shell's
sed -i 's#release="${prefix}/current"#release="${prefix}"#' /etc/init.d/$SERVICE
if cmp -s /etc/init.d/$SERVICE /src/deploy/coupon-clipper.initd; then fail "could not write the older init script"; fi
ok "the installer's server runs from $DEST/venv and reports A, and the sidecar answers"

step "1. adopt at A, over the running plain install"
cat >/etc/ha-deploy/projects.conf <<REG
$ID name="Coupon Clipper" mode=release repo=SDNick484/coupon-clipper src=$CHECKOUT dest=$DEST service=$SERVICE user=$SVC_USER health=$HEALTH checks="release,Installer in alpine:3.22,Installer in alpine:3.24"
REG
/opt/ha-deploy/bin/ha-deploy-root sync-doas
as_deploy "ha-deploy manifest-check $CHECKOUT/deploy/app.toml" || fail "deploy/app.toml is not a valid manifest"
as_deploy "ha-deploy manifest-check $CHECKOUT/deploy/app.toml --project $ID" || fail "deploy/app.toml is outside the registry pins"
if id deploy-build-$ID >/dev/null 2>&1; then fail "the build user exists before the first build"; fi
as_deploy "ha-deploy adopt $ID --sha $A" || fail "adopt failed"
wait_commit "$A" || fail "health reports '$(health_commit)' after adopt, expected A"
[ "$(readlink -f $DEST/current)" = "$DEST/releases/$A" ] || fail "current points at $(readlink -f $DEST/current)"
runs_release "$A" "after adopt"
[ "$(id -u deploy-build-$ID)" -gt 0 ] || fail "the build did not run as its own unprivileged user"
[ "$(state 's["result"]')" = adopted ] || fail "state file result is $(state 's["result"]')"
[ "$(sed -n 1p $DEST/current/COMMIT)" = "$A" ] || fail "COMMIT in the release is not A"
cmp -s /etc/init.d/$SERVICE $DEST/current/deploy/coupon-clipper.initd || fail "adopt did not install the release's init script"
markers_intact adopt
mcp_answers "after adopt"
ok "adopted: the server runs releases/A, health reports A, the markers survive, and the sidecar answers"

step "2. deploy B"
git_deploy "-C $WORK push -q $ORIGIN $B:refs/heads/main"
as_deploy "ha-deploy run $ID deploy" >/dev/null || fail "deploy of B failed"
wait_commit "$B" || fail "health reports '$(health_commit)', expected B"
runs_release "$B" "after the deploy of B"
[ "$(state '(s["result"], s["running"], s["previous"])')" = "('deployed', '$B', '$A')" ] || fail "state file after B: $(state 's')"
[ "$(cat $DEST/current/built-by)" = deploy-build-$ID ] || fail "B was built by '$(cat $DEST/current/built-by)'"
loose=$(find $DEST/releases $DEST/current ! -type l \( ! -user root -o -perm -0020 -o -perm -0002 \) | head -n 5)
[ -z "$loose" ] || fail "not root-owned, or writable by others, in a release: $loose"
markers_intact "the deploy of B"
mcp_answers "after the deploy of B"
ok "deployed B: health reports B, the server runs releases/B, and the sidecar answers"

step "3. deploy C, which cannot start: the deployer must put B back"
git_deploy "-C $WORK push -q $ORIGIN $C:refs/heads/main"
if as_deploy "ha-deploy run $ID deploy" >/dev/null; then fail "deploy of C reported success"; fi
wait_commit "$B" || fail "health reports '$(health_commit)' after the rollback, expected B"
runs_release "$B" "after the rollback"
[ "$(state 's["result"]')" = rolled_back ] || fail "state file result is $(state 's["result"]')"
[ "$(state '"'"$C"'" in s["bad"]')" = True ] || fail "C is not on the state file's bad list"
markers_intact "the rollback"
mcp_answers "after the rollback"
ok "C was rolled back: health reports B, C is marked bad, the markers survive, and the sidecar answers"

step "4. without what the plain install left in $DEST: a restart, the command, and the installer again"
find $DEST -mindepth 1 -maxdepth 1 ! -name releases ! -name current -exec rm -rf {} +
[ "$(dest_holds)" = "current releases " ] || fail "$DEST holds: $(dest_holds)"
rc-service $SERVICE restart >/dev/null
wait_commit "$B" || fail "after a restart health reports '$(health_commit)', expected B"
runs_release "$B" "after a restart"
mcp_answers "after a restart"
as_service "$DEST/current/venv/bin/python -I -m coupon_clipper.cli migrate" | grep -q '^schema version [1-9]' ||
	fail "the coupon-clipper command does not run from $DEST/current"
ok "the server, the sidecar, and the coupon-clipper command need only $DEST/current"

before=$(releases_print)
pid_before=$(server_pid)
run_installer /tmp/setup-4.log || {
	cat /tmp/setup-4.log
	fail "the installer failed on an adopted host"
}
grep -q 'deployed by ha-deploy' /tmp/setup-4.log || fail "the installer did not say the server is deployed by ha-deploy"
[ "$(releases_print)" = "$before" ] || fail "the installer changed $DEST/releases or $DEST/current"
[ "$(dest_holds)" = "current releases " ] || fail "the installer wrote into $DEST: $(dest_holds)"
cmp -s /etc/init.d/$SERVICE $DEST/current/deploy/coupon-clipper.initd || fail "the installer replaced the init script"
[ "$(server_pid)" = "$pid_before" ] || fail "the installer restarted the server"
[ "$(sed -n 1p $MCP_PREFIX/COMMIT)" = "$A" ] || fail "the installer did not stamp the sidecar with the commit it installed"
markers_intact "the installer"
mcp_answers "after the installer"
ok "the installer upgraded the sidecar and left the releases, the init script, and the server alone"

rc-service $MCP stop >/dev/null
rc-service $SERVICE stop >/dev/null
printf '\nALL OK\n'
