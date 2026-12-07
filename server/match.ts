/**
 * Which statement row stands for which notice row: as many pairs as the rules
 * allow, one notice per statement row, and among those the pairs nearest in
 * time (the smallest total gap in days). Rows are taken in id order, so the
 * answer does not depend on the order rows arrived in.
 */
export type Side = { id: number; date: string }

const day = (on: string) => Date.parse(`${on}T00:00:00Z`) / 86_400_000

export function maxMatching<O extends Side, N extends Side>(
  officials: O[],
  notices: N[],
  allowed: (o: O, n: N) => boolean,
): [O, N][] {
  const os = [...officials].sort((a, b) => a.id - b.id)
  const ns = [...notices].sort((a, b) => a.id - b.id)
  const n = Math.max(os.length, ns.length)
  if (!os.length || !ns.length) return []
  // A pair the rules forbid costs more than every allowed pair together, so the
  // least total cost first makes the most allowed pairs, then the nearest ones.
  const gaps = os.flatMap(o => ns.map(m => Math.abs(day(o.date) - day(m.date))))
  const NO = gaps.reduce((s, g) => s + g, 0) + 1
  const cost = (i: number, k: number) => (i < os.length && k < ns.length ? (allowed(os[i], ns[k]) ? Math.abs(day(os[i].date) - day(ns[k].date)) : NO) : NO)
  // Hungarian method, 1-based rows (statement rows) and columns (notices), padded to a square.
  const u = new Array<number>(n + 1).fill(0)
  const v = new Array<number>(n + 1).fill(0)
  const p = new Array<number>(n + 1).fill(0)
  const way = new Array<number>(n + 1).fill(0)
  for (let i = 1; i <= n; i++) {
    p[0] = i
    let j0 = 0
    const minv = new Array<number>(n + 1).fill(Number.POSITIVE_INFINITY)
    const used = new Array<boolean>(n + 1).fill(false)
    do {
      used[j0] = true
      const i0 = p[j0]
      let delta = Number.POSITIVE_INFINITY
      let j1 = 0
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue
        const cur = cost(i0 - 1, j - 1) - u[i0] - v[j]
        if (cur < minv[j]) {
          minv[j] = cur
          way[j] = j0
        }
        if (minv[j] < delta) {
          delta = minv[j]
          j1 = j
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta
          v[j] -= delta
        } else minv[j] -= delta
      }
      j0 = j1
    } while (p[j0] !== 0)
    do {
      const j1 = way[j0]
      p[j0] = p[j1]
      j0 = j1
    } while (j0)
  }
  const pairs: [O, N][] = []
  for (let j = 1; j <= n; j++) {
    const i = p[j] - 1
    const k = j - 1
    if (i < os.length && k < ns.length && allowed(os[i], ns[k])) pairs.push([os[i], ns[k]])
  }
  return pairs
}
