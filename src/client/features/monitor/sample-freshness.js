import { getLanguage, t } from "../../../i18n/core.js";
import { formatClock } from "./metrics-format.js";

export function probeReasonText(code) {
  switch (code) {
    case "probe-busy": return t("采样通道仍在忙。");
    case "probe-open-timeout": return t("打开 SSH 采样通道超时。");
    case "probe-command-timeout": return t("远端采样命令超时。");
    case "probe-no-output": return t("远端未返回采样数据。");
    case "probe-incomplete": return t("远端返回的采样数据不完整。");
    case "probe-exec-failed": return t("远端采样命令失败。");
    case "probe-parse-failed": return t("无法解析采样数据。");
    case "probe-backoff": return t("采样失败，暂缓重试。");
    case "probe-unresponsive": return t("远端多次未响应采样。");
    default: return null;
  }
}

export function confirmedAt(sample) {
  if (sample?.supported !== true) return null;
  return sample.sections?.base ? sample.sections.base.sampledAt : sample.sampledAt;
}

/** A time alone is ambiguous for snapshots cached overnight. */
export function snapshotClock(value, { withDate = false } = {}) {
  if (value == null) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  if (!withDate && date.toDateString() === new Date().toDateString()) return formatClock(value);
  const locale = getLanguage() === "zh" ? "zh-CN" : "en";
  return date.toLocaleString(locale, { dateStyle: "short", timeStyle: "medium" });
}

/** Keep these separate from confirmed empty data (e.g. no disks on a host). */
export function sectionStatusText(section) {
  switch (section?.state) {
    case "pending": return t("等待采集");
    case "stale": return t("未更新");
    case "unavailable": return section.reason === "not-supported" ? t("此主机不支持") : t("暂时无法采集");
    default: return null;
  }
}

export function freshnessText(freshness) {
  if (freshness === "stale") return t("正在显示上次快照");
  if (freshness === "partial") return t("部分指标未更新");
  return null;
}
