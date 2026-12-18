import { z } from "zod";
import { json, prisma } from "../lib/db";
import { repairHelpLink } from "./menu";

const KEY = "footer";
const SUBSCRIBERS_KEY = "newsletter-subscribers";

const text = (max: number) => z.string().trim().min(1).max(max);
const href = z.string().trim().min(1).max(500)
  .refine((value) => /^\/(?!\/)/.test(value) || /^https:\/\//i.test(value), "Use a path such as /shop or an https:// link");

export const FOOTER_SOCIAL_NETWORKS = [
  "instagram",
  "facebook",
  "x",
  "youtube",
  "pinterest",
  "linkedin",
] as const;

export const footerSchema = z.object({
  tagline: text(180),
  newsletterEnabled: z.boolean(),
  newsletterHeading: text(80),
  newsletterPlaceholder: text(60),
  newsletterButtonLabel: text(30),
  columns: z.array(z.object({
    id: z.string().trim().min(1).max(80),
    title: text(40),
    links: z.array(z.object({
      title: text(40),
      href,
    })).max(12),
  })).max(6),
  social: z.array(z.object({
    id: z.string().trim().min(1).max(80),
    network: z.enum(FOOTER_SOCIAL_NETWORKS),
    href,
  })).max(8),
  legal: text(160),
  showSellCta: z.boolean(),
});

export type FooterConfig = z.infer<typeof footerSchema>;

export const DEFAULT_FOOTER: FooterConfig = {
  tagline: "Independent art, printed and framed for Indian homes. Your photos stay private.",
  newsletterEnabled: true,
  newsletterHeading: "Subscribe today",
  newsletterPlaceholder: "Email address",
  newsletterButtonLabel: "Sign up",
  columns: [
    {
      id: "shop",
      title: "Shop",
      links: [
        { title: "All art", href: "/shop" },
        { title: "Custom print", href: "/art/custom-print" },
        { title: "Gallery wall", href: "/gallery-wall" },
        { title: "Room preview", href: "/room-preview" },
        { title: "Originals", href: "/original" },
      ],
    },
    {
      id: "help",
      title: "Help",
      links: [
        { title: "FAQs", href: "/faq" },
        { title: "Contact", href: "/contact" },
        { title: "Track order", href: "/account/track" },
        { title: "Shipping", href: "/policies/shipping" },
        { title: "Returns", href: "/policies/returns" },
        { title: "Blogs", href: "/blog" },
      ],
    },
    {
      id: "policies",
      title: "Policies",
      links: [
        { title: "Artist & Creator Policy", href: "/policies/artist-creator" },
        { title: "Shipping Policy", href: "/policies/shipping" },
        { title: "Privacy Policy", href: "/policies/privacy" },
        { title: "Return & Refund Policy", href: "/policies/returns" },
        { title: "Terms of Service", href: "/policies/terms" },
      ],
    },
    {
      id: "studios",
      title: "Studios",
      links: [
        { title: "Account", href: "/account" },
        { title: "Fulfilment", href: "/fulfil" },
      ],
    },
  ],
  social: [
    { id: "instagram", network: "instagram", href: "https://instagram.com/introvart" },
  ],
  legal: `© ${new Date().getFullYear()} Introvart. Art with character.`,
  showSellCta: true,
};

function normalizeFooter(value: unknown): FooterConfig | null {
  const parsed = footerSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const fallback = footerSchema.safeParse({
    ...DEFAULT_FOOTER,
    ...raw,
    columns: Array.isArray(raw.columns) ? raw.columns : DEFAULT_FOOTER.columns,
    social: Array.isArray(raw.social) ? raw.social : DEFAULT_FOOTER.social,
  });
  return fallback.success ? fallback.data : null;
}

export async function loadFooter(): Promise<FooterConfig> {
  const row = await prisma.siteSetting.findUnique({ where: { key: KEY } });
  const footer = normalizeFooter(row?.data) ?? DEFAULT_FOOTER;
  return { ...footer, columns: footer.columns.map((column) => ({ ...column, links: column.links.filter((link) => !/^\/admin(\/|$)/.test(link.href)).map(repairHelpLink) })) };
}

export async function saveFooter(input: FooterConfig): Promise<FooterConfig> {
  const saved = footerSchema.parse(input);
  await prisma.siteSetting.upsert({
    where: { key: KEY },
    update: { data: json(saved) },
    create: { key: KEY, data: json(saved) },
  });
  return saved;
}

export const newsletterSchema = z.object({
  email: z.string().trim().email().max(160),
});

export async function subscribeNewsletter(email: string): Promise<{ ok: true }> {
  const normalized = email.trim().toLowerCase();
  const row = await prisma.siteSetting.findUnique({ where: { key: SUBSCRIBERS_KEY } });
  const existing = row?.data && typeof row.data === "object" && Array.isArray((row.data as { emails?: unknown }).emails)
    ? ((row.data as { emails: unknown[] }).emails.filter((entry): entry is string => typeof entry === "string"))
    : [];
  const emails = existing.includes(normalized) ? existing : [...existing, normalized].slice(-5000);
  await prisma.siteSetting.upsert({
    where: { key: SUBSCRIBERS_KEY },
    update: { data: json({ emails }) },
    create: { key: SUBSCRIBERS_KEY, data: json({ emails }) },
  });
  return { ok: true };
}
