export interface NasConfigCommandInput {
  ipAddress: string;
  ipv6Address: string | null;
  ipv6Enabled: boolean;
  flowVersion: string;
  collectorHost: string;
  collectorIpv6Host: string;
  collectorPort: number;
}

export function buildNasConfigCommands(input: NasConfigCommandInput): {
  commands: string[];
  ipv6Commands: string[];
  notes: string;
} {
  const version = input.flowVersion === "ipfix" ? "ipfix" : input.flowVersion.replace("v", "");
  const commands = [
    "/ip traffic-flow set enabled=yes interfaces=all active-flow-timeout=1m inactive-flow-timeout=15s",
    `/ip traffic-flow target add dst-address=${input.collectorHost} src-address=${input.ipAddress} port=${input.collectorPort} version=${version} v9-template-refresh=20 v9-template-timeout=30m`,
    "/ip traffic-flow print",
  ];
  const ipv6Commands = input.ipv6Enabled && input.ipv6Address ? [
    "/ip traffic-flow set enabled=yes interfaces=all active-flow-timeout=1m inactive-flow-timeout=15s",
    `/ip traffic-flow target add dst-address=${input.collectorIpv6Host} src-address=${input.ipv6Address} port=${input.collectorPort} version=${version} v9-template-refresh=20 v9-template-timeout=30m`,
    "/ip traffic-flow print",
  ] : [];
  const notes =
    "Paste these commands into the MikroTik terminal (or Winbox > New Terminal). " +
    "Ensure the router can reach the collector over UDP on the listed port. " +
    "Records will appear on the dashboard within a few minutes of the first exported flow.";
  return { commands, ipv6Commands, notes };
}
