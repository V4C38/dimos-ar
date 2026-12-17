#!/usr/bin/env bash
# Shared shell helpers for launcher/scripts/setup.sh and launcher/scripts/start.sh.
# Source this file; do not execute directly.
print_color() {
  local fd="$1" color="$2" message="$3"
  case "${DIMOS_AR_FORCE_COLOR:-}" in
    ""|0|false|FALSE|False)
      if [[ ! -t "${fd}" ]]; then printf '%s\n' "${message}" >&"${fd}"; return; fi
      ;;
  esac
  printf '\033[%sm%s\033[0m\n' "${color}" "${message}" >&"${fd}"
}

python_has_dimos() {
  local py="${1:-}"
  [[ -n "${py}" && -x "${py}" ]] || return 1
  "${py}" -c "import dimos" >/dev/null 2>&1
}

# uv environments do not necessarily include pip. Install into the selected
# interpreter without requiring pip to have been seeded when it was created.
python_pip_install() {
  local py="$1"
  shift
  if "${py}" -m pip --version >/dev/null 2>&1; then
    "${py}" -m pip install "$@"
  elif command -v uv >/dev/null 2>&1; then
    uv pip install --python "${py}" "$@"
  else
    "${py}" -m ensurepip --upgrade
    "${py}" -m pip install "$@"
  fi
}

# Prints missing | stale | installed. The development launcher requires an
# editable install of this project with its current version and entry points.
python_dimos_ar_status() {
  local py="${1:-}" project="$2"
  [[ -n "${py}" && -x "${py}" ]] || {
    printf '%s\n' "missing"
    return 1
  }
  "${py}" -P - "${project}" <<'PY'
import json
import sys
import tomllib
from importlib.metadata import PackageNotFoundError, distribution
from pathlib import Path
from urllib.parse import unquote, urlsplit

root = Path(sys.argv[1]).resolve()
with (root / "pyproject.toml").open("rb") as stream:
    project = tomllib.load(stream)["project"]

try:
    installed = distribution(project["name"])
except PackageNotFoundError:
    print("missing")
    raise SystemExit(1)

try:
    origin = json.loads(installed.read_text("direct_url.json") or "{}")
    url = urlsplit(origin.get("url", ""))
    from_current_checkout = (
        origin.get("dir_info", {}).get("editable") is True
        and url.scheme == "file"
        and url.netloc in ("", "localhost")
        and Path(unquote(url.path)).resolve() == root
    )
except (AttributeError, TypeError, ValueError):
    from_current_checkout = False

group = "dimos.blueprints"
blueprints = {ep.name: ep.value for ep in installed.entry_points if ep.group == group}
if (
    installed.version == project["version"]
    and from_current_checkout
    and blueprints == project["entry-points"][group]
):
    try:
        import dimos.ar
    except ImportError:
        pass
    else:
        if dimos.ar.__file__ and Path(dimos.ar.__file__).resolve().parent == root / "dimos/ar":
            print("installed")
            raise SystemExit(0)
print("stale")
raise SystemExit(1)
PY
}

python_has_dimos_ar() {
  python_dimos_ar_status "$@" >/dev/null
}

print_dimos_ar_install_help() {
  local py="$1" project="$2"
  echo "Install the current checkout using Install in the launcher or run:" >&2
  printf '  %q -m pip install -e %q\n' "${py}" "${project}[dev]" >&2
  printf '  uv pip install --python %q -e %q  # if pip is unavailable\n' "${py}" "${project}[dev]" >&2
}

# Resolve a path to an absolute form without ".." segments (for UI / logs).
resolve_abs_path() {
  local p="${1:-}"
  local dir=""
  local base=""
  [[ -n "${p}" ]] || return 1
  if [[ -e "${p}" || -L "${p}" ]]; then
    dir="$(cd "$(dirname "${p}")" && pwd -P)"
    base="$(basename "${p}")"
    printf '%s\n' "${dir}/${base}"
    return 0
  fi
  # Non-existent path: still normalize parent if possible.
  if dir="$(cd "$(dirname "${p}")" 2>/dev/null && pwd -P)"; then
    printf '%s\n' "${dir}/$(basename "${p}")"
    return 0
  fi
  printf '%s\n' "${p}"
}

find_dimos_python() {
  local root="${1:-${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}}"
  local candidates=()
  local system_python=""
  local py

  if [[ -n "${DIMOS_PYTHON:-}" ]]; then
    if [[ ! -x "${DIMOS_PYTHON}" ]]; then
      echo "DIMOS_PYTHON is not executable: ${DIMOS_PYTHON}" >&2
      return 2
    fi
    if python_has_dimos "${DIMOS_PYTHON}"; then
      resolve_abs_path "${DIMOS_PYTHON}"
      return 0
    fi
    echo "DIMOS_PYTHON does not have the 'dimos' package installed: ${DIMOS_PYTHON}" >&2
    return 2
  fi

  candidates=(
    "${root}/../dimos/.venv/bin/python3"
    "${root}/../../dimos/.venv/bin/python3"
    "${root}/dimos-ar/.venv/bin/python3"
  )

  # Also search ordinary project folders below the user's home directory. dimOS
  # installs are often kept beside this repository, under a user-chosen parent.
  if [[ -n "${HOME:-}" ]]; then
    candidates+=("${HOME}"/*/.venv/bin/python3 "${HOME}"/*/.venv/bin/python)
    candidates+=("${HOME}"/*/*/.venv/bin/python3 "${HOME}"/*/*/.venv/bin/python)
    candidates+=("${HOME}"/*/*/*/.venv/bin/python3 "${HOME}"/*/*/*/.venv/bin/python)
  fi

  for py in "${candidates[@]}"; do
    if python_has_dimos "${py}"; then
      resolve_abs_path "${py}"
      return 0
    fi
  done

  system_python="$(command -v python3 2>/dev/null || true)"
  if python_has_dimos "${system_python}"; then
    resolve_abs_path "${system_python}"
    return 0
  fi

  return 1
}

print_dimos_python_help() {
  local root="${1:-${ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}}"
  local system_python
  system_python="$(command -v python3 2>/dev/null || echo "python3")"

  cat >&2 <<EOF
Could not find a Python interpreter with the 'dimos' package installed.

Tried:
  - ${root}/../dimos/.venv/bin/python3
  - ${root}/../../dimos/.venv/bin/python3
  - ${root}/dimos-ar/.venv/bin/python3
  - ${system_python}

Fix one of these, then retry:
  - Set DIMOS_PYTHON=/path/to/dimos/.venv/bin/python3
  - Run ./launcher/scripts/setup.sh and point it at your dimOS install
  - Install dimos-ar into your dimOS venv manually:
      cd "${root}/dimos-ar" && /path/to/dimos/.venv/bin/python3 -m pip install -e ".[dev]"
EOF
}

detect_lan_ip() {
  local iface=""
  local ip=""
  local candidate=""
  local probe_python="${DIMOS_PYTHON:-${PYTHON:-}}"

  # The UDP connect only asks the OS for its default-route source address;
  # it sends no packets and works on both Linux and macOS.
  if [[ -z "${probe_python}" ]]; then
    probe_python="$(command -v python3 2>/dev/null || true)"
  fi
  if [[ -n "${probe_python}" ]]; then
    ip="$("${probe_python}" - <<'PY' 2>/dev/null || true
import socket

try:
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.connect(("8.8.8.8", 80))
        address = sock.getsockname()[0]
        if address and not address.startswith("127."):
            print(address)
except OSError:
    pass
PY
)"
    if [[ -n "${ip}" ]]; then
      printf '%s\n' "${ip}"
      return 0
    fi
  fi

  # Native fallbacks for machines without an available Python route probe.
  ip="$(ip -4 route get 8.8.8.8 2>/dev/null | awk '{for(i=1;i<NF;i++) if($i=="src") {print $(i+1); exit}}' || true)"
  if [[ -n "${ip}" ]]; then
    printf '%s\n' "${ip}"
    return 0
  fi

  iface="$(route -n get default 2>/dev/null | awk '/interface:/{print $2}' || true)"
  if [[ -n "${iface}" ]]; then
    ip="$(ipconfig getifaddr "${iface}" 2>/dev/null || true)"
    if [[ -n "${ip}" ]]; then
      printf '%s\n' "${ip}"
      return 0
    fi
  fi

  for candidate in en0 en1 en2 en3 en4 en5 en6 en7 en8 en9; do
    ip="$(ipconfig getifaddr "${candidate}" 2>/dev/null || true)"
    if [[ -n "${ip}" ]]; then
      printf '%s\n' "${ip}"
      return 0
    fi
  done

  printf '%s\n' "unknown"
}

# True when OPENAI_API_KEY is non-empty in the environment or launcher/.env.
openai_api_key_is_set() {
  local root="${1:-${ROOT:-}}"
  local env_file=""
  [[ -n "${OPENAI_API_KEY:-}" ]] && return 0
  for env_file in "${root}/launcher/.env" "${root}/.env"; do
    [[ -f "${env_file}" ]] || continue
    grep -qE '^[[:space:]]*OPENAI_API_KEY=[[:space:]]*[^[:space:]#]+' "${env_file}" 2>/dev/null && return 0
  done
  return 1
}

# Exit 0 when https://api.openai.com responds within timeout (401/200 = reachable).
# Exit 1 on DNS failure, connect timeout, or TLS error.
openai_api_reachable() {
  local connect_s="${1:-10}"
  local max_s="${2:-15}"
  local code=""
  if ! command -v curl >/dev/null 2>&1; then
    return 1
  fi
  code="$(curl -sS -o /dev/null -w '%{http_code}' \
    --connect-timeout "${connect_s}" --max-time "${max_s}" \
    https://api.openai.com/v1/models 2>/dev/null)" || return 1
  # 401 = reachable, no/invalid auth; 200 = reachable with valid auth if header added later
  [[ "${code}" == "401" || "${code}" == "200" ]]
}
