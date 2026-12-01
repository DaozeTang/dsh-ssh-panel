// One controller per open form. Secrets stay on the DSH credentials API.
// The create id can identify a partially committed row even if its RPC reply was lost.
export function recordSave(api, kind, existingId) {
  const idField = kind === "profile" ? "profileId" : "credentialId";
  let createId;
  let pending = false;
  let savedId = existingId;
  let inFlight;

  async function discard() {
    if (!pending) return;
    const result = await api[`${kind}Delete`]({ [idField]: createId, onlyIfNew: true });
    // A concurrent edit made this row its editor’s property. The next attempt
    // needs a fresh id so it cannot overwrite that editor’s credential slots.
    if (result.deleted === false) createId = undefined;
    pending = false;
  }

  async function save(input, writeSecrets) {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      await discard();
      createId ??= savedId ? undefined : crypto.randomUUID();
      pending = !savedId;
      try {
        const saved = await api[`${kind}Save`]({ ...input, ...(savedId ? { [idField]: savedId } : { createId }) });
        await writeSecrets(saved.credentialRefs);
        savedId = saved[kind][idField];
        pending = false;
        return saved;
      } catch (error) {
        await discard();
        throw error;
      }
    })();
    try { return await inFlight; } finally { inFlight = undefined; }
  }
  return { save, discard };
}
