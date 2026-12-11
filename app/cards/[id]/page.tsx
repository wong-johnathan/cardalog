import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { GameScopeHint } from "../../../src/components/shell/GameWorkspaceNav";
import { gameSectionHref, gameWorkspaceHref } from "../../../src/components/shell/game-navigation";
import { loadDetail, loadHistory, SITE_URL, UNAVAILABLE_NOTICE } from "../../../src/components/catalogue/load";
import { ReferencePrice } from "../../../src/components/catalogue/ReferencePrice";
import { CardArtwork } from "../../../src/components/catalogue/CardArtwork";
import { PriceHistory } from "../../../src/components/insights/PriceHistory";
import { AnalysisPanel } from "../../../src/components/insights/AnalysisPanel";
import { catalogueModeLabel, FINISH_LABELS, GAME_LABELS } from "../../../src/components/catalogue/money";
import { serializeJsonLd } from "../../../src/components/catalogue/seo";
import styles from "../../../src/components/insights/insights.module.css";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ id: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { id } = await params;
  const result = await loadDetail(id);
  if (!result.ok) return { title: "Card" };
  const card = result.data;
  return {
    title: card.name,
    description: card.faces[0]?.text ?? `${card.name} card detail.`,
    alternates: { canonical: `${SITE_URL}/cards/${encodeURIComponent(id)}` },
    robots: card.mode === "fixture" ? { index: true, follow: true } : { index: false, follow: false },
  };
}

function attributeValue(value: string | number | boolean | string[] | undefined): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) return value.join(", ");
  if (typeof value === "boolean") return value ? "yes" : "no";
  return String(value);
}

export default async function CardDetailPage({ params }: Props) {
  const { id } = await params;
  const result = await loadDetail(id);
  if (!result.ok) {
    if (result.code === "NOT_FOUND") notFound();
    return <p className="notice" role="status">{UNAVAILABLE_NOTICE}</p>;
  }
  const card = result.data;
  // Real history uses a current UTC calendar window, preserving missing
  // dates. The deliberately synthetic fixture window remains deterministic.
  const end = new Date();
  const start = new Date(end.getTime() - 29 * 86400000);
  const history = card.mode === "fixture" ? await loadHistory(id, "2026-01-01", "2026-01-07") :
    await loadHistory(id, start.toISOString().slice(0, 10), end.toISOString().slice(0, 10));

  return (
    <>
      <GameScopeHint game={card.game} path={`/cards/${encodeURIComponent(card.id)}`} />
      <p className="support"><a href={gameWorkspaceHref(card.game)}>{GAME_LABELS[card.game] ?? card.game}</a> · <a href={gameSectionHref("/catalogue", card.game)}>Catalogue</a></p>
      <h1>{card.name}</h1>
      {card.mode === "live" && <p className="support">{catalogueModeLabel(card.mode)} · {card.notice}</p>}
      <div className={styles.section}>
        <CardArtwork name={card.name} url={card.art.url} game={card.game} fill />
      </div>
      <ReferencePrice reference={card.reference} />
      <div className="actions">
        <a className="button primary" href={`/collection?game=${encodeURIComponent(card.game)}&variant_id=${encodeURIComponent(card.id)}`}>Manage my copies</a>
        <a className="button" href={`/marketplace/sell?game=${encodeURIComponent(card.game)}&variant_id=${encodeURIComponent(card.id)}`}>Sell copies</a>
      </div>

      <section className={styles.section} aria-labelledby="identity-heading">
        <h2 id="identity-heading">Identity</h2>
        <ul className={styles.identityList}>
          <li><strong>Game</strong>{GAME_LABELS[card.game] ?? card.game}</li>
          <li><strong>Set</strong>{typeof card.attributes.set_name === "string" ? `${card.attributes.set_name} (${card.set_code})` : card.set_code}</li>
          <li><strong>Collector number</strong>{card.collector_number}</li>
          <li><strong>Language</strong>{card.language === "en" ? "English" : card.language}</li>
          <li><strong>Finish</strong>{FINISH_LABELS[card.finish] ?? card.finish}</li>
          <li><strong>Promo</strong>{card.is_promo ? "Yes" : "No"}</li>
          <li><strong>Released</strong>{card.release_date ?? "—"}</li>
        </ul>
      </section>

      {card.faces.length > 0 && (
        <section className={styles.section} aria-labelledby="faces-heading">
          <h2 id="faces-heading">Faces</h2>
          <ul className={styles.faceList}>
            {card.faces.map((face) => (
              <li key={face.name}>
                <h3>{face.name}</h3>
                <p className={styles.faceText}>{face.text}</p>
              </li>
            ))}
          </ul>
        </section>
      )}

      {Object.keys(card.attributes).some(key => key !== "set_name") && (
        <section className={styles.section} aria-labelledby="attributes-heading">
          <h2 id="attributes-heading">Attributes</h2>
          <ul className={styles.attributeList}>
            {Object.entries(card.attributes).filter(([key]) => key !== "set_name").map(([key, value]) => (
              <li key={key}>{key}: {attributeValue(value)}</li>
            ))}
          </ul>
        </section>
      )}

      {history.ok ? (
        <PriceHistory variantId={id} days={history.data.days} />
      ) : (
        <section className={styles.section}>
          <h2>Reference history</h2>
          <p className="support">Reference history is unavailable in this deployment.</p>
        </section>
      )}

      {card.mode === "fixture" && <AnalysisPanel game={card.game} name={card.name} />}

      {card.mode === "fixture" && <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: serializeJsonLd({
            "@context": "https://schema.org",
            "@type": "CreativeWork",
            name: card.name,
            description: card.faces[0]?.text ?? undefined,
            url: `${SITE_URL}/cards/${encodeURIComponent(card.id)}`,
            genre: card.game,
          }),
        }}
      />}
    </>
  );
}
