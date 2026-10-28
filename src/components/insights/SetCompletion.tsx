import styles from "./insights.module.css";
import type { Completion, PublicCard } from "../catalogue/types";


// Public set-completion disclosure. Owner holdings are never requested here
// (owned_scope NOT_REQUESTED). The service computes completion with an empty
// holdings map for its public denominator, which is NOT evidence of zero owned.
// Do not expose those placeholder counts/missing estimates as personal truth.
export function SetCompletion({ completion, targets }: { completion: Completion; targets: readonly PublicCard[] }) {
  const nameFor = (id: string): string => {
    const target = targets.find(
      (t) => (completion.mode === "PRINTINGS" ? t.printing_id === id : t.id === id),
    );
    return target?.name ?? id;
  };
  return (
    <section className={styles.section} aria-labelledby="set-completion">
      <h2 id="set-completion">Public set targets</h2>
      <p className={styles.denominator}>
        <strong>{completion.denominator} public {completion.denominator === 1 ? "target" : "targets"}</strong>
      </p>
      <p className="support">Holdings not requested. Personal completion and missing-copy estimates are unavailable; this is not a zero-owned collection.</p>
      <p className="support">
        Denominator: one target per English {completion.mode === "PRINTINGS" ? "printing" : "finish variant"}
        {completion.include_promos ? ", including promos" : ", promos excluded"}. Duplicates do not count.
      </p>
      {completion.missing.length === 0 ? (
        <p className="support">No public targets in this scope.</p>
      ) : (
        <div className={styles.tableScroll}>
          <table className={styles.table}>
            <caption className="support">Public targets in the selected scope, not your missing cards.</caption>
            <thead>
              <tr>
                <th scope="col">Target</th>
                <th scope="col">Eligible variants</th>
              </tr>
            </thead>
            <tbody>
              {completion.missing.map((missing) => (
                <tr key={missing.id}>
                  <td>{nameFor(missing.id)}</td>
                  <td>{missing.eligible_variants.length}</td>

                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

    </section>
  );
}
