import { isIP } from "node:net";
import { fail } from "../../rpc/envelope.js";
import { t } from "../../i18n/core.js";
import { classifyIp } from "../monitor/addresses.js";
import { networkTransportId } from "./network-transport.js";

const MAX_BODY_BYTES = 128;
const EXEC_TIMEOUT_MS = 4000;

// No client-supplied URL or command. -q is first so ~/.curlrc cannot change
// the URL, redirect policy or output. This is run only by the explicit RPC.
export const PUBLIC_EGRESS_COMMAND = "curl -q --silent --show-error --fail --proto =https --connect-timeout 2 --max-time 3 --max-filesize 128 --retry 0 --write-out '\\n%{http_code}' --url https://api64.ipify.org/";

const bad = (code, message) => ({ ok: false, error: fail(code, message) });
const connectionChanged = () => bad("connection-lost", t("SSH 连接已改变，请刷新状态后重新检测。"));

export const withPublicEgress = (Base) => class extends Base {
  #egressInFlight = new WeakMap();

  async detectPublicEgress(request) {
    if (typeof request?.connectionId !== "string" || request.connectionId.length === 0 || request.connectionId.length > 128
      || typeof request.networkTransportId !== "string" || request.networkTransportId.length !== 36) {
      return bad("invalid-request", t("请从服务器状态面板发起公网出口检测。"));
    }
    const selected = this.resolveConnection(request.connectionId);
    if (!selected.ok) return selected;
    const { connectionId, connection } = selected;
    const client = connection.client;
    const current = () => client != null && connection.client === client && connection.dead !== true
      && connection.closing !== true && this.connections.get(connectionId) === connection;
    if (!current() || request.networkTransportId !== networkTransportId(client)) return connectionChanged();

    if (this.#egressInFlight.has(client)) return this.#egressInFlight.get(client);
    const run = this.#readPublicEgress(client, current);
    this.#egressInFlight.set(client, run);
    try {
      return await run;
    } finally {
      this.#egressInFlight.delete(client);
    }
  }

  async #readPublicEgress(client, current) {
    let exec;
    try {
      // Include the newline and the final HTTP status appended by curl.
      exec = await this.collectExecOutput(client, PUBLIC_EGRESS_COMMAND, EXEC_TIMEOUT_MS, MAX_BODY_BYTES + 4);
    } catch {
      if (!current()) return connectionChanged();
      return bad("egress-failed", t("无法从服务器发起公网出口检测。"));
    }
    if (!current()) return connectionChanged();
    if (exec.exitCode === 127) return bad("egress-unavailable", t("远端未安装 curl，无法检测公网出口。"));
    if (exec.timedOut || exec.exitCode === 28) return bad("egress-timeout", t("公网出口检测超时。"));
    if (exec.exitCode !== 0 || exec.streamError || exec.truncated || !exec.stdout.endsWith("\n200")) {
      return bad("egress-failed", t("公网出口检测未收到有效响应。"));
    }
    const address = exec.stdout.slice(0, -4).trim();
    const family = isIP(address);
    if (family === 0 || classifyIp(address) !== "public") {
      return bad("egress-invalid", t("检测服务未返回有效的公网 IP。"));
    }
    return { ok: true, value: { address, family, checkedAt: new Date().toISOString(), networkTransportId: networkTransportId(client) } };
  }
};
