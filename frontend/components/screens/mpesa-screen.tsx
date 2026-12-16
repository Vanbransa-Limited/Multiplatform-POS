"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { db } from "@/db/schema";
import { loadFinancialSnapshot } from "@/services/financial-data";
import { timestamp, paymentAttemptLabel } from "@/services/financial-snapshot";
import { quickFinancialPeriod, tradingRange } from "@/services/financial-period";
import { pullTradingHours, cachedTradingHours } from "@/services/trading-hours";
import { PAGE_SIZE, paginate } from "@/services/paginate";

/**
 * Payments viewer.
 *
 * Reads the same snapshot the financial report and the AI answer from, so the
 * three cannot disagree about what was received. That snapshot already limits a
 * member of staff to their own takings and gives an owner the whole
 * organization, and it marries every receipt to the invoice or order reference
 * it paid for - which is the only way a row here is actionable.
 */

type Row = {
  id: string;
  amount: number;
  method?: string;
  reference?: string;
  status?: string;
  received_at?: unknown;
  phone?: string;
  staff_id?: string;
  invoice_no?: string;
  order_reference?: string;
  customer_order_id?: string;
  customer_name?: string;
  verified?: boolean;
  evidence?: "confirmed" | "cash" | "recorded";
  linked?: boolean;
  /** Money received whose sale is still queued on the till that took it. */
  unsynced?: boolean;
  /** Recorded on this device only; no other screen in the business has it. */
  localOnly?: boolean;
  /** The sale is queued on a till that has published the order for watching. */
  held_on_till?: boolean;
  unapplied?: boolean;
  receiptConflict?: boolean;
};

const CELL = { padding: "12px 16px", fontSize: 13 } as const;
const HEAD_CELL = { padding: "12px 16px", fontSize: 11, color: "var(--text-secondary)" } as const;
const CONTROL = {
  background: "rgba(255,255,255,0.05)",
  border: "1px solid var(--border-color)",
  borderRadius: 6,
  padding: "8px 12px",
  color: "var(--text-primary)",
  fontFamily: "var(--font-main)",
  fontSize: 13,
} as const;
const PRESETS: Record<string, string> = { today: "Today", yesterday: "Yesterday", week: "Past week", month: "Past month" };

const STYLES = `
.mp-head { display: flex; justify-content: space-between; align-items: center; gap: 12px 16px; flex-wrap: wrap; margin-bottom: 18px; }
.mp-head h2 { margin: 0; font-size: 22px; font-weight: 700; }
.mp-controls { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.mp-seg { display: flex; gap: 2px; padding: 3px; border-radius: 12px; background: #0f0a06; border: 1px solid rgba(180,120,60,0.18); }
.mp-seg button { height: 32px; padding: 0 12px; border-radius: 9px; border: 0; background: transparent; color: #a08060; font-size: 12px; font-weight: 700; cursor: pointer; }
.mp-seg button.on { background: #2b1d10; color: #f5ece0; }
.mp-period-wrap { position: relative; }
.mp-period { display: flex; align-items: center; gap: 8px; height: 40px; padding: 0 14px; border-radius: 12px; border: 1px solid rgba(232,165,53,0.45); background: #1a1008; color: #f5ece0; font-size: 13px; font-weight: 700; cursor: pointer; }
.mp-pop { position: absolute; right: 0; top: calc(100% + 8px); z-index: 40; width: 300px; display: flex; flex-direction: column; gap: 12px; padding: 14px; border-radius: 16px; background: #1a1008; border: 1px solid rgba(232,165,53,0.3); box-shadow: 0 20px 50px rgba(0,0,0,0.55); }
.mp-presets { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.mp-presets button { height: 36px; border-radius: 9px; border: 1px solid rgba(180,120,60,0.25); background: transparent; color: #d9c4a8; font-size: 12px; font-weight: 700; cursor: pointer; }
.mp-presets button.on { background: #e8a535; border-color: #e8a535; color: #160d04; }
.mp-custom { display: flex; flex-direction: column; gap: 6px; font-size: 12px; font-weight: 700; color: #a08060; }
.mp-custom span { display: flex; gap: 6px; }
.mp-custom input { flex: 1; min-width: 0; }
.mp-apply { height: 38px; border-radius: 10px; border: 0; background: #e8a535; color: #160d04; font-weight: 800; cursor: pointer; }
.mp-stats { display: flex; gap: 12px 28px; align-items: flex-end; flex-wrap: wrap; margin-bottom: 14px; }
.mp-stats p { margin: 0; font-size: 12px; color: #a08060; }
.mp-big { display: block; margin-top: 2px; font-size: 30px; font-weight: 800; color: #b9d49f; }
.mp-small { display: block; margin-top: 2px; font-size: 22px; font-weight: 700; color: #f3a08c; }
.mp-chip { margin-left: auto; display: flex; align-items: center; gap: 6px; min-height: 36px; padding: 6px 12px; border-radius: 999px; border: 1px solid rgba(232,165,53,0.45); background: rgba(232,165,53,0.08); color: #e8a535; font-size: 12px; font-weight: 700; cursor: pointer; text-align: left; }
.mp-chip span { color: #a08060; font-weight: 600; white-space: nowrap; }
.mp-why { margin: -4px 0 16px; padding: 12px 14px; border-radius: 12px; background: rgba(232,165,53,0.06); border: 1px solid rgba(232,165,53,0.25); font-size: 13px; color: #d9c4a8; }
.mp-why p { margin: 0 0 6px; }
.mp-why .mp-about { margin: 0; font-size: 12px; color: #a08060; }
@media (max-width: 767px) { .mp-chip { margin-left: 0; } .mp-pop { right: auto; left: 0; } }
`;

const PAGER_BUTTON = { ...CONTROL, padding: "6px 12px", fontSize: 12, cursor: "pointer" } as const;

const pad = (h: number) => `${String(h).padStart(2, "0")}:00`;

function formatDate(value: unknown) {
  const millis = timestamp(value);
  if (!Number.isFinite(millis)) return "⚠ No date recorded";
  return new Date(millis).toLocaleString("en-US", {
    month: "numeric", day: "numeric", year: "numeric",
    hour: "numeric", minute: "numeric", hour12: true,
  });
}

/** What this money paid for, in the form somebody can act on. */
function paidFor(row: Row) {
  if (row.receiptConflict) return `${row.invoice_no || row.order_reference || 'Saved sale'} — receipt needs review`;
  if (row.unapplied) return `Received — not applied to ${row.invoice_no || row.order_reference || 'the order'}`;
  // A till's internal key is not an order number. When the sale behind a
  // payment has not reached the server, saying so is more use than printing
  // the key: it names the till holding it rather than looking like a stray.
  if (row.held_on_till && row.order_reference) return `${row.order_reference} · ⚠ still on the till`;
  if (row.unsynced && row.status === "SUCCESS") return "⚠ Sale still on the till — not synced";
  if (row.status === 'SUCCESS' && !row.linked) return 'Received — invoice not matched';
  const named = row.invoice_no || row.order_reference || row.customer_order_id
    || (row.status === "SUCCESS" ? "No matching sale / order" : "-");
  // The money is recorded here and nowhere else, so nobody but this till can
  // see it. Saying so is the difference between "taken" and "banked".
  return row.localOnly ? `${named} · ⚠ on this till only` : named;
}

export function MpesaScreen() {
  // This business's own trading hours, not the built-in fallback: the window
  // and the session filter have to be cut on the same clock.
  const [hours, setHours] = useState(() => cachedTradingHours());
  const today = useMemo(() => quickFinancialPeriod("today", new Date(), hours), [hours]);
  const [start, setStart] = useState(today.start);
  const [end, setEnd] = useState(today.end);
  const [rows, setRows] = useState<Row[]>([]);
  const [names, setNames] = useState<Map<string, string>>(new Map());
  const [note, setNote] = useState("Loading payments...");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("ALL");
  const [session, setSession] = useState("full");
  const [page, setPage] = useState(1);
  // Calm header: one period button, warnings as one chip that explains itself.
  const [preset, setPreset] = useState<string | null>("today");
  const [periodOpen, setPeriodOpen] = useState(false);
  const [about, setAbout] = useState("");
  const [warnings, setWarnings] = useState<string[]>([]);
  const [why, setWhy] = useState(false);

  const load = useCallback(async (from: string, to: string, session = "full") => {
    if (!from || !to || from > to) {
      setNote("Choose a valid start and end date.");
      return;
    }
    setNote("Loading payments...");
    // Trading days, so a night that crosses midnight stays on one report.
    const { from: fromMs, to: toMs } = tradingRange(from, to, session, hours);
    try {
      const report = await loadFinancialSnapshot(fromMs, toMs, session);
      // This screen is M-Pesa. Every other tender belongs in Financials & AI,
      // which has a Method column and is the one place meant to hold them all;
      // a bank transfer listed here reads as a bug rather than as coverage.
      setRows((report.transactions as Row[]).filter(
        (row) => String(row.method || "").replace(/[^A-Za-z]/g, "").toUpperCase().includes("MPESA"),
      ));
      const excluded = Number((report as { outsideCount?: number }).outsideCount) || 0;
      const total = Number((report as { outsideTotal?: number }).outsideTotal) || 0;
      const heldCount = Number((report as { heldCount?: number }).heldCount) || 0;
      const heldTotal = Number((report as { heldTotal?: number }).heldTotal) || 0;
      // A session narrows silently otherwise: a payment taken this afternoon
      // simply is not there, and the screen looks like a quiet day.
      const kes = (value: number) => `KES ${value.toLocaleString(undefined, { minimumFractionDigits: 2 })}`;
      setAbout(report.dataSource
        + (session === "morning" ? ` Morning session only (${pad(hours.dayStartHour)}–${pad(hours.nightStartHour)}).`
          : session === "night" ? ` Night session only (${pad(hours.nightStartHour)}–${pad(hours.dayStartHour)}).`
            : " Full trading day.")
        + " M-Pesa only — every other tender is in Financials & AI.");
      setWarnings([
        // The one line that explains why a manager's screen disagrees with this
        // one: money settled here that has not reached the business yet.
        ...(heldCount ? [`${heldCount} payment${heldCount === 1 ? "" : "s"} (${kes(heldTotal)}) still on this till|They were settled on this till but have not reached the business yet, so no manager can see them. They upload when this till is online.`] : []),
        ...(excluded ? [`${excluded} outside this period|${excluded} payment(s) worth ${kes(total)} were received outside the dates and session chosen, so they are not counted here.`] : []),
      ]);
      setNote("");
    } catch {
      // Offline or signed out: show what this till itself recorded, narrowed to
      // the same period rather than silently showing everything.
      const local = await db.payments.toArray().catch(() => []);
      const mapped = (local as Row[])
        .filter((row) => {
          const at = timestamp((row as { received_at?: unknown; created_at?: unknown }).received_at
            ?? (row as { created_at?: unknown }).created_at);
          return at >= fromMs && at <= toMs;
        })
        .map((row) => ({ ...row, status: "SUCCESS" }));
      mapped.sort((a, b) => timestamp(b.received_at) - timestamp(a.received_at));
      setRows(mapped);
      setAbout("");
      setWarnings([]);
      setNote("Offline: payments recorded on this till only.");
    }
  }, [hours]);

  useEffect(() => {
    void pullTradingHours().then(setHours).catch(() => {});
  }, []);

  useEffect(() => {
    if (!periodOpen) return;
    const close = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !(event.target as Element)?.closest?.(".mp-period-wrap")) setPeriodOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", close); };
  }, [periodOpen]);

  useEffect(() => {
    void load(today.start, today.end);
    void db.users.toArray()
      .then((users) => setNames(new Map((users as { id: string; name?: string }[]).map((u) => [u.id, u.name || u.id]))))
      .catch(() => {});
  }, [load, today.start, today.end]);

  const staffName = useCallback(
    (id?: string) => (id ? names.get(id) || id : "Unattributed"),
    [names],
  );

  // Totals count every payment in the period; only the table is filtered.
  const { successTotal, failedTotal, visible } = useMemo(() => {
    const needle = search.toLowerCase();
    let success = 0;
    let failed = 0;
    const kept: Row[] = [];

    for (const row of rows) {
      const status = row.status || "SUCCESS";
      if (status === "SUCCESS") success += row.amount;
      else if (status === "FAILED") failed += row.amount;

      if (filter !== "ALL" && status !== filter) continue;
      if (needle) {
        const haystack = [row.reference, row.phone, row.invoice_no, row.order_reference,
          row.customer_order_id, row.customer_name, staffName(row.staff_id)]
          .join(" ").toLowerCase();
        if (!haystack.includes(needle)) continue;
      }
      kept.push(row);
    }

    return { successTotal: success, failedTotal: failed, visible: kept };
  }, [rows, search, filter, staffName]);

  // paginate clamps, so a filter that shrinks the list cannot strand the user
  // on an empty page; this only resets the scroll position back to the start.
  useEffect(() => setPage(1), [search, filter, rows]);

  const view = paginate(visible, page, PAGE_SIZE);
  const money = (value: number) => `KES ${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  return (
    <div style={{ padding: 24, color: "var(--text-primary)", maxWidth: 1200, margin: "0 auto" }}>
      <style>{STYLES}</style>
      <div className="mp-head">
        <h2>M-Pesa payments</h2>
        <div className="mp-controls">
          <div className="mp-seg" role="group" aria-label="Trading session">
            {(["full", "morning", "night"] as const).map((option) => (
              <button key={option} type="button" className={session === option ? "on" : ""} aria-pressed={session === option}
                onClick={() => { setSession(option); void load(start, end, option); }}>
                {option === "full" ? "Full day" : option === "morning" ? "Morning" : "Night"}
              </button>
            ))}
          </div>
          <div className="mp-period-wrap">
            <button type="button" className="mp-period" aria-expanded={periodOpen} onClick={() => setPeriodOpen(!periodOpen)}>
              {preset ? PRESETS[preset] : start === end ? start : `${start} – ${end}`}
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#e8a535" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
            </button>
            {periodOpen && (
              <div className="mp-pop">
                <div className="mp-presets">
                  {Object.entries(PRESETS).map(([key, label]) => (
                    <button key={key} type="button" className={preset === key ? "on" : ""} onClick={() => {
                      const range = quickFinancialPeriod(key as "today", new Date(), hours);
                      setStart(range.start); setEnd(range.end); setPreset(key); setPeriodOpen(false);
                      void load(range.start, range.end, session);
                    }}>{label}</button>
                  ))}
                </div>
                <label className="mp-custom">Custom
                  <span>
                    <input id="pay-start" type="date" value={start} aria-label="From" onChange={(event) => { setStart(event.target.value); setPreset(null); }} style={CONTROL} />
                    <input id="pay-end" type="date" value={end} aria-label="To" onChange={(event) => { setEnd(event.target.value); setPreset(null); }} style={CONTROL} />
                  </span>
                </label>
                <button type="button" className="mp-apply" onClick={() => { setPeriodOpen(false); void load(start, end, session); }}>Show these dates</button>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="mp-stats">
        <div><p>Received</p><strong className="mp-big" id="mpesa-total-success">{money(successTotal)}</strong></div>
        <div><p>Failed</p><strong className="mp-small" id="mpesa-total-failed">{money(failedTotal)}</strong></div>
        {warnings.length > 0 && (
          <button type="button" className="mp-chip" aria-expanded={why} onClick={() => setWhy(!why)}>
            ⚠ {warnings.map((w) => w.split("|")[0]).join(" · ")} <span>· {why ? "Hide" : "Why?"}</span>
          </button>
        )}
      </div>
      {why && warnings.length > 0 && (
        <div className="mp-why" role="note">
          {warnings.map((w) => <p key={w}>{w.split("|")[1]}</p>)}
          <p className="mp-about">{about}</p>
        </div>
      )}

      <div style={{ background: "var(--bg-element)", border: "1px solid var(--border-color)", borderRadius: 8, overflow: "hidden" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: 16, borderBottom: "1px solid var(--border-color)", gap: 12, flexWrap: "wrap" }}>
          <div style={{ display: "flex", gap: 12, flex: 1, flexWrap: "wrap" }}>
            <div style={{ position: "relative", flex: 1, minWidth: 200 }}>
              <span style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--text-muted)" }}>🔍</span>
              <input
                type="text"
                id="mpesa-search"
                placeholder="Search invoice, code or staff"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                style={{ ...CONTROL, padding: "8px 12px 8px 32px", width: "100%", boxSizing: "border-box" }}
              />
            </div>
            <select
              id="mpesa-status-filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              style={CONTROL}
            >
              <option value="ALL">All Statuses</option>
              <option value="SUCCESS">Success</option>
              <option value="FAILED">Failed</option>
              <option value="PENDING">Open prompts</option>
              <option value="UNCONFIRMED">Unconfirmed attempts</option>
              <option value="REVIEW">Receipt review</option>
            </select>
          </div>
        </div>

        <div style={{ padding: note ? "10px 16px" : 0, fontSize: 12, color: "var(--text-secondary)", borderBottom: note ? "1px solid var(--border-color)" : 0 }} role="status">
          {note}
        </div>

        <div style={{ overflowX: "auto" }}>
          <table className="pos-table" style={{ width: "100%", borderCollapse: "collapse", textAlign: "left" }}>
            <thead>
              <tr>
                <th style={HEAD_CELL}>DATE/TIME</th>
                <th style={HEAD_CELL}>REFERENCE</th>
                <th style={HEAD_CELL}>ORDER / INVOICE</th>
                <th style={HEAD_CELL}>STAFF</th>
                <th style={HEAD_CELL}>METHOD</th>
                <th style={HEAD_CELL}>AMOUNT (KES)</th>
                <th style={HEAD_CELL}>STATUS</th>
              </tr>
            </thead>
            <tbody id="mpesa-table-body">
              {view.rows.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ padding: 24, textAlign: "center", color: "var(--text-muted)" }}>
                    No payments in this period.
                  </td>
                </tr>
              ) : (
                view.rows.map((row) => {
                  const status = row.status || "SUCCESS";
                  // Money counted as received but not provider-confirmed is amber, never green.
                  const isSuccess = status === "SUCCESS" && row.evidence !== "recorded";
                  const isPending = status === "PENDING" || status === 'UNCONFIRMED' || status === 'REVIEW' || (status === "SUCCESS" && !isSuccess);
                  return (
                    <tr key={row.id} style={{ borderBottom: "1px solid var(--border-color)" }}>
                      <td style={{ ...CELL, color: "var(--text-muted)" }}>{formatDate(row.received_at)}</td>
                      <td style={{ ...CELL, fontFamily: "monospace", fontWeight: 600 }}>
                        <span style={{ background: "rgba(255,255,255,0.05)", padding: "4px 8px", borderRadius: 4 }}>
                          {row.reference || row.id}
                        </span>
                        {row.verified === false && (
                          <div style={{ fontSize: 10, color: "var(--text-muted)", marginTop: 4 }}>unverified</div>
                        )}
                      </td>
                      <td style={CELL}>
                        {paidFor(row)}
                        {row.customer_name && (
                          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{row.customer_name}</div>
                        )}
                      </td>
                      <td style={CELL}>{staffName(row.staff_id)}</td>
                      <td style={CELL}>{row.method || "-"}</td>
                      <td style={{ ...CELL, fontWeight: 700, color: "#F59E0B" }}>
                        {row.amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </td>
                      <td style={{ padding: "12px 16px" }}>
                        <span style={{ background: isSuccess ? "rgba(16, 185, 129, 0.1)" : isPending ? "rgba(245, 158, 11, 0.1)" : "rgba(244, 63, 94, 0.1)", color: isSuccess ? "var(--accent-green)" : isPending ? "var(--accent-amber)" : "var(--accent-rose)", padding: "4px 8px", borderRadius: 4, fontSize: 10, fontWeight: 800 }}>
                          {paymentAttemptLabel(row)}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {view.total > 0 && (
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "12px 16px", borderTop: "1px solid var(--border-color)", fontSize: 12, color: "var(--text-secondary)" }}>
            <span>{`Showing ${view.from}-${view.to} of ${view.total}`}</span>
            <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <button
                type="button"
                onClick={() => setPage(view.page - 1)}
                disabled={view.page <= 1}
                style={PAGER_BUTTON}
              >
                Prev
              </button>
              <span>{`Page ${view.page} of ${view.pages}`}</span>
              <button
                type="button"
                onClick={() => setPage(view.page + 1)}
                disabled={view.page >= view.pages}
                style={PAGER_BUTTON}
              >
                Next
              </button>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
