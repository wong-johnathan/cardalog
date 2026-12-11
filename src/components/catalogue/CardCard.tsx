import Link from "next/link";
import styles from "./catalogue.module.css";
import type { PublicCard } from "./types";
import { CardArtwork } from "./CardArtwork";
import { FINISH_LABELS, GAME_LABELS } from "./money";

// One public catalogue card. Identity fields are the only public projection the
// browse read model exposes; reference prices are surfaced on the detail page
// where the read model provides them.
export function CardCard({ card }: { card: PublicCard }) {
  const languageLabel = card.language === "en" ? "English" : card.language;
  return (
    <Link href={`/cards/${encodeURIComponent(card.id)}`} className={styles.card}>
      <CardArtwork name={card.name} url={card.art.url} game={card.game} />
      <span className={styles.cardBody}>
        <span className={styles.cardName}>{card.name}</span>
        <span className={styles.cardGame}>{GAME_LABELS[card.game] ?? card.game}</span>
        <span className={styles.cardMeta}>
          {typeof card.attributes.set_name === "string" ? card.attributes.set_name : card.set_code} · {card.collector_number}
        </span>
        <span className={styles.cardMeta}>
          {FINISH_LABELS[card.finish] ?? card.finish} · {languageLabel}
          {card.is_promo ? " · promo" : ""}
        </span>
      </span>
    </Link>
  );
}
