/**
 * Which statement row stands for which notice row: as many pairs as the rules
 * allow, one notice per statement row. Among equally many pairs, a statement
 * row tries the notice nearest in time first, so the answer does not depend on
 * the order rows arrived in.
 */
export type Side = { id: number; date: string }

const day = (on: string) => Date.parse(`${on}T00:00:00Z`) / 86_400_000

export function maxMatching<O extends Side, N extends Side>(
  officials: O[],
  notices: N[],
  allowed: (o: O, n: N) => boolean,
): [O, N][] {
  const sorted = [...officials].sort((a, b) => a.date.localeCompare(b.date) || a.id - b.id)
  const options = sorted.map(o =>
    notices
      .map((n, k) => ({ k, gap: Math.abs(day(o.date) - day(n.date)), id: n.id }))
      .filter(c => allowed(o, notices[c.k]))
      .sort((a, b) => a.gap - b.gap || a.id - b.id)
      .map(c => c.k),
  )
  // owner[k] is the statement row that holds notice k, or -1.
  const owner = notices.map(() => -1)
  // Kuhn's augmenting paths: a statement row takes a free notice, or moves the holder of one on to another.
  const take = (i: number, seen: boolean[]): boolean => {
    for (const k of options[i]) {
      if (seen[k]) continue
      seen[k] = true
      if (owner[k] < 0 || take(owner[k], seen)) {
        owner[k] = i
        return true
      }
    }
    return false
  }
  for (let i = 0; i < sorted.length; i++) take(i, notices.map(() => false))
  return owner.flatMap((i, k) => (i < 0 ? [] : [[sorted[i], notices[k]] as [O, N]]))
}
