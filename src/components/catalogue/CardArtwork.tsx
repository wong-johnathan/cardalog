"use client";
import { useState } from "react";
import { ArtFallback } from "./ArtFallback";
import type { Game } from "./types";
import styles from "./catalogue.module.css";

const credits: Partial<Record<Game, string>> = {
  MTG: "Image: Scryfall. Cardalog is unofficial fan content, not endorsed by Wizards. Portions © Wizards of the Coast LLC.",
  LORCANA: "Image: Ravensburger via LorcanaJSON. Disney Lorcana © Disney. Cardalog is not published, endorsed or specifically approved by Disney or Ravensburger.",
  POKEMON: "Image: TCGdex. Pokémon card artwork © its respective rights holders. Cardalog is not affiliated with or endorsed by Nintendo or The Pokémon Company.",
  RIFTBOUND: "Image: Riot Games via riftbound-card-data. Assets owned by Riot Games. Riot Games does not endorse or sponsor Cardalog.",
};
export function CardArtwork({ name, url, game, fill = false }: { name: string; url: string | null; game: Game; fill?: boolean }) {
  const src = url && /^\/api\/catalogue\/cards\/[a-f0-9-]+\/art$/i.test(url) ? `${url}${fill ? "?fill=1" : ""}` : null;
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src || !credits[game]) return <ArtFallback name={name} />;
  return <span className={styles.artImage}>
    {/* Preserve the original card image, including copyright and artist marks. */}
    {/* eslint-disable-next-line @next/next/no-img-element */}
    <img src={src} alt={`${name} card image`} loading="lazy" decoding="async" width={250} height={350} onError={() => setFailed(src)} />
    <small>{credits[game]}</small>
  </span>;
}
