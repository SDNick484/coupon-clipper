"""Offline checks on what ha-deploy's release mode reads from this repo.

``deploy/app.toml`` is the manifest, ``deploy/release/build.sh`` builds one release, and
``deploy/coupon-clipper.initd`` starts it. The real adopt, deploy, and rollback run in
``deploy/release/rehearse.sh`` (the CI ``release`` job). These tests need no network, no Alpine,
and no deployer; they keep the files in step with each other and with the installer.
"""

import re
import subprocess
import tomllib
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
DEPLOY = ROOT / "deploy"
MANIFEST = tomllib.loads((DEPLOY / "app.toml").read_text("utf-8"))
INSTALLER = (DEPLOY / "setup-coupon-clipper.sh").read_text("utf-8")
BUILD = (DEPLOY / "release" / "build.sh").read_text("utf-8")
INITD = (DEPLOY / "coupon-clipper.initd").read_text("utf-8")
REHEARSE = (DEPLOY / "release" / "rehearse.sh").read_text("utf-8")

# docs/contract.md in SDNick484/ha-deploy, schema 1. Any other key is refused there.
REQUIRED = {"schema", "service_user", "services", "init_scripts", "data_dirs", "build"}
OPTIONAL = {
    "apk_packages",
    "snapshot_exclude",
    "migrate",
    "cron",
    "health_timeout_s",
    "ignore_paths",
}


def code_lines(script: str) -> str:
    return "\n".join(ln for ln in script.splitlines() if not ln.lstrip().startswith("#"))


# The manifest ----------------------------------------------------------------------------------


def test_manifest_has_only_the_keys_of_schema_1():
    assert MANIFEST["schema"] == 1
    assert set(MANIFEST) >= REQUIRED
    assert set(MANIFEST) <= REQUIRED | OPTIONAL


def test_manifest_deploys_the_server_and_not_the_sidecar():
    assert MANIFEST["service_user"] == "coupon-clipper"
    assert MANIFEST["services"] == ["coupon-clipper"]
    assert MANIFEST["init_scripts"] == {"coupon-clipper": "deploy/coupon-clipper.initd"}
    assert MANIFEST["data_dirs"] == ["/var/lib/coupon-clipper"]
    assert MANIFEST["build"] == ["sh", "deploy/release/build.sh"]
    assert (ROOT / MANIFEST["build"][1]).is_file()
    assert (ROOT / MANIFEST["init_scripts"]["coupon-clipper"]).is_file()


def test_manifest_has_no_migrate_because_the_server_migrates_at_start():
    # test_db.py: test_app_start_up_migrates_its_database
    assert "migrate" not in MANIFEST


def test_manifest_holds_no_address():
    text = (DEPLOY / "app.toml").read_text("utf-8")
    assert not re.search(r"\d+\.\d+\.\d+\.\d+|localhost|127\.|:\d{2,5}\b", text)


def test_manifest_packages_are_the_installers_without_its_own_tools():
    match = re.search(r"^\tapk add --no-cache (.+) >/dev/null$", INSTALLER, re.MULTILINE)
    installed = set(match.group(1).split())
    # pip comes from ensurepip in the build, ss is the installer's port check, and a host that
    # runs ha-deploy already has OpenRC.
    installer_only = {"py3-pip", "iproute2-ss", "openrc"}
    assert installer_only <= installed
    assert set(MANIFEST["apk_packages"]) == installed - installer_only


def test_ignored_paths_exist_and_hold_nothing_a_release_needs():
    ignored = MANIFEST["ignore_paths"]
    assert len(ignored) == len(set(ignored))
    for path in ignored:
        assert (ROOT / path).exists(), path
        assert path == Path(path).as_posix(), path
    needed = [
        "deploy/app.toml",
        "deploy/coupon-clipper.initd",
        "deploy/release/build.sh",
        "server/pyproject.toml",
        "server/coupon_clipper",
        *(p.relative_to(ROOT).as_posix() for p in (ROOT / "server/coupon_clipper").rglob("*")),
    ]
    for need in needed:
        assert not any(need == path or need.startswith(f"{path}/") for path in ignored), need


def test_everything_in_deploy_is_either_deployed_or_ignored():
    deployed = {"deploy/app.toml", "deploy/coupon-clipper.initd", "deploy/release/build.sh"}
    # deploy.env is the owner's own file, ignored by git
    files = {p.relative_to(ROOT).as_posix() for p in DEPLOY.rglob("*") if p.is_file()}
    files.discard("deploy/deploy.env")
    ignored = {path for path in MANIFEST["ignore_paths"] if path.startswith("deploy/")}
    assert files == deployed | ignored


# The build -------------------------------------------------------------------------------------


def test_build_installs_the_same_waitress_as_the_installer():
    pin = re.compile(r'^WAITRESS_SPEC="(waitress[^"]+)"$', re.MULTILINE)
    assert pin.findall(BUILD) == pin.findall(INSTALLER) != []


def test_build_makes_a_venv_that_can_move_and_leaves_the_commit_to_the_deployer():
    code = code_lines(BUILD)
    assert 'python3 -m venv --copies "$HADEPLOY_OUT/venv"' in code
    assert "COMMIT" not in code
    assert ".ha-deploy" not in code


def test_build_refuses_to_run_without_an_output_directory(tmp_path):
    result = subprocess.run(
        ["/bin/sh", "deploy/release/build.sh"],
        cwd=ROOT,
        env={"PATH": "/usr/bin:/bin", "HOME": str(tmp_path)},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode != 0
    assert "HADEPLOY_OUT" in result.stderr


# The init script -------------------------------------------------------------------------------


@pytest.fixture
def start_command(tmp_path):
    """What the init script would start, with its /opt/coupon-clipper moved under tmp_path."""
    prefix = tmp_path / "opt"
    prefix.mkdir()
    assert INITD.count('prefix="/opt/coupon-clipper"') == 1
    script = tmp_path / "coupon-clipper.initd"
    script.write_text(INITD.replace("/opt/coupon-clipper", str(prefix)))

    def read(**conf: str) -> tuple[Path, str, list[str]]:
        result = subprocess.run(  # noqa: S603 - the repo's own init script
            ["/bin/sh", "-euc", '. "$0"; echo "$command"; echo "$command_args"', str(script)],
            env={"PATH": "/usr/bin:/bin", **conf},
            capture_output=True,
            text=True,
            check=True,
        )
        command, args = result.stdout.splitlines()
        return prefix, command, args.split()

    return read


def test_server_starts_as_python_m_waitress_from_the_installers_venv(start_command):
    prefix, command, args = start_command()
    assert command == f"{prefix}/venv/bin/python"
    assert args == [
        "-I",
        "-m",
        "waitress",
        "--host=0.0.0.0",
        "--port=8790",
        "--threads=4",
        "--max-request-body-size=8388608",
        "--call",
        "coupon_clipper.app:create_app",
    ]


def test_server_starts_from_the_current_release_when_there_is_one(start_command):
    prefix, _command, plain_args = start_command()
    release = prefix / "releases" / ("a" * 40)
    release.mkdir(parents=True)
    (prefix / "current").symlink_to(release)
    _prefix, command, args = start_command()
    assert command == f"{prefix}/current/venv/bin/python"
    assert args == plain_args


def test_settings_still_come_from_conf_d(start_command):
    _prefix, _command, args = start_command(
        COUPON_CLIPPER_BIND="127.0.0.1", COUPON_CLIPPER_PORT="8791", COUPON_CLIPPER_THREADS="2"
    )
    assert {"--host=127.0.0.1", "--port=8791", "--threads=2"} <= set(args)


def test_nothing_starts_the_server_through_a_console_script():
    for name in ("coupon-clipper.initd", "rehearse-in-alpine.sh", "release/rehearse.sh"):
        assert "bin/waitress-serve" not in code_lines((DEPLOY / name).read_text("utf-8")), name


# The rehearsal and CI --------------------------------------------------------------------------


def test_rehearsal_pins_the_deployer_to_a_full_commit():
    assert len(re.findall(r"^HA_DEPLOY_SHA=[0-9a-f]{40}$", REHEARSE, re.MULTILINE)) == 1
    assert "ha-deploy manifest-check $CHECKOUT/deploy/app.toml" in REHEARSE


def test_ci_runs_the_rehearsal_in_the_job_the_registry_waits_for():
    ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text("utf-8")
    job = ci.split("\n  release:\n", 1)[1]
    assert 'docker run --rm -v "$PWD:/src:ro" alpine:3.24 sh /src/deploy/release/rehearse.sh' in job
    assert "fetch-depth: 0" in job  # the deployer cannot fetch from a shallow clone
    # The check's name is the job's id: a `name:` would change what `checks=` has to say.
    assert not re.search(r"^    name:", job, re.MULTILINE)


def test_the_registry_line_names_checks_that_ci_has():
    ci = (ROOT / ".github" / "workflows" / "ci.yml").read_text("utf-8")
    images = re.search(r'^        image: \["(.+)", "(.+)"\]$', ci, re.MULTILINE).groups()
    assert "    name: Installer in ${{ matrix.image }}\n" in ci
    expected = ",".join(["release", *(f"Installer in {image}" for image in images)])
    for text in (REHEARSE, (ROOT / "README.md").read_text("utf-8")):
        assert re.findall(r'checks="([^"]*)"', text) == [expected]
