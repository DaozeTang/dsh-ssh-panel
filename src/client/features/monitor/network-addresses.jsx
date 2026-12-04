import * as React from "react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Button, IconButton, toast, useCopy } from "../../ui/kit.jsx";
import { t } from "../../../i18n/core.js";
import { hostMethodMissing } from "./errors.js";
import { formatClock } from "./metrics-format.js";
import { snapshotClock } from "./sample-freshness.js";

const EGRESS_MAX_AGE_MS = 5 * 60 * 1000;
const EGRESS_CACHE_LIMIT = 16;

function egressError(code) {
  switch (code) {
    case "connection-lost": return t("SSH 连接已改变，请刷新状态后重新检测。");
    case "egress-unavailable": return t("远端未安装 curl，无法检测公网出口。");
    case "egress-timeout": return t("公网出口检测超时。");
    case "egress-invalid": return t("检测服务未返回有效的公网 IP。");
    default: return t("公网出口检测失败，可手动重试。");
  }
}

function addressType(kind) {
  switch (kind) {
    case "private": return t("内网地址");
    case "public": return t("公网网卡地址");
    case "tailscale": return "Tailscale";
    case "shared": return t("共享地址");
    case "virtual": return t("虚拟网络");
    case "link-local": return t("链路本地");
    default: return t("特殊地址");
  }
}

function groupByInterface(addresses) {
  const groups = new Map();
  for (const entry of addresses) {
    if (!groups.has(entry.interface)) groups.set(entry.interface, []);
    groups.get(entry.interface).push(entry);
  }
  return [...groups];
}

function AddressValue({ address, prefix, meta, onCopy }) {
  return (
    <div className="sp-monitor__ip-value">
      <div className="sp-monitor__ip-text">
        <span className="sp-monitor__ip-literal sp-mono">{address}{prefix === undefined ? null : `/${prefix}`}</span>
        {meta && <span className="sp-monitor__ip-meta sp-quiet">{meta}</span>}
      </div>
      <IconButton icon="copy-outline" size="sm" label={t(`复制 IP ${address}`)} onClick={() => { void onCopy(address); }} />
    </div>
  );
}

function InterfaceAddresses({ inventory, stale, onCopy }) {
  if (!inventory) return null;
  if (inventory.state === "unavailable") {
    return <div className="sp-quiet">{t("暂时无法读取网卡 IP 地址。")}</div>;
  }
  const addresses = inventory.addresses;
  // Host order favors the default route; traffic order is intentionally unrelated.
  const privateIp = addresses.find(({ kind }) => kind === "private");
  const publicIp = addresses.find(({ kind }) => kind === "public");
  const others = groupByInterface(addresses.filter((entry) => entry !== privateIp && entry !== publicIp));
  const old = stale || inventory.state === "stale";
  const lastSample = old ? snapshotClock(inventory.sampledAt, { withDate: true }) : null;
  return (
    <>
      {old && <div className="sp-quiet">{t("网卡地址未更新")}{lastSample !== null && (
        <> · {t("上次采集")} <time dateTime={inventory.sampledAt}>{lastSample}</time></>
      )}</div>}
      <dl className="sp-monitor__ip-list">
        <div className="sp-monitor__ip-row">
          <dt className="sp-quiet">{t("内网 IP")}</dt>
          <dd>{privateIp
            ? <AddressValue address={privateIp.address} meta={privateIp.interface} onCopy={onCopy} />
            : <span className="sp-quiet">{old ? t("没有可用记录") : t("未发现内网地址")}</span>}</dd>
        </div>
        <div className="sp-monitor__ip-row">
          <dt className="sp-quiet">{t("公网网卡 IP")}</dt>
          <dd>{publicIp
            ? <AddressValue address={publicIp.address} meta={t("网卡地址") + " · " + publicIp.interface} onCopy={onCopy} />
            : <span className="sp-quiet">{old ? t("没有可用记录") : t("未发现公网网卡地址")}</span>}</dd>
        </div>
      </dl>
      {others.length > 0 && (
        <details className="sp-monitor__ip-details">
          <summary>{t("其他地址")}</summary>
          {others.map(([name, entries]) => (
            <div className="sp-monitor__ip-group" key={name}>
              <div className="sp-monitor__ip-meta sp-quiet sp-mono">{name}</div>
              <ul>
                {entries.map((entry) => (
                  <li key={`${entry.family}/${entry.address}/${entry.prefixLength}`}>
                    <AddressValue address={entry.address} prefix={entry.prefixLength}
                      meta={`IPv${entry.family} · ${addressType(entry.kind)}`} onCopy={onCopy} />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </details>
      )}
    </>
  );
}

export function NetworkAddresses({ inventory, stale, api, active, connectionId, transportId, egressCache }) {
  const [result, setResult] = useState(() => egressCache.current.get(connectionId) ?? null);
  const [expiredResult, setExpiredResult] = useState(null);
  const [phase, setPhase] = useState("idle");
  const [errorCode, setErrorCode] = useState(null);
  const epoch = useRef(0);
  const inFlight = useRef(false);
  const discloseId = useId();
  const trigger = useRef(null);
  const copy = useCopy();
  const canDetect = transportId !== null && typeof api?.detectPublicEgress === "function";

  useLayoutEffect(() => {
    setPhase("idle");
    return () => {
      epoch.current++;
      inFlight.current = false;
    };
  }, [api, active, transportId]);

  const expiresAt = result === null ? 0 : Date.parse(result.checkedAt) + EGRESS_MAX_AGE_MS;
  useEffect(() => {
    if (!result || !Number.isFinite(expiresAt)) return undefined;
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) return undefined;
    const timer = setTimeout(() => setExpiredResult(result), remaining);
    return () => clearTimeout(timer);
  }, [result, expiresAt]);

  async function copyAddress(address) {
    const request = epoch.current;
    const ok = await copy(address);
    if (request !== epoch.current) return;
    if (ok) toast(t("IP 地址已复制"));
    else toast(t("复制失败，请手动选择文本。"), { tone: "error" });
  }

  async function detect() {
    if (phase !== "confirm" || !active || !canDetect || inFlight.current || document.visibilityState === "hidden") return;
    const request = epoch.current;
    inFlight.current = true;
    trigger.current?.focus();
    setErrorCode(null);
    setPhase("pending");
    try {
      const value = await api.detectPublicEgress(connectionId, transportId);
      if (request !== epoch.current) return;
      if (value?.networkTransportId !== transportId) {
        setPhase("failed");
        return;
      }
      const cache = egressCache.current;
      cache.delete(connectionId);
      cache.set(connectionId, value);
      if (cache.size > EGRESS_CACHE_LIMIT) cache.delete(cache.keys().next().value);
      setResult(value);
      setPhase("success");
    } catch (cause) {
      if (request !== epoch.current) return;
      setErrorCode(cause?.code ?? null);
      setPhase(hostMethodMissing(cause) ? "unsupported" : "failed");
    } finally {
      if (request === epoch.current) inFlight.current = false;
    }
  }

  if (!inventory && !canDetect && result === null) return null;
  const prior = result !== null && (result.networkTransportId !== transportId || expiredResult === result
    || !Number.isFinite(expiresAt) || expiresAt <= Date.now());
  const showEgress = canDetect || result !== null;
  const confirm = phase === "confirm" && active && canDetect;
  const feedback = phase === "pending" ? t("正在检测公网出口…")
    : phase === "unsupported" ? t("当前宿主不支持公网出口检测。")
    : phase === "failed" ? egressError(errorCode)
    : "";
  return (
    <div className="sp-monitor__addresses">
      <InterfaceAddresses inventory={inventory} stale={stale} onCopy={copyAddress} />
      {showEgress && (
        <div className="sp-monitor__egress">
          <dl className="sp-monitor__ip-list">
            <div className="sp-monitor__ip-row">
              <dt className="sp-quiet">{t("公网出口 IP")}</dt>
              <dd>{result
                ? <AddressValue address={result.address}
                  meta={`IPv${result.family} · ${prior ? t("上次检测") : t("检测于")} ${formatClock(result.checkedAt)}`}
                  onCopy={copyAddress} />
                : <span className="sp-quiet">{t("未检测")}</span>}</dd>
            </div>
          </dl>
          <div className="sp-monitor__egress-actions">
            {canDetect && phase !== "unsupported" && (
              <Button ref={trigger} variant="ghost" size="sm"
                aria-expanded={confirm} aria-controls={confirm ? discloseId : undefined}
                aria-disabled={!active || phase === "pending"} aria-busy={phase === "pending"}
                onClick={() => { if (active && !inFlight.current) setPhase(confirm ? "idle" : "confirm"); }}>
                {result ? t("重新检测") : t("检测公网出口")}
              </Button>
            )}
            {confirm && (
              <div id={discloseId} className="sp-monitor__egress-disclosure">
                <div className="sp-quiet">{t("检测会让远端服务器请求 api64.ipify.org，该服务会看到这次请求的公网出口 IP。结果不代表可以从公网连入服务器。")}</div>
                <div className="sp-monitor__egress-buttons">
                  <Button variant="secondary" size="sm" onClick={() => { void detect(); }}>{t("确认检测")}</Button>
                  <Button variant="ghost" size="sm" onClick={() => { trigger.current?.focus(); setPhase("idle"); }}>{t("取消")}</Button>
                </div>
              </div>
            )}
            {feedback && <div className="sp-quiet" aria-hidden="true">{feedback}</div>}
            <div className="sp-visually-hidden" role="status" aria-atomic="true">
              {phase === "success" ? t("公网出口检测完成。") + " " + result?.address : feedback}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
