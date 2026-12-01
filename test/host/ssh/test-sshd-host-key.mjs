import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { Client } from "ssh2";
import { startTestSshd } from "../../support/start-test-sshd.mjs";

async function fingerprint(hostKey) {
  const { port, child } = await startTestSshd([], { hostKey });
  const client = new Client();
  const stopped = once(child, "exit");
  const closed = new Promise((resolve) => client.once("close", resolve));
  let hashValue;
  try {
    const ready = once(client, "ready");
    client.connect({
      host: "127.0.0.1", port, username: "test", password: "test123", hostHash: "sha256",
      hostVerifier(hash) { hashValue = hash; return true; }
    });
    await ready;
    assert.match(hashValue, /^[0-9a-f]{64}$/);
    return hashValue;
  } finally {
    client.end();
    await closed;
    child.kill();
    await stopped;
  }
}

const [first, second] = await Promise.all([fingerprint(), fingerprint()]);
assert.notEqual(first, second, "parallel servers have independent ephemeral identities");

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = privateKey.export({ format: "pem", type: "pkcs1" });
const pinned = await fingerprint(key);
assert.equal(await fingerprint(key), pinned, "the explicit host key survives a deliberate restart");
