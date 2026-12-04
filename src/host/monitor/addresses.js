/** Address classification and defensively parsed Linux iproute2 inventory. */
import { BlockList, isIP } from "node:net";

function subnets(family, entries) {
  const list = new BlockList();
  for (const [network, length] of entries) list.addSubnet(network, length, family);
  return (address) => list.check(address, family);
}

const privateV4 = subnets("ipv4", [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16]]);
const sharedV4 = subnets("ipv4", [["100.64.0.0", 10]]);
const linkLocalV4 = subnets("ipv4", [["169.254.0.0", 16]]);
const loopbackV4 = subnets("ipv4", [["127.0.0.0", 8]]);
const specialV4 = subnets("ipv4", [
  ["0.0.0.0", 8], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]
]);
const privateV6 = subnets("ipv6", [["fc00::", 7]]);
const linkLocalV6 = subnets("ipv6", [["fe80::", 10]]);
const loopbackV6 = subnets("ipv6", [["::1", 128]]);
const globalV6 = subnets("ipv6", [["2000::", 3]]);
const specialV6 = subnets("ipv6", [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]);
const tailscaleV6 = subnets("ipv6", [["fd7a:115c:a1e0::", 48]]);

/** Classify a bare IP literal only. Public indicates address scope, not reachability. */
export function classifyIp(address) {
  if (typeof address !== "string" || address.includes("%")) return null;
  const family = isIP(address);
  if (family === 4) {
    if (privateV4(address)) return "private";
    if (sharedV4(address)) return "shared";
    if (linkLocalV4(address)) return "link-local";
    // Two globally reachable protocol anycasts in 192.0.0.0/24.
    if (address === "192.0.0.9" || address === "192.0.0.10") return "public";
    return loopbackV4(address) || specialV4(address) ? "special" : "public";
  }
  if (family === 6) {
    if (privateV6(address)) return "private";
    if (linkLocalV6(address)) return "link-local";
    return globalV6(address) && !specialV6(address) ? "public" : "special";
  }
  return null;
}

// The name-only fallbacks cover common VPN and container interfaces on old ip.
// Do not treat every software interface as virtual: a bridge or bond can be the LAN uplink.
const VIRTUAL_NAME = /^(?:docker\d*|br-[\da-f]+|veth[\w.-]*|virbr\d*(?:-nic)?|cni\d*|flannel(?:\.\d+)?|podman\d*|tun\d+|tap\d+|wg\d+|zt[\da-z]+|tailscale\d*)$/i;
const VIRTUAL_TYPES = new Set(["veth", "tun", "tap", "wireguard", "vxlan", "geneve", "gretap", "ip6gretap", "gre", "ip6gre", "ipip", "sit"]);

function addressRow(name, address, family, prefixLength, virtual = false) {
  if (typeof name !== "string" || !/^[^\s@/]{1,64}$/.test(name) || Array.from(name).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) || name === "lo") return null;
  let kind = classifyIp(address);
  if (kind === null || family !== isIP(address) || !Number.isInteger(prefixLength) || prefixLength < 0 || prefixLength > (family === 4 ? 32 : 128)) return null;
  if (family === 4 ? loopbackV4(address) : loopbackV6(address)) return null;
  if (/^tailscale\d*$/i.test(name) && (kind === "shared" || (family === 6 && tailscaleV6(address)))) kind = "tailscale";
  else if ((kind === "private" || kind === "public") && (virtual || VIRTUAL_NAME.test(name))) kind = "virtual";
  return { address: address.toLowerCase(), family, interface: name, prefixLength, kind };
}

function jsonAddresses(lines) {
  let decoded;
  try { decoded = JSON.parse(lines.join("\n")); } catch { return null; }
  if (!Array.isArray(decoded)) return null;
  const rows = [];
  for (const iface of decoded) {
    if (typeof iface?.ifname !== "string" || !Array.isArray(iface.addr_info)) return null;
    if (iface.link_type === "loopback" || (Array.isArray(iface.flags) && iface.flags.includes("LOOPBACK"))) continue;
    const virtual = VIRTUAL_TYPES.has(iface.linkinfo?.info_kind);
    for (const addr of iface.addr_info) {
      const family = addr?.family === "inet" ? 4 : addr?.family === "inet6" ? 6 : 0;
      if (family === 0 || addr.tentative === true || addr.dadfailed === true) continue;
      const row = addressRow(iface.ifname, addr.local, family, addr.prefixlen, virtual);
      if (row !== null) rows.push(row);
    }
  }
  return rows;
}

function textAddresses(lines) {
  const rows = [];
  for (const line of lines) {
    const match = /^\s*\d+:\s+([^\s@]+)(?:@[^\s]+)?\s+(inet6?)\s+([^\s/]+)(?:\/(\d+)|\s+peer\s+[^\s/]+\/(\d+))?(?:\s|$)/.exec(line);
    if (match === null) return null;
    if (/\b(?:tentative|dadfailed)\b/.test(line.slice(match[0].length))) continue;
    const family = match[2] === "inet" ? 4 : 6;
    const row = addressRow(match[1], match[3], family, Number(match[4] ?? match[5] ?? (family === 4 ? 32 : 128)));
    if (row !== null) rows.push(row);
  }
  return rows;
}

function routeMetrics(lines) {
  const ranks = new Map();
  for (const line of lines) {
    if (!/^default\s/.test(line) || /\blinkdown\b/.test(line)) continue;
    const metric = Number(/\bmetric\s+(\d+)/.exec(line)?.[1] ?? 0);
    if (!Number.isSafeInteger(metric)) continue;
    for (const [, device] of line.matchAll(/\bdev\s+(\S+)/g)) {
      ranks.set(device, Math.min(ranks.get(device) ?? Infinity, metric));
    }
  }
  return ranks;
}

const byString = (a, b) => a < b ? -1 : a > b ? 1 : 0;

/** Null means absent, unsupported, malformed or truncated; [] means a successful empty inventory. */
export function parseAddressSections(sections) {
  const rows = sections.has("addressesjsonok") ? jsonAddresses(sections.get("addressesjson") ?? [])
    : sections.has("addressestextok") ? textAddresses(sections.get("addressestext") ?? []) : null;
  if (rows === null) return null;
  const routes = { 4: routeMetrics(sections.get("routesfour") ?? []), 6: routeMetrics(sections.get("routessix") ?? []) };
  const rank = (row) => routes[row.family].get(row.interface) ?? Infinity;
  const unique = new Map(rows.map((row) => [JSON.stringify([row.interface, row.address, row.prefixLength]), row]));
  return Array.from(unique.values()).sort((a, b) => rank(a) - rank(b) || a.family - b.family
    || byString(a.interface, b.interface) || byString(a.address, b.address) || a.prefixLength - b.prefixLength);
}
