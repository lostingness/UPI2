// Shared server-safe UI helpers (formatting, status, cards, empty states).
// Ledger direction: mono figures, one format (₹ with 2dp), sentence case,
// quiet status text — no glowing pills, no icons stuffed into stat cards.
// Axion accents: near-monochrome surfaces, one orange (--accent-text for
// text, --accent-strong for fills — both AA-safe, see globals.css).

export function inr(amount: number | string | null | undefined): string {
  const n = Number(amount ?? 0);
  if (!Number.isFinite(n)) return "₹0.00";
  return `₹${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const istDate = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric",
});
const istDateTime = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric",
  hour: "numeric", minute: "2-digit", hour12: true,
});

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : istDate.format(d);
}
export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : istDateTime.format(d) + " IST";
}

export type OrderStatus = "pending" | "paid" | "expired" | "review" | "failed";

const STATUS_STYLE: Record<string, string> = {
  paid: "text-emerald-700 dark:text-emerald-300",
  pending: "text-amber-700 dark:text-amber-300",
  review: "text-sky-700 dark:text-sky-300",
  expired: "text-[var(--faint)]",
  failed: "text-red-700 dark:text-red-300",
  active: "text-emerald-700 dark:text-emerald-300",
  disabled: "text-[var(--faint)]",
  delivered: "text-emerald-700 dark:text-emerald-300",
  blocked: "text-red-700 dark:text-red-300",
  sandbox: "text-amber-700 dark:text-amber-300",
  live: "text-emerald-700 dark:text-emerald-300",
  // SaaS subscription / invoice / billing-payment statuses (migration 019).
  trialing: "text-sky-700 dark:text-sky-300",
  past_due: "text-red-700 dark:text-red-300",
  grace: "text-amber-700 dark:text-amber-300",
  cancelled: "text-[var(--faint)]",
  suspended: "text-red-700 dark:text-red-300",
  unpaid: "text-amber-700 dark:text-amber-300",
  overdue: "text-red-700 dark:text-red-300",
  pending_verification: "text-sky-700 dark:text-sky-300",
  verified: "text-emerald-700 dark:text-emerald-300",
  rejected: "text-red-700 dark:text-red-300",
  awaiting_payment: "text-amber-700 dark:text-amber-300",
  legacy_grandfathered: "text-emerald-700 dark:text-emerald-300",
  approved: "text-emerald-700 dark:text-emerald-300",
  inactive: "text-[var(--faint)]",
  refunded: "text-sky-700 dark:text-sky-300",
  requires_review: "text-sky-700 dark:text-sky-300",
};

const STATUS_DOT: Record<string, string> = {
  paid: "bg-emerald-400", pending: "bg-amber-400", review: "bg-sky-400",
  expired: "bg-slate-500", failed: "bg-red-400", active: "bg-emerald-400",
  disabled: "bg-slate-500", delivered: "bg-emerald-400", blocked: "bg-red-400",
  sandbox: "bg-amber-400", live: "bg-emerald-400",
  trialing: "bg-sky-400", past_due: "bg-red-400", grace: "bg-amber-400",
  cancelled: "bg-slate-500", suspended: "bg-red-400", unpaid: "bg-amber-400",
  overdue: "bg-red-400", pending_verification: "bg-sky-400",
  verified: "bg-emerald-400", rejected: "bg-red-400",
  awaiting_payment: "bg-amber-400", legacy_grandfathered: "bg-emerald-400",
  approved: "bg-emerald-400", inactive: "bg-slate-500", refunded: "bg-sky-400",
  requires_review: "bg-sky-400",
};

export function StatusPill({ status, label }: { status: string; label?: string }) {
  const style = STATUS_STYLE[status] ?? STATUS_STYLE.expired;
  const dot = STATUS_DOT[status] ?? STATUS_DOT.expired;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs font-medium ring-1 ring-[var(--border)] ${style}`}>
      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} aria-hidden="true" />
      {label ?? status}
    </span>
  );
}

export function initials(name: string | null | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  return (parts[0][0] + (parts[1]?.[0] ?? "")).toUpperCase();
}

export function Avatar({ name, className = "h-10 w-10 text-sm" }: { name: string | null | undefined; className?: string }) {
  return (
    <span className={`inline-flex shrink-0 items-center justify-center rounded-lg bg-[var(--accent)]/10 font-medium text-[var(--accent-text)] ring-1 ring-[var(--accent)]/25 ${className}`}>
      {initials(name)}
    </span>
  );
}

export function EmptyState({ title, hint, children }: { title: string; hint?: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
      <div className="grid h-12 w-12 place-items-center rounded-xl bg-[var(--surface-2)] text-[var(--accent-text)] ring-1 ring-[var(--border)]">
        <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
          <circle cx="12" cy="12" r="9" /><path d="M8 12h8" />
        </svg>
      </div>
      <p className="mt-4 text-sm font-medium text-[var(--text)]">{title}</p>
      {hint && <p className="mt-1 max-w-sm text-sm text-[var(--muted)]">{hint}</p>}
      {children && <div className="mt-5">{children}</div>}
    </div>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div>
        <h1 className="text-xl font-medium text-[var(--text)] sm:text-2xl">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-[var(--muted)]">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** Stat card: label, big figure, change vs a stated reference. No sparklines,
    mini-bars or icons — the number is the content. */
export function StatCard({ label, value, hint, children }: { label: string; value: string; hint?: string; children?: React.ReactNode }) {
  return (
    <div className="card p-4 sm:p-5">
      <span aria-hidden="true" className="mb-3 block h-0.5 w-6 rounded-full bg-[var(--accent)]/70" />
      <div className="font-mono text-[11px] font-bold uppercase tracking-[0.08em] text-[var(--faint)]">{label}</div>
      <div className="mt-2 truncate font-mono text-xl font-medium text-[var(--text)] tabular-nums sm:text-2xl">
        {children ?? value}
      </div>
      {hint && <div className="mt-1.5 text-xs text-[var(--muted)]">{hint}</div>}
    </div>
  );
}

export function DbNotConfigured({ context }: { context?: string }) {
  return (
    <div className="card border-amber-500/30 p-6">
      <h2 className="text-base font-medium text-amber-700 dark:text-amber-300">Database not configured</h2>
      <p className="mt-2 text-sm text-[var(--muted)]">
        {context ?? "This page needs the database."} Set the Neon pooled{" "}
        <code className="kbd">DATABASE_URL</code> environment variable and run{" "}
        <code className="kbd">npm run migrate</code> (see <code className="kbd">db/README.md</code>).
        Nothing here is faked — no orders, accounts or settings can be shown until the database is connected.
      </p>
      <p className="mt-3 text-sm">
        <a href="/setup" className="font-medium text-[var(--accent-text)] hover:opacity-80">Go to setup</a>
        {" · "}
        <a href="/api/health" className="font-medium text-[var(--accent-text)] hover:opacity-80">Check /api/health</a>
      </p>
    </div>
  );
}

export function ErrorBox({ message }: { message: string }) {
  return (
    <div className="card border-red-500/30 p-6">
      <h2 className="text-base font-medium text-red-700 dark:text-red-300">Something went wrong</h2>
      <p className="mt-2 text-sm text-[var(--muted)]">{message}</p>
      <p className="mt-3 text-sm"><a href="/dashboard" className="font-medium text-[var(--accent-text)] hover:opacity-80">Back to dashboard</a></p>
    </div>
  );
}

/** 16px line icon, 1.5 stroke, text-role colour. One set for the whole UI. */
export function Icon({ d, className = "h-4 w-4" }: { d: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

export const ICONS = {
  dashboard: "M3 12l9-8 9 8M5 10v10h5v-6h4v6h5V10",
  orders: "M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01",
  plus: "M12 5v14M5 12h14",
  accounts: "M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7zM3 10h18",
  settings: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.55-1 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.01a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55h.01a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.01a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.55 1z",
  sandbox: "M9 3h6M10 3v5.5L4.5 18a2 2 0 0 0 1.8 3h11.4a2 2 0 0 0 1.8-3L14 8.5V3",
  admin: "M12 3l7 3v5c0 4.5-3 8.5-7 10-4-1.5-7-5.5-7-10V6l7-3z",
  merchants: "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75",
  webhooks: "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71",
  audit: "M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zM14 2v6h6M9 13h6M9 17h6",
  debug: "M12 2v4M12 18v4M2 12h4M18 12h4M5 5l2.5 2.5M16.5 16.5L19 19M19 5l-2.5 2.5M7.5 16.5L5 19",
  docs: "M4 19.5A2.5 2.5 0 0 1 6.5 17H20V2H6.5A2.5 2.5 0 0 0 4 4.5v15zM4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5",
  check: "m5 12.5 4.5 4.5L19 7.5",
  warn: "M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z",
  chart: "M3 3v18h18M7 14l4-4 3 3 5-6",
  wallet: "M21 12V7H5a2 2 0 0 1 0-4h14v4M3 5v14a2 2 0 0 0 2 2h16v-5M18 12a2 2 0 0 0 0 4h4v-4h-4z",
  shield: "M12 22s8-3.5 8-10V5l-8-3-8 3v7c0 6.5 8 10 8 10zM9 11.5l2 2 4-4",
  qr: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h3v3h-3zM20 14h1M14 20h1M20 20h1M17 17h1",
  receipt: "M5 3h14v18l-2-1.5L15 21l-2-1.5L11 21l-2-1.5L7 21l-2-1.5V3zM9 7h6M9 11h6",
  plans: "M12 2 2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5",
  mail: "M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM22 6l-10 7L2 6",
  activity: "M22 12h-4l-3 9L9 3l-3 9H2",
  repeat: "M17 1l4 4-4 4M3 11V9a4 4 0 0 1 4-4h14M7 23l-4-4 4-4M21 13v2a4 4 0 0 1-4 4H3",
} as const;
