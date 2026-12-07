import { expect, test } from "bun:test"
import { maxMatching, type Side } from "./match"

const gap = (a: Side, b: Side) => Math.abs(Date.parse(a.date) - Date.parse(b.date)) / 86_400_000

/** The most pairs any assignment can make, and the least total gap among those, by trying every one. */
function brute<O extends Side, N extends Side>(officials: O[], notices: N[], allowed: (o: O, n: N) => boolean): [number, number] {
  const go = (i: number, used: Set<number>): [number, number] => {
    if (i === officials.length) return [0, 0]
    let best = go(i + 1, used)
    for (const n of notices)
      if (!used.has(n.id) && allowed(officials[i], n)) {
        const [c, g] = go(i + 1, new Set([...used, n.id]))
        const here: [number, number] = [c + 1, g + gap(officials[i], n)]
        if (here[0] > best[0] || (here[0] === best[0] && here[1] < best[1])) best = here
      }
    return best
  }
  return go(0, new Set())
}

test("a same-day statement row keeps its notice over one 3 days away", () => {
  const pairs = maxMatching([{ id: 1, date: "2026-06-07" }, { id: 2, date: "2026-06-10" }], [{ id: 9, date: "2026-06-10" }], () => true)
  expect(pairs.map(([o]) => o.id)).toEqual([2])
})

test("the matching makes as many pairs as any assignment can, one notice each, nearest in time", () => {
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
    const [count, total] = brute(officials, notices, allowed)
    expect(pairs.length).toBe(count)
    expect(pairs.reduce((s, [o, n]) => s + gap(o, n), 0)).toBe(total)
    expect(new Set(pairs.map(([o]) => o.id)).size).toBe(pairs.length)
    expect(new Set(pairs.map(([, n]) => n.id)).size).toBe(pairs.length)
    for (const [o, n] of pairs) expect(allowed(o, n)).toBe(true)
  }
})
