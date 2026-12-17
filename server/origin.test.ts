import assert from "node:assert/strict";
import test from "node:test";
import { browserOriginCheck } from "./origin";

const local = { host: "127.0.0.1:4342", origin: "http://127.0.0.1:4342" };
const dev = { host: "localhost:5182", origin: "http://localhost:5182" };
const phone = new URL("https://mac.example.test:8799");
const remote = { host: local.host, "x-forwarded-host": phone.host, origin: phone.origin };

test("local connections must come from the same approved origin", () => {
  const accepts = browserOriginCheck(4342, false);
  assert.ok(accepts(local));
  assert.ok(accepts({ host: "localhost:4342", origin: "http://localhost:4342" }));
  for (const origin of [undefined, "null", "https://other.example", dev.origin, phone.origin]) {
    assert.equal(accepts({ host: local.host, origin }), false);
  }
  assert.equal(accepts({ host: "other.example", origin: "https://other.example" }), false);
  assert.equal(accepts(dev), false);
  assert.ok(browserOriginCheck(4342, true)(dev));
});

test("remote connections need the configured HTTPS origin and matching public host", () => {
  assert.equal(browserOriginCheck(4342, false)(remote), false);
  const accepts = browserOriginCheck(4342, false, phone);
  assert.ok(accepts(remote));
  assert.ok(accepts({ host: phone.host, origin: phone.origin }));
  assert.ok(accepts(local));
  assert.equal(accepts({ ...remote, origin: local.origin }), false);
  assert.equal(accepts({ ...remote, origin: "https://mac.example.test:8800" }), false);
  assert.equal(accepts({ ...remote, origin: "http://mac.example.test:8799" }), false);
});
