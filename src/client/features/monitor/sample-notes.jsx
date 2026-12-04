import * as React from "react";
import { t } from "../../../i18n/core.js";
import { confirmedAt, freshnessText, probeReasonText, sectionStatusText, snapshotClock } from "./sample-freshness.js";

function SampleTime({ label, value }) {
  const time = snapshotClock(value);
  return time === null ? null : <span>{label} <time dateTime={value}>{time}</time></span>;
}

export function SectionNote({ section, label, showDetails = true, reasonOnly = false }) {
  const status = sectionStatusText(section);
  if (status === null) return null;
  const reason = probeReasonText(section.reason);
  const retryAt = section.reason === "not-supported" ? null : section.retryAt;
  if (reasonOnly && !reason && !retryAt) return null;
  return (
    <div className="sp-monitor__section-note" data-state={section.state}>
      {!reasonOnly && <span>{label ? `${label}: ` : null}{status}</span>}
      {showDetails && reason && <span>{reason}</span>}
      {showDetails && !reasonOnly && <SampleTime label={t("上次采集")} value={section.sampledAt} />}
      {showDetails && <SampleTime label={t("可重试时间")} value={retryAt} />}
    </div>
  );
}

export function SampleNotice({ sample, freshness, reason }) {
  const status = freshnessText(freshness);
  if (status === null) return null;
  const retryAt = freshness === "stale" ? sample.sections?.base?.retryAt : null;
  return (
    <div className="sp-monitor__freshness" data-freshness={freshness}>
      <div className="sp-monitor__freshness-summary" role="status">
        <strong>{status}</strong>
        {reason && <span>{reason}</span>}
      </div>
      <div className="sp-monitor__freshness-times">
        <SampleTime label={t("上次确认")} value={confirmedAt(sample)} />
        <SampleTime label={t("可重试时间")} value={retryAt} />
      </div>
    </div>
  );
}
