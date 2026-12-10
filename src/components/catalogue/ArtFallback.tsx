import styles from "./catalogue.module.css";

// Labelled fallback for disabled, unmatched or unavailable artwork.
export function ArtFallback({ name, reason = "ART_UNAVAILABLE" }: { name: string; reason?: string }) {
  return (
    <div className={styles.artFallback} role="img" aria-label={`Artwork unavailable for ${name}`}>
      <svg viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <rect x="2" y="2" width="36" height="36" rx="6" stroke="currentColor" strokeWidth="1.5" />
        <path d="M2 28l9-9 7 7 6-6 14 14" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        <circle cx="27" cy="11" r="3" stroke="currentColor" strokeWidth="1.5" />
      </svg>
      <span>Art unavailable</span>
      <span className={styles.artReason}>{reason === "ART_UNAVAILABLE" ? "No available image" : reason}</span>
    </div>
  );
}
