import { t } from "../../i18n/core.js";
import { fail } from "../../rpc/envelope.js";
import { DEFAULT_HOST_KEY_MODE } from "../ssh/hostkey.js";

export function profileRouteChanged() {
  return fail("profile-route-changed", t("连接期间服务器或跳板配置已更改，请重新连接。"));
}

function sameEndpoint(live, saved) {
  return saved !== undefined && live.host === saved.host && live.username === saved.username
    && (live.port ?? 22) === (saved.port ?? 22)
    && (live.hostKeyMode ?? DEFAULT_HOST_KEY_MODE) === (saved.hostKeyMode ?? DEFAULT_HOST_KEY_MODE);
}

/** Match the transport actually dialed to the route the saved resource names now. */
export function findReusableProfileConnection(connections, profileId, profiles) {
  const profile = profiles.get(profileId);
  if (profile === undefined) return null;
  const hops = (profile.proxyJump ?? []).map((hop) => hop.profileId ? profiles.get(hop.profileId) : hop);
  for (const live of connections) {
    if (live.profileId !== profileId || live.ephemeralProfileRoute || live.closing || live.connecting || live.dead) continue;
    if (!sameEndpoint(live, profile) || (live.connectConfig?.agentForward === true) !== (profile.agentForward === true)) continue;
    const liveHops = live.proxyJump ?? [];
    if (liveHops.length === hops.length && liveHops.every((hop, index) => sameEndpoint(hop, hops[index]))) return live;
  }
  return null;
}
