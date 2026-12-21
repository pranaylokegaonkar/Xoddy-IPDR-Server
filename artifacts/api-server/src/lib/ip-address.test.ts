import test from "node:test";
import assert from "node:assert/strict";
import { normalizeIPv6Address, normalizeIpAddress, flowIpFamily } from "./ip-address";

test("IPv6 addresses normalize to a stable host literal", () => {
  assert.equal(normalizeIPv6Address("2001:0DB8:0000:0000:0000:0000:0000:0001"), "2001:db8::1");
  assert.equal(normalizeIPv6Address("2001:df7:8980::2"), "2001:df7:8980::2");
  assert.equal(normalizeIPv6Address("::ffff:192.0.2.1"), "::ffff:c000:201");
  assert.equal(normalizeIPv6Address("2001:df7:8980::2/126"), null);
  assert.equal(normalizeIPv6Address("not-an-ip"), null);
});

test("IP address matching canonicalizes IPv6 but preserves IPv4 literals", () => {
  assert.equal(normalizeIpAddress("2001:0DB8:0:0:0:0:0:1"), "2001:db8::1");
  assert.equal(normalizeIpAddress("103.116.140.202"), "103.116.140.202");
});

test("flowIpFamily separates IPv4 and IPv6 flow records", () => {
  assert.equal(flowIpFamily({ srcIp: "192.0.2.1", dstIp: "198.51.100.1" }), "ipv4");
  assert.equal(flowIpFamily({ srcIp: "2001:df7:8980::2", dstIp: "2001:4860:4860::8888" }), "ipv6");
});
