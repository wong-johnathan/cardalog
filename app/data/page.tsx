import Link from "next/link";
import { GAME_REGISTRY } from "../../src/games";
import { gameWorkspaceHref } from "../../src/components/shell/game-navigation";
import { getCatalogueDb } from "../../src/server/catalogue/runtime";
import { readTcgcsvStatus, type SyncStatus } from "../../src/server/ingestion/status";

export const dynamic = "force-dynamic";
export const metadata = { title: "Data management", robots: { index: false, follow: false } };

const stateLabels: Record<SyncStatus["state"], string> = {
  DISABLED: "Not approved / disabled",
  WAITING: "Waiting for first sync",
  COMPLETE: "Snapshot imported",
  IN_PROGRESS: "Synchronizing",
  NEEDS_RETRY: "Waiting for retry",
};
const number = new Intl.NumberFormat("en");
const time = (value: string | null) => value ? value.replace("T", " ").slice(0, 19) + " UTC" : "Not available";

export default async function DataPage() {
  let rows: readonly SyncStatus[] | null = null;
  try { rows = await readTcgcsvStatus(getCatalogueDb()); } catch { /* Absent/failed source is unavailable, never falsely marked successful. */ }
  return <>
    <section className="page-intro">
      <p className="eyebrow">Provider operations</p><h1>Data management</h1>
      <p>Monitor the private TCGCSV catalogue and USD market-price snapshots. Each game has an independent progress checkpoint; a failed game does not discard the other games&apos; previous data.</p>
    </section>
    <div className="actions"><Link className="button" href="/data" prefetch={false}>Refresh status</Link><Link className="button" href="/catalogue">Catalogue</Link></div>
    {!rows ? <p role="status" className="notice">Provider status is unavailable. Ensure the database initializer has completed.</p> : <div className="game-workspace-grid">
      {rows.map(row => <article className="panel" key={row.game_code}>
        <p className="eyebrow">TCGCSV · {row.enabled ? "Approved" : "Disabled"}</p>
        <h2>{GAME_REGISTRY[row.game_code].label}</h2>
        <p><strong>{stateLabels[row.state]}</strong></p>
        <dl><dt>Imported printings</dt><dd>{number.format(row.printings)}</dd><dt>Imported physical finishes</dt><dd>{number.format(row.variants)}</dd>
          <dt>Finishes with a latest known quote</dt><dd>{number.format(row.priced_variants)} of {number.format(row.variants)}</dd>
          <dt>Latest known USD market quote</dt><dd>{time(row.latest_quote)}</dd>
          <dt>Last staged snapshot</dt><dd>{row.snapshot_version ?? "None"}</dd>
          <dt>Rows accepted across syncs</dt><dd>{number.format(row.accepted_count ?? 0)}</dd>
          <dt>Rows quarantined across syncs</dt><dd>{number.format(row.quarantine_count ?? 0)}</dd>
        </dl>
        <Link href={gameWorkspaceHref(row.game_code)} className="button">Open workspace</Link>
      </article>)}
    </div>}
    <p className="support">Market quotes are provider reference observations, not guaranteed sale prices. Missing and unmapped variants have no inferred price. The worker checks the provider&apos;s published update stamp on its normal schedule; the operator can restart the worker to request an immediate check without starting a duplicate import.</p>
  </>;
}
