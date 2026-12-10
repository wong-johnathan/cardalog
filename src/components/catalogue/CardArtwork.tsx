"use client";
import { useState } from "react";
import { ArtFallback } from "./ArtFallback";
import styles from "./catalogue.module.css";

export function CardArtwork({ name, url, fill = false }: { name: string; url: string | null; fill?: boolean }) {
  const src = url && /^\/api\/catalogue\/cards\/[a-f0-9-]+\/art$/i.test(url) ? `${url}${fill ? "?fill=1" : ""}` : null;
  const [failed, setFailed] = useState<string | null>(null);
  if (!src || failed === src) return <ArtFallback name={name} />;
  return <span className={styles.artImage}>
    {/* Preserve the original card image, including copyright and artist marks. */}
    {/* eslint-disable-next-line @next/next/no-img-element */}
    <img src={src} alt={`${name} card image`} loading="lazy" decoding="async" width={250} height={350} onError={() => setFailed(src)} />
    <small>Image: Scryfall. Cardalog is unofficial fan content, not endorsed by Wizards. Portions © Wizards of the Coast LLC.</small>
  </span>;
}
