import test from "node:test";
import assert from "node:assert/strict";
import { buildNasConfigCommands } from "./nas-config";

const common = {
  ipAddress: "103.116.140.202",
  flowVersion: "v9",
  collectorHost: "103.116.140.11",
  collectorIpv6Host: "2001:df7:8980::33",
  collectorPort: 2055,
};

test("NAS config separates IPv4 and enabled IPv6 target commands", () => {
  const config = buildNasConfigCommands({
    ...common,
    ipv6Address: "2001:df7:8980::2",
    ipv6Enabled: true,
  });
  assert.match(config.commands[1]!, /dst-address=103\.116\.140\.11 src-address=103\.116\.140\.202/);
  assert.match(config.ipv6Commands[1]!, /dst-address=2001:df7:8980::33 src-address=2001:df7:8980::2/);
  assert.equal(config.ipv6Commands[0], config.commands[0]);
});

test("NAS config omits IPv6 commands while IPv6 is disabled", () => {
  const config = buildNasConfigCommands({
    ...common,
    ipv6Address: "2001:df7:8980::2",
    ipv6Enabled: false,
  });
  assert.equal(config.ipv6Commands.length, 0);
});
