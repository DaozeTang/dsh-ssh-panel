/** Fixed, read-only, non-interactive probes. No caller data enters a command. */
const BASE = [
  "echo \"#platform\"",
  "printf \"sysname=%s\\n\" \"$(uname -s 2>/dev/null)\"",
  "if [ ! -r /proc/stat ] && [ ! -r /proc/meminfo ]; then echo \"#noproc\"; fi",
  "echo \"#boot\"",
  "cat /proc/sys/kernel/random/boot_id 2>/dev/null",
  "echo \"#cpu\"",
  "grep \"^cpu\" /proc/stat 2>/dev/null",
  "echo \"#mem\"",
  "grep -E \"^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SReclaimable|SwapTotal|SwapFree)\" /proc/meminfo 2>/dev/null",
  "echo \"#load\"",
  "cat /proc/loadavg 2>/dev/null",
  "echo \"#uptime\"",
  "cut -d. -f1 /proc/uptime 2>/dev/null",
  "echo \"#net\"",
  "cat /proc/net/dev 2>/dev/null"
].join("\n");

const META = [
  "echo \"#meta\"",
  "printf \"sysname=%s\\n\" \"$(uname -s 2>/dev/null)\"",
  "printf \"kernel=%s\\n\" \"$(uname -r 2>/dev/null)\"",
  "printf \"arch=%s\\n\" \"$(uname -m 2>/dev/null)\"",
  "printf \"host=%s\\n\" \"$(uname -n 2>/dev/null)\"",
  // WHO the session is, next to WHERE it is. id -un resolves the effective
  // login name (the passwd name, not the numeric uid), and HOME is the same
  // account's home as the exec channel sees it. Both print empty when the
  // shell cannot answer, and an empty value is dropped by the parser.
  "printf \"user=%s\\n\" \"$(id -un 2>/dev/null)\"",
  "printf \"home=%s\\n\" \"$HOME\"",
  "printf \"os=%s\\n\" \"$(grep \"^PRETTY_NAME=\" /etc/os-release 2>/dev/null | head -n 1 | cut -d= -f2-)\"",
  "printf \"model=%s\\n\" \"$(grep -m1 \"^model name\" /proc/cpuinfo 2>/dev/null | cut -d: -f2-)\"",
  "printf \"cores=%s\\n\" \"$(getconf _NPROCESSORS_ONLN 2>/dev/null)\""
].join("\n");

// GNU/BusyBox timeout is best-effort additional protection. It does not
// guarantee that a process waiting in uninterruptible I/O can be reaped.
const REMOTE_LIMIT = [
  "probe_run() {",
  "  if command -v timeout >/dev/null 2>&1; then timeout -k 1 2 \"$@\"; else \"$@\"; fi",
  "}"
].join("\n");

const GPU = [
  "echo \"#gpu\"",
  "if command -v nvidia-smi >/dev/null 2>&1; then",
  "  probe_run nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits 2>/dev/null || exit $?",
  "else echo \"#unavailable\"; fi"
].join("\n");

const PROCESSES = [
  "echo \"#procs\"",
  // Sort all processes before capping; report a failed ps outside the pipe.
  "({ probe_run ps -e -o pid=,pcpu=,pmem=,comm= 2>/dev/null || printf \"\\n#commandfailed\\n\" >&3; } | sort -k2,2rn -k3,3rn | head -n 200) 3>&1"
].join("\n");

const DISKS = ["echo \"#df\"", "probe_run df -P -k 2>/dev/null || exit $?"].join("\n");
const DISK_IO = ["echo \"#diskstats\"", "if [ -r /proc/diskstats ]; then cat /proc/diskstats 2>/dev/null || exit $?; else echo \"#unavailable\"; fi"].join("\n");

const ADDRESSES = [
  "if command -v ip >/dev/null 2>&1; then",
  "  echo \"#routesfour\"",
  "  probe_run ip -4 route show default 2>/dev/null | head -c 2048",
  "  printf \"\\n#routessix\\n\"",
  "  probe_run ip -6 route show default 2>/dev/null | head -c 2048",
  "  printf \"\\n\"",
  "  (",
  "    echo \"#addressesjson\"",
  "    if probe_run ip -j -details address show 2>/dev/null; then",
  "      printf \"\\n#addressesjsonok\\n\"",
  "    else",
  "      printf \"\\n#addressestext\\n\"",
  "      if probe_run ip -o address show 2>/dev/null; then printf \"\\n#addressestextok\\n\"; fi",
  "    fi",
  "  ) | head -c 8192",
  "  printf \"\\n\"",
  "else echo \"#unavailable\"; fi"
].join("\n");

const SECTIONS = Object.freeze({ base: BASE, identity: META, gpu: GPU, processes: PROCESSES, disks: DISKS, diskIo: DISK_IO, addresses: ADDRESSES });

export function buildProbeScript(kind = "base") {
  if (!Object.hasOwn(SECTIONS, kind)) throw new RangeError("Unknown monitor probe category");
  const limited = kind === "gpu" || kind === "processes" || kind === "disks" || kind === "addresses";
  return [`echo "#probe-${kind}"`, "LC_ALL=C; export LC_ALL", ...(limited ? [REMOTE_LIMIT] : []),
    SECTIONS[kind], "echo \"#end\""].join("\n") + "\n";
}

export function buildProbeCommand(kind = "base") {
  return "sh -c '" + buildProbeScript(kind).trimEnd() + "'";
}
