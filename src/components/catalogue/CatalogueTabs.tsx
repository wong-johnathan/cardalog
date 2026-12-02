import styles from "./catalogue.module.css";
import { gameSectionHref, type GameScope, type GameSection } from "../shell/game-navigation";

export type CatalogueTab = "cards" | "sets" | "movers";

const TABS: ReadonlyArray<{ id: CatalogueTab; label: string; path: GameSection }> = [
  { id: "cards", label: "Cards", path: "/catalogue" },
  { id: "sets", label: "Sets", path: "/sets" },
  { id: "movers", label: "Price movers", path: "/prices/movers" },
];

export function CatalogueTabs({ active, game = "ALL" }: { active: CatalogueTab; game?: GameScope }) {
  return (
    <nav className={styles.tabs} aria-label="Catalogue sections">
      {TABS.map((tab) => (
        <a
          key={tab.id}
          href={gameSectionHref(tab.path, game)}
          aria-current={active === tab.id ? "page" : undefined}
          className={styles.tab}
        >
          {tab.label}
        </a>
      ))}
    </nav>
  );
}
