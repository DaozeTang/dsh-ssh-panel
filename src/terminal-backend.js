/**
 * Companion entry point: the SSH backend of the host's persistent-terminal
 * registry.
 *
 * cordis.patch.yml inserts this row INSIDE the official Persistent terminals
 * group. That group isolates `terminals`, so a sibling profile row cannot see
 * the registry instance the official `terminal_*` tools use; mounting here is
 * what makes `terminal_open({type:'ssh-panel'})` resolve to the SSH panel's SSH PTY.
 * The row is skipped when that group is absent (the Persistent terminals
 * plugin is not enabled), and the SSH panel's own tools keep working without it.
 */
import { sshPanelHub, publishSshPanelBackend } from "./host/runtime/service-hub.js";
import { SshPanelBackend } from "./host/terminal/backend.js";

/** Cordis plugin name. */
export const name = "ssh-panel-terminal";

/** The isolated terminal registry this backend contributes to. */
export const inject = ["terminals"];

/** Register the backend for the lifetime of this row. */
export function apply(ctx) {
  const backend = new SshPanelBackend(sshPanelHub());
  ctx.terminals.registerBackend(backend);
  publishSshPanelBackend(backend);
  ctx.effect(() => () => {
    if (sshPanelHub().backend === backend) publishSshPanelBackend(null);
  }, "ssh-panel: ssh terminal backend");
}
