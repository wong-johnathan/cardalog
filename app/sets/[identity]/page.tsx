import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CatalogueTabs } from "../../../src/components/catalogue/CatalogueTabs";
import { loadSet, SITE_URL, UNAVAILABLE_NOTICE } from "../../../src/components/catalogue/load";
import { SetCompletion } from "../../../src/components/insights/SetCompletion";
import { OwnerSetCompletion } from "../../../src/components/insights/OwnerSetCompletion";
import { isGameCode } from "../../../src/games";
import { catalogueModeLabel, GAME_LABELS } from "../../../src/components/catalogue/money";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ identity: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { identity } = await params;
  const decoded = decodeURIComponent(identity);
  return {
    title: `Set ${decoded}`,
    description: `Card set ${decoded} completion and targets.`,
    alternates: { canonical: `${SITE_URL}/sets/${encodeURIComponent(decoded)}` },
    robots: { index: false, follow: false },
  };
}

export default async function SetDetailPage({ params, searchParams }: Props) {
  const { identity } = await params;
  const decoded = decodeURIComponent(identity);
  const query = await searchParams;
  const mode = query.mode === "ALL_FINISHES" ? "ALL_FINISHES" : "PRINTINGS";
  const includePromos = query.include_promos === "true";
  const result = await loadSet(decoded, { mode, include_promos: includePromos });
  if (!result.ok) {
    if (result.code === "NOT_FOUND") notFound();
    return <p className="notice" role="status">{UNAVAILABLE_NOTICE}</p>;
  }
  const set = result.data;
  const game = decoded.split(":")[0] ?? "";
  const setName = set.targets[0]?.attributes.set_name;
  return (
    <>
      <p className="support">{GAME_LABELS[game] ?? game}</p>
      <h1>{typeof setName === "string" ? setName : decoded}</h1>
      <CatalogueTabs active="sets" game={isGameCode(game) ? game : "ALL"} />
      <form method="get" action={`/sets/${encodeURIComponent(decoded)}`} className="panel" style={{ margin: "16px 0" }}>
        <div className="field">
          <label htmlFor="mode">Completion mode</label>
          <select id="mode" name="mode" defaultValue={mode}>
            <option value="PRINTINGS">One per English printing</option>
            <option value="ALL_FINISHES">All finishes</option>
          </select>
        </div>
        <div className="field">
          <label style={{ display: "flex", gap: 8, alignItems: "center", fontWeight: 400 }}>
            <input type="checkbox" name="include_promos" value="true" defaultChecked={includePromos} style={{ width: 20, height: 20, minHeight: 20 }} />
            Include promo cards
          </label>
        </div>
        <button type="submit" className="button primary">Update</button>
      </form>
      <SetCompletion completion={set.completion} targets={set.targets} />
      <OwnerSetCompletion identity={set.identity} mode={mode} includePromos={includePromos} />
      <p className="support">{catalogueModeLabel(set.mode)} · {set.notice}</p>
    </>
  );
}
