import assert from "node:assert/strict";
import { test } from "node:test";
import { allowsProxy, forward } from "../lib/proxy.mjs";

test("the dashboard forwards only owner operations", async () => {
  const id = "96af6b2d-100d-499d-91fa-f77cfaf37a31";
  assert.equal(allowsProxy("POST","v1/orders/" + id + "/refund-requests"),true);
  assert.equal(allowsProxy("POST","v1/runs/" + id + "/disputes"),true);
  assert.equal(allowsProxy("PATCH","v1/keys/" + id),true);
  assert.equal(allowsProxy("GET","auth/callback"),true);
  assert.equal(allowsProxy("POST","v1/uploads"),false);
  assert.equal(allowsProxy("POST","webhooks/razorpay"),false);
  assert.equal(allowsProxy("POST","mcp"),false);
  assert.equal((await forward(new Request("http://localhost/"),["v1","orders/../../auth/login"])).status,404);
});
