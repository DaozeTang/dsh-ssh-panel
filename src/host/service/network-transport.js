import { randomUUID } from "node:crypto";

// One opaque identifier per SSH transport, not per saved connection. A
// concurrent RPC can reject a stale panel without exposing transport details.
const networkTransportIds = new WeakMap();

export function networkTransportId(client) {
  let id = networkTransportIds.get(client);
  if (id === undefined) {
    id = randomUUID();
    networkTransportIds.set(client, id);
  }
  return id;
}
