import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyOldFilters, filtersToPayload } from "./old-search-utils";

test("blank port fields are omitted and Clear Search resets both", () => {
  assert.deepEqual(filtersToPayload({ ...emptyOldFilters }), {});
  assert.equal(emptyOldFilters.srcPort, "");
  assert.equal(emptyOldFilters.dstPort, "");
  assert.deepEqual(filtersToPayload({ ...emptyOldFilters, srcPort: "  ", dstPort: "" }), {});
});
test("port filters become numeric exact-match criteria, including zero and 65535", () => {
  assert.deepEqual(filtersToPayload({ ...emptyOldFilters, srcPort: " 12345 ", dstPort: "443" }),
    { srcPort: 12345, dstPort: 443 });
  assert.deepEqual(filtersToPayload({ ...emptyOldFilters, srcPort: "0", dstPort: "65535", dstIp: " 8.8.8.8 " }),
    { srcPort: 0, dstPort: 65535, dstIp: "8.8.8.8" });
});
test("invalid ports cannot silently become missing or null criteria", () => {
  for (const value of ["-1", "65536", "1.5", "abc", "Infinity", "1e2"]) {
    assert.throws(() => filtersToPayload({ ...emptyOldFilters, srcPort: value }), /Source port/);
    assert.throws(() => filtersToPayload({ ...emptyOldFilters, dstPort: value }), /Destination port/);
  }
});
