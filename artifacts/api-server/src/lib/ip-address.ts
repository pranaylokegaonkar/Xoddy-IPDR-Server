import { isIP } from "node:net";

function ipv4TailToWords(address: string): string[] {
  const bytes = address.split(".").map(Number);
  if (bytes.length !== 4 || bytes.some((byte) => byte < 0 || byte > 255)) return [];
  return [
    ((bytes[0]! << 8) | bytes[1]!).toString(16),
    ((bytes[2]! << 8) | bytes[3]!).toString(16),
  ];
}

function splitWords(part: string): string[] {
  if (!part) return [];
  const words = part.split(":");
  if (words.some((word) => !word)) return [];
  if (words.at(-1)!.includes(".")) {
    const tail = ipv4TailToWords(words.pop()!);
    if (!tail.length) return [];
    words.push(...tail);
  }
  return words;
}

/** Validate and return a compressed, lowercase IPv6 literal without a prefix. */
export function normalizeIPv6Address(address: string): string | null {
  const trimmed = address.trim();
  if (isIP(trimmed) !== 6) return null;

  const halves = trimmed.toLowerCase().split("::");
  if (halves.length > 2) return null;
  const left = splitWords(halves[0]!);
  const right = halves.length === 2 ? splitWords(halves[1]!) : [];
  if ((halves[0] && !left.length) || (halves.length === 2 && halves[1] && !right.length)) return null;

  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const words = [...left, ...Array.from({ length: missing }, () => "0"), ...right]
    .map((word) => Number.parseInt(word, 16).toString(16));

  let bestStart = -1;
  let bestLength = 1;
  for (let index = 0; index < words.length;) {
    if (words[index] !== "0") {
      index += 1;
      continue;
    }
    let end = index;
    while (end < words.length && words[end] === "0") end += 1;
    if (end - index > bestLength) {
      bestStart = index;
      bestLength = end - index;
    }
    index = end;
  }

  if (bestStart < 0) return words.join(":");
  const before = words.slice(0, bestStart).join(":");
  const after = words.slice(bestStart + bestLength).join(":");
  return `${before}::${after}`;
}

export function normalizeIpAddress(address: string): string {
  return normalizeIPv6Address(address) ?? address.trim().toLowerCase();
}

export type IpFamily = "ipv4" | "ipv6";

export function flowIpFamily(flow: { srcIp: string; dstIp: string }): IpFamily {
  return isIP(flow.srcIp) === 6 || isIP(flow.dstIp) === 6 ? "ipv6" : "ipv4";
}
