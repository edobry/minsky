/**
 * Breadcrumb — the back-link trail shared by the entity detail pages (mt#5407).
 *
 * Renders `<nav aria-label="Breadcrumb">` with one link back to the list, a
 * `/` separator, and the page-specific trailing element passed as `children`
 * (a `CopyId`, or a plain `span`).
 *
 * `className` REPLACES the default bottom margin (`mb-3`) rather than merging
 * with it, so a host that sits inside its own spacing wrapper (the workspace
 * page's `flex-col gap-0.5` chrome) passes `className=""` and renders the
 * nav without any margin class.
 */
import type { ReactNode } from "react";
import { Link } from "react-router-dom";

export interface BreadcrumbProps {
  /** Route of the list page the first crumb links back to. */
  to: string;
  /** Visible label of the back link. */
  label: string;
  /** The trailing crumb, rendered after the `/` separator. */
  children: ReactNode;
  /** Extra nav classes after the fixed base classes. Defaults to `mb-3`. */
  className?: string;
}

const BASE_CLASSES = "flex items-center gap-1.5 text-xs text-muted-foreground";

export function Breadcrumb({ to, label, children, className = "mb-3" }: BreadcrumbProps) {
  return (
    <nav
      className={className ? `${BASE_CLASSES} ${className}` : BASE_CLASSES}
      aria-label="Breadcrumb"
    >
      <Link to={to} className="hover:text-foreground transition-colors">
        {label}
      </Link>
      <span aria-hidden="true">/</span>
      {children}
    </nav>
  );
}
