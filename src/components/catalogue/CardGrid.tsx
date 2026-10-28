import styles from "./catalogue.module.css";
import type { PublicCard } from "./types";
import { CardCard } from "./CardCard";

export function CardGrid({ rows, emptyNote }: { rows: readonly PublicCard[]; emptyNote?: string }) {
  if (rows.length === 0) {
    return <p className="support" role="status">{emptyNote ?? "No cards match this view."}</p>;
  }
  return (
    <ul className={styles.grid}>
      {rows.map((card) => (
        <li key={card.id}>
          <CardCard card={card} />
        </li>
      ))}
    </ul>
  );
}
