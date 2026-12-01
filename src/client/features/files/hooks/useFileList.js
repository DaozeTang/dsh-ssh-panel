/**
 * Directory listing and navigation for one connection.
 *
 * Owns the directory being shown, its entries, the selection and the SCP
 * downgrade decision. Three guards stay with the listing because only it can
 * honour them: the monotonic sequence that keeps a slow earlier response from
 * overwriting a newer directory, the requested-path mirror that lets a failure
 * be retried where it happened, and the first-load flag that decides which
 * failure may downgrade the pane to SCP.
 *
 * The pane-wide busy/error mirrors are not here: every other group reports into
 * the same banner, so the composition root owns them and passes the setters.
 */
import { useRef, useState } from "react";
import { dirnameOf, joinPath } from "../path-utils.js";
import { t } from "../../../../i18n/core.js";

export function useFileList({ api, connectionId, initialPath, cwdRef, setBusy, setError }) {
  // "" until a listing commits. Starting at "/" would show a directory the
  // operator did not ask for, and a click on it during the home lookup would
  // race the opening load for the pane's final cwd.
  const [cwd, setCwd] = useState("");
  // The login home as the server reported it. Display only: every path the pane
  // passes around stays absolute.
  const [homePath, setHomePath] = useState(null);
  const [entries, setEntries] = useState(null);
  const [listError, setListError] = useState(null);
  const [selected, setSelected] = useState(null);
  const [transferMode, setTransferMode] = useState("sftp");
  const [scpReason, setScpReason] = useState("");
  // Monotonic sequence: only the latest issued directory listing may commit
  // state, so a slow earlier response cannot overwrite a newer directory.
  const loadSeq = useRef(0);
  // The path the newest listing asked for, so a failure can be retried where it
  // happened instead of reloading whichever directory is still current.
  const requestedRef = useRef(initialPath ?? "");
  // Only the FIRST listing of a mount probes the SFTP subsystem. The pane opens
  // at the login home now, so keying the SCP downgrade on `path === "/"` would
  // have made the fallback unreachable.
  const firstAttemptRef = useRef(true);

  /** Leave SFTP for the single-file SCP pane, keeping the reason it happened. */
  const downgradeToScp = (message) => {
    setTransferMode("scp");
    setScpReason(message ?? t("SFTP 子系统不可用"));
    setEntries(null);
  };

  const load = async (path, { preserveError = false } = {}) => {
    // "" means "nothing listed yet". The host reads an empty path as "." and
    // answers with the literal path ".", which would poison cwd; a caller that
    // fires during the opening lookup (a finishing transfer, a stale timer)
    // must be ignored instead.
    if (path === "") return;
    const seq = ++loadSeq.current;
    requestedRef.current = path;
    setBusy(true);
    setListError(null);
    if (!preserveError) setError(null);
    setSelected(null);
    try {
      const value = await api.sftpList(connectionId, path);
      if (seq !== loadSeq.current) return;
      setEntries(Array.isArray(value?.entries) ? value.entries : []);
      setCwd(value?.path || path);
      cwdRef.current = value?.path || path;
    } catch (err) {
      if (seq !== loadSeq.current) return;
      // SFTP is the normal file manager. Only failure to OPEN its subsystem
      // merits SCP fallback; permission and path errors stay visible as SFTP
      // errors instead of silently changing transfer semantics.
      if (firstAttemptRef.current && err?.code === "sftp-failed") {
        downgradeToScp(err.message);
        return;
      }
      setListError(err?.message ?? String(err));
      setEntries([]);
    } finally {
      if (seq === loadSeq.current) {
        firstAttemptRef.current = false;
        setBusy(false);
      }
    }
  };

  /**
   * The login home, or null when this host cannot tell.
   *
   * The pane cannot ask for "~": SFTP has no shell expansion, so the host
   * resolves `realpath(".")` and answers with an absolute path. An older host
   * has no `sftpHome` at all, and the pane then opens at "/" as it always did.
   */
  const resolveHome = async () => {
    if (typeof api.sftpHome !== "function") return null;
    const value = await api.sftpHome(connectionId);
    return typeof value?.path === "string" && value.path.startsWith("/") ? value.path : null;
  };

  /**
   * Open the pane: an explicit target (the settings page's "进入项目") wins,
   * otherwise the server's login home, otherwise "/".
   */
  const start = async () => {
    firstAttemptRef.current = true;
    setBusy(true);
    let home = null;
    try {
      home = await resolveHome();
      setHomePath(home);
    } catch (error) {
      // A subsystem that cannot open is the SCP pane's case — but only when
      // there is no explicit target to open instead; that one reports its own
      // failure through the normal listing path.
      if (!initialPath && error?.code === "sftp-failed") {
        setBusy(false);
        downgradeToScp(error.message);
        return;
      }
    }
    await load(initialPath || home || "/");
  };

  const retryList = () => { if (requestedRef.current) void load(requestedRef.current); };

  const goUp = () => {
    if (cwd !== "" && cwd !== "/") void load(dirnameOf(cwd));
  };

  const openEntry = (entry) => {
    if (entry.isDirectory) void load(joinPath(cwd, entry.name));
  };

  return {
    cwd, homePath, entries, selected, setSelected, listError, transferMode, setTransferMode, scpReason, setScpReason,
    load, start, retryList, goUp, openEntry
  };
}
