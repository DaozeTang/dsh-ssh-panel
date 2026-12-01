import { credentialRef } from "@deepseek-ai/dsh-credentials";

// Keep jump/credential dependency checks and writes in the same inventory transaction.
const mutations = new WeakMap();
export function mutateRecords(service, operation) {
  const result = (mutations.get(service) ?? Promise.resolve()).then(operation);
  mutations.set(service, result.catch(() => {}));
  return result;
}

export async function unsetRecordSecrets(credentials, refs) {
  for (const ref of refs) {
    const result = await credentials.unset(credentialRef(ref));
    if (result?.ok === false) throw new Error(result.error.message);
  }
}

// Distinct revisions let cancellation distinguish its new row from a concurrent edit.
export function nextRecordTime(previous) {
  return new Date(Math.max(Date.now(), (Date.parse(previous?.updatedAt) || 0) + 1)).toISOString();
}
