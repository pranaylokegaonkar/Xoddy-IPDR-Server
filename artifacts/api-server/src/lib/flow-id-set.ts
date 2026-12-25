/**
 * Exact, compact "have I kept this flow already?" check for millions of IDs.
 * Stores one bit per flow, grouped by packet UUID ("uuid:index") or numeric page,
 * instead of holding every ID string in memory.
 */
export class FlowIdSet {
  private groups = new Map<string | number, number[]>();

  /** Returns false when the ID was already present. */
  add(id: string | number): boolean {
    let key: string | number, index: number;
    if (typeof id === "number") {
      key = Math.floor(id / 1024);
      index = id % 1024;
    } else {
      const colon = id.lastIndexOf(":");
      key = id.slice(0, colon);
      index = Number(id.slice(colon + 1));
    }
    let words = this.groups.get(key);
    if (!words) this.groups.set(key, words = []);
    const word = index >>> 5, bit = 1 << (index & 31);
    const current = words[word] ?? 0;
    if (current & bit) return false;
    words[word] = current | bit;
    return true;
  }
}
