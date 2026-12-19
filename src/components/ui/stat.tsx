import * as React from "react"

import { cn } from "../../lib/utils"

// Label and value rows: a balance, a count, a size. Rows sit between
// dividers; the label is on the left, the value on the right in tabular
// digits. When both do not fit on one line, the value moves under the label
// rather than squeezing either.
function StatList({ className, ...props }: React.ComponentProps<"dl">) {
  return (
    <dl
      data-slot="stat-list"
      className={cn("flex w-full min-w-0 flex-col", className)}
      {...props}
    />
  )
}

// One row. children go before the value: a Progress, a StatusDot, a
// Sparkline, whatever shows the value as a mark.
function Stat({
  className,
  label,
  value,
  children,
  ...props
}: Omit<React.ComponentProps<"div">, "children"> & {
  label: React.ReactNode
  value: React.ReactNode
  children?: React.ReactNode
}) {
  return (
    <div
      data-slot="stat"
      className={cn(
        "flex flex-wrap items-center gap-x-6 gap-y-1 border-b border-border py-3 last:border-b-0",
        className
      )}
      {...props}
    >
      <dt className="flex min-w-0 flex-auto items-center gap-3 [&_svg]:size-4 [&_svg]:text-muted-foreground">
        {label}
      </dt>
      <dd className="ml-auto flex items-center gap-3 tabular-nums">
        {children}
        {value}
      </dd>
    </div>
  )
}

export { Stat, StatList }
