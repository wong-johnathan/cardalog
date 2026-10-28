import styles from "./catalogue.module.css";

export type CatalogueTab = "cards" | "sets" | "movers";

const TABS: ReadonlyArray<{ id: CatalogueTab; label: string; href: string }> = [
  { id: "cards", label: "Cards", href: "/catalogue" },
  { id: "sets", label: "Sets", href: "/sets" },
  { id: "movers", label: "Price movers", href: "/prices/movers" },
];

export function CatalogueTabs({ active }: { active: CatalogueTab }) {
  return (
    <nav className={styles.tabs} aria-label="Catalogue sections">
      {TABS.map((tab) => (
        <a
          key={tab.id}
          href={tab.href}
          aria-current={active === tab.id ? "page" : undefined}
          className={styles.tab}
        >
          {tab.label}
        </a>
      ))}
    </nav>
  );
}
