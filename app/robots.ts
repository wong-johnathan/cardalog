import type { MetadataRoute } from "next";
import { fixtureCatalogueEnabled } from "../src/worker/demo";
import { SITE_URL } from "../src/components/catalogue/load";

// robots.txt is a crawl hint only — never an authorization boundary. Private
// routes are additionally enforced server-side and marked noindex in HTML.
export const dynamic = "force-dynamic";

export default function robots(): MetadataRoute.Robots {
  const fixture = fixtureCatalogueEnabled(process.env);
  return {
    rules: [
      {
        userAgent: "*",
        ...(fixture ? { allow: ["/", "/catalogue", "/cards/", "/sets/", "/prices/"] } : {}),
        disallow: [
          ...(fixture ? [] : ["/"]),
          "/api/",
          "/collection",
          "/transactions/",
          "/messages/",
          "/listings",
          "/account",
          "/moderation",
          "/profiles/",
          "/shared/",
          "/sign-in",
          "/register",
          "/reset-password",
          "/verify-email",
          "/change-password",
        ],
      },
    ],
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
