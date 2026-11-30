/**
 * Upserts the homepage Deals section (7 cards) into draft + published layouts.
 * Usage: npx tsx scripts/upsert-deals.ts
 */
import { prisma, json } from "../src/lib/db";
import { defaultHomepage, homepageSchema, loadHomepage, type HomepageConfig } from "../src/services/homepage";
import { invalidateStorefrontHome } from "../src/services/storefront";

const KEY = "homepage";

function withDeals(config: HomepageConfig): HomepageConfig {
  const fresh = defaultHomepage([]);
  const deals = fresh.sections.find((section) => section.type === "deals");
  if (!deals) throw new Error("defaultHomepage missing deals section");
  const sections = [...config.sections];
  const index = sections.findIndex((section) => section.type === "deals" || section.type === "promotion");
  if (index >= 0) {
    sections[index] = {
      ...sections[index],
      type: "deals",
      title: sections[index].title?.trim() || "Best deals",
      cards: deals.cards,
      limit: Math.max(sections[index].limit, deals.cards.length),
      columns: sections[index].columns || 4,
      layout: sections[index].layout === "grid" ? "one-big" : (sections[index].layout ?? "one-big"),
      href: !sections[index].href?.trim() || sections[index].href === "/offers" ? "/deals" : sections[index].href,
      buttonLabel: sections[index].buttonLabel?.trim() || "View all",
      enabled: true,
    };
  } else {
    const trending = sections.findIndex((section) => section.type === "products");
    sections.splice(trending >= 0 ? trending + 1 : sections.length, 0, deals);
  }
  return homepageSchema.parse({ ...config, sections });
}

async function main() {
  const current = await loadHomepage();
  const next = {
    revision: current.revision + 1,
    draft: withDeals(current.draft),
    published: withDeals(current.published),
    publishedAt: new Date().toISOString(),
  };
  if (current.revision === 0) {
    await prisma.siteSetting.create({ data: { key: KEY, data: json(next) } });
  } else {
    await prisma.siteSetting.update({ where: { key: KEY }, data: { data: json(next) } });
  }
  invalidateStorefrontHome();
  console.log(`Deals upserted. revision ${current.revision} → ${next.revision}, cards=${next.published.sections.find((s) => s.type === "deals")?.cards.length}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
}).finally(async () => {
  await prisma.$disconnect();
});
