import { cn } from "@/lib/utils";
import type { HTMLAttributes } from "react";

interface GradientBackgroundProps extends HTMLAttributes<HTMLDivElement> {
  from?: string;
  to?: string;
}

export function GradientBackground({
  from = "var(--background)",
  to = "#6366f1",
  className,
  ...props
}: GradientBackgroundProps) {
  return (
    <div
      className={cn("absolute inset-0 z-0 pointer-events-none", className)}
      style={{
        background: `radial-gradient(125% 125% at 50% 10%, ${from} 40%, ${to} 100%)`,
      }}
      aria-hidden="true"
      {...props}
    />
  );
}
