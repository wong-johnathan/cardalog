import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Browser } from "@playwright/test";
import { withDisposablePostgres } from "../../../scripts/disposable-postgres.mjs";
import { ingestionFixture } from "../../db/ingestion/fixture";
import { seed } from "../../db/schema/fixtures";
import { catalogueFixtures } from "../../../fixtures/catalogue/corpus";
import { prepareFixturePage } from "../../../src/server/ingestion/adapter";
import { CatalogueReader } from "../../../src/server/catalogue/service";


const port = 3101;
const base = `http://127.0.0.1:${port}`;
const hashOpaqueToken = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");
let failures = 0;
const record = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
};

await withDisposablePostgres({ ...process.env, CARDALOG_DISPOSABLE_DB: "1" }, async (databaseUrl: string) => {
  process.env.TEST_DATABASE_URL = databaseUrl;
  process.env.CARDALOG_DISPOSABLE_DB = "1";
  const fixture = await ingestionFixture();
  let server: ReturnType<typeof spawn> | undefined;
  let browser: Browser | undefined;
  try {
    const observedAt = new Date().toISOString();
    for (const game of ["MTG", "POKEMON", "GA", "RIFTBOUND", "LORCANA"] as const) {
      const page = prepareFixturePage(catalogueFixtures.filter((row) => row.game === game), `f2-ssr:${game}`, null);
      page.observed_at = observedAt;
      if (game === "MTG") await fixture.apply(page);
      else {
        const lease = (await fixture.c.query("SELECT * FROM claim_job_v1('ingestion',$1,60)", [`SYNTHETIC:v1:${game}`])).rows[0];
        await fixture.apply(page, fixture.c, lease);
      }
    }

    const users = await seed(fixture.db.c);
    await fixture.db.c.query(`GRANT SELECT ON "User","Session","Lot" TO "${fixture.role}"`);
    const reader = new CatalogueReader(fixture.runtime, true);
    const cards = (await reader.browse({ game: "ALL", page_size: "100" })).rows;
    const owned = cards.find((card) => card.game === "MTG" && card.finish === "NORMAL" && !card.is_promo)!;
    const token = "f2-real-ssr-owner-session";
    const sessionId = randomUUID();
    const lotId = randomUUID();
    for (const table of ["Session", "Lot"]) await fixture.db.c.query(`ALTER TABLE "${table}" DISABLE TRIGGER guard_admit`);
    try {
      await fixture.db.c.query('INSERT INTO "Session" VALUES ($1,$2,$3,now()+interval \'1 hour\',NULL)', [sessionId, users.seller, hashOpaqueToken(token)]);
      await fixture.db.c.query('INSERT INTO "Lot"(id,user_id,variant_id,condition,quantity,unit_cost_cents,cost_provenance,acquired_at,fifo_tie_id) VALUES($1,$2,$3,\'NM\',1,7654321,\'RECORDED\',\'2020-02-03\',$1)', [lotId, users.seller, owned.id]);
    } finally {
      for (const table of ["Session", "Lot"]) await fixture.db.c.query(`ALTER TABLE "${table}" ENABLE TRIGGER guard_admit`);
    }
    await fixture.db.c.query(`ALTER ROLE "${fixture.role}" SET search_path TO "${fixture.db.schema}"`);

    server = spawn("node_modules/.bin/next", ["start", "-p", String(port)], {
      env: {
        ...process.env,
        DATABASE_URL: fixture.roleUrl,
        CATALOGUE_MODE: "fixture",
        AI_MODE: "simulation",
        SITE_URL: base,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let serverError = "";
    server.stderr?.on("data", (chunk) => { serverError += String(chunk); });
    for (let attempt = 0; attempt < 120; attempt += 1) {
      try {
        if ((await fetch(`${base}/catalogue`)).status === 200) break;
      } catch { /* starting */ }
      if (attempt === 119) throw new Error(`next start did not become ready: ${serverError}`);
      await sleep(500);
    }

    const get = async (path: string, cookie = "") => {
      const init: RequestInit = { redirect: "manual" };
      if (cookie) init.headers = { cookie };
      const response = await fetch(`${base}${path}`, init);
      return { response, text: await response.text() };
    };
    const catalogue = await get("/catalogue?game=ALL&sort=name");
    record("fixture /catalogue SSR contains all five game contexts", catalogue.response.status === 200 && ["Magic: The Gathering", "Pokemon", "Grand Archive", "Riftbound", "Lorcana"].every((label) => catalogue.text.includes(label)), `status=${catalogue.response.status}`);
    record("fixture /catalogue SSR contains substantive cards before hydration", catalogue.text.includes("Demo MTG Scholar") && catalogue.text.includes(`/cards/${owned.id}`));
    const structuredMatch = catalogue.text.match(/<script type="application\/ld\+json">([^<]*)<\/script>/);
    let structuredValid = false;
    try { structuredValid = Boolean(structuredMatch && JSON.parse(structuredMatch[1]!)); } catch { /* invalid JSON-LD */ }
    record("fixture catalogue structured data is present and parseable", structuredValid);
    const filteredCatalogue = await get("/catalogue?game=MTG&sort=name&page=2");
    const filteredCanonicals = filteredCatalogue.text.match(/rel="canonical"/g) ?? [];
    record(
      "filtered catalogue duplicate has one base canonical and is noindex",
      filteredCatalogue.response.status === 200
        && filteredCanonicals.length === 1
        && filteredCatalogue.text.includes(`href="${base}/catalogue"`)
        && /<meta name="robots" content="[^"]*noindex[^"]*follow[^"]*"/.test(filteredCatalogue.text),
      `canonical_count=${filteredCanonicals.length}; canonical=${filteredCatalogue.text.match(/<link rel="canonical"[^>]*>/)?.[0] ?? "missing"}; robots=${filteredCatalogue.text.match(/<meta name="robots"[^>]*>/)?.[0] ?? "missing"}`,
    );

    const setPath = "/sets/MTG%3ADEMO-MTG";
    const publicSet = await get(setPath);
    const cookieSet = await get(setPath, `cardalog_session=${token}`);
    const forbidden = [token, users.seller, sessionId, lotId, "7654321", "unit_cost", "owner_id", "acquired_at"];
    record("public set SSR is substantive", publicSet.response.status === 200 && publicSet.text.includes("Public set targets") && publicSet.text.includes("Holdings not requested"), `status=${publicSet.response.status}`);
    record("holdings cookie cannot personalize public SSR", cookieSet.text === publicSet.text);
    record("public set SSR leaks no private holdings or finance", forbidden.every((value) => !publicSet.text.includes(value)));

    const overlay = await get(`/api/catalogue/sets/MTG%3ADEMO-MTG/owner-completion?mode=PRINTINGS&include_promos=false`, `cardalog_session=${token}`);
    const overlayJson = JSON.parse(overlay.text);
    record("authenticated owner overlay returns actual private counts", overlay.response.status === 200 && overlayJson.data?.owned_targets === 1 && overlayJson.data?.denominator === 1, `status=${overlay.response.status}`);
    const overlayCache = overlay.response.headers.get("cache-control") ?? "";
    const overlayVary = overlay.response.headers.get("vary") ?? "";
    const overlayRobots = overlay.response.headers.get("x-robots-tag") ?? "";
    record(
      "owner overlay is private/no-store/noindex",
      overlayCache.includes("private") && overlayCache.includes("no-store") && overlayVary.includes("Cookie") && overlayRobots.includes("noindex") && overlayRobots.includes("nofollow"),
      `cache=${overlayCache}; vary=${overlayVary}; robots=${overlayRobots}`,
    );
    record("owner overlay projection excludes private IDs and finance", forbidden.every((value) => !overlay.text.includes(value)));
    const anonymousOverlay = await get(`/api/catalogue/sets/MTG%3ADEMO-MTG/owner-completion`);
    record("anonymous owner overlay is denied and private", anonymousOverlay.response.status === 401 && anonymousOverlay.response.headers.get("cache-control") === "private, no-store", `status=${anonymousOverlay.response.status}`);

    const missingSet = await get("/sets/MTG%3AUNKNOWN");
    const missingCard = await get("/cards/00000000-0000-4000-8000-000000000000");
    record("fixture unknown set is a true 404", missingSet.response.status === 404, `status=${missingSet.response.status}`);
    record("fixture unknown card is a true 404", missingCard.response.status === 404, `status=${missingCard.response.status}`);
    const sitemap = await get("/sitemap.xml");
    record("fixture sitemap contains canonical card and set URLs", sitemap.response.status === 200 && sitemap.text.includes(`/cards/${owned.id}`) && sitemap.text.includes("/sets/MTG%3ADEMO-MTG"));

    const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH;
    if (!executablePath) throw new Error("CHROMIUM_EXECUTABLE_PATH is required for real rendered F2 evidence");
    browser = await chromium.launch({ executablePath, headless: true });
    const screenshotDirectory = "/opt/data/cardalog-team/workspace/handoffs/F2-evidence/screens";
    await mkdir(screenshotDirectory, { recursive: true });
    for (const width of [320, 360, 390, 768, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      await page.goto(`${base}/catalogue?game=ALL&sort=name`, { waitUntil: "networkidle" });
      const noOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
      const cardsVisible = await page.locator('a[href^="/cards/"]').count();
      record(`real fixture catalogue is usable at ${width}px`, noOverflow && cardsVisible === 15, `no_overflow=${noOverflow}; cards=${cardsVisible}`);
      await page.screenshot({ path: `${screenshotDirectory}/catalogue-real-${width}.png`, fullPage: true });
      await page.close();
    }
    // A 390x320 physical viewport at 200% browser zoom has a 195x160 CSS
    // viewport. Device scale preserves the physical screenshot dimensions while
    // exercising the actual reflow browser zoom causes (unlike pinch zoom).
    const zoomContext = await browser.newContext({ viewport: { width: 195, height: 160 }, deviceScaleFactor: 2 });
    const zoomPage = await zoomContext.newPage();
    await zoomPage.goto(`${base}/catalogue?game=ALL&sort=name`, { waitUntil: "networkidle" });
    const searchbox = zoomPage.getByRole("searchbox", { name: "Search cards" });
    await searchbox.evaluate((element) => element.scrollIntoView({ block: "center" }));
    const zoomOverflow = await zoomPage.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    const searchUnobscured = await searchbox.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return hit === element || element.contains(hit);
    });
    const primaryControlsVisible = await searchbox.isVisible()
      && await zoomPage.getByRole("button", { name: /Filters & sort/ }).isVisible();
    record("real fixture catalogue remains usable at 200% zoom in a short viewport", !zoomOverflow && primaryControlsVisible && searchUnobscured, `overflow=${zoomOverflow}; controls=${primaryControlsVisible}; search_unobscured=${searchUnobscured}`);
    await zoomPage.screenshot({ path: `${screenshotDirectory}/catalogue-real-short-200pct.png`, fullPage: false });
    await zoomContext.close();
  } finally {
    await browser?.close();
    server?.kill("SIGTERM");
    await fixture.close();
  }
});

console.log(`\nFixture SSR: ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
