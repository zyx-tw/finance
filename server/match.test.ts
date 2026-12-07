import { expect, test } from "bun:test"
import { maxMatching, type Side } from "./match"

/** The most pairs any assignment can make, by trying every one. */
function brute<O extends Side, N extends Side>(officials: O[], notices: N[], allowed: (o: O, n: N) => boolean): number {
  const go = (i: number, used: Set<number>): number => {
    if (i === officials.length) return 0
    let best = go(i + 1, used)
    for (const n of notices)
      if (!used.has(n.id) && allowed(officials[i], n)) best = Math.max(best, 1 + go(i + 1, new Set([...used, n.id])))
    return best
  }
  return go(0, new Set())
}

test("the matching makes as many pairs as any assignment can, one notice each", () => {
  let seed = 7
  const random = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n)
  const on = (d: number) => `2026-06-${String(1 + d).padStart(2, "0")}`
  for (let round = 0; round < 500; round++) {
    const officials = Array.from({ length: random(5) }, (_, i) => ({ id: i, date: on(random(12)), ours: random(2) === 0 }))
    const notices = Array.from({ length: random(5) }, (_, i) => ({ id: 100 + i, date: on(random(12)), fresh: random(2) === 0 }))
    const cutoff = on(random(12))
    const allowed = (o: (typeof officials)[number], n: (typeof notices)[number]) =>
      Math.abs(Date.parse(o.date) - Date.parse(n.date)) <= 3 * 86_400_000 && (o.ours ? n.date <= cutoff : n.fresh)
    const pairs = maxMatching(officials, notices, allowed)
    expect(pairs.length).toBe(brute(officials, notices, allowed))
    expect(new Set(pairs.map(([o]) => o.id)).size).toBe(pairs.length)
    expect(new Set(pairs.map(([, n]) => n.id)).size).toBe(pairs.length)
    for (const [o, n] of pairs) expect(allowed(o, n)).toBe(true)
  }
})
