import { z } from "zod";
import { json, prisma } from "../lib/db";
import { loadConfig } from "./pricing";

const KEY = "announcement";

const hex = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #e10600");
const href = z.string().trim().max(500)
  .refine((value) => value === "" || /^\/(?!\/)/.test(value) || /^https:\/\//i.test(value), "Use a path such as /shop or an https:// link");

const LUCIDE_ICON = /^lucide:[A-Za-z0-9]{1,60}$/;
/** Short custom text or an emoji, e.g. "NEW" or "🔥". */
const TEXT_ICON = /^text:[^\u0000-\u001f<>]{1,16}$/u;
const isAnnouncementIcon = (value: unknown): value is string =>
  typeof value === "string" && ((ANNOUNCEMENT_ICON_IDS as readonly string[]).includes(value) || LUCIDE_ICON.test(value) || TEXT_ICON.test(value));

export const ANNOUNCEMENT_ICON_IDS = [
  "bullet",
  "star",
  "gift",
  "truck",
  "percent",
  "sparkle",
  "heart",
  "fire",
  "leaf",
  "tag",
  "megaphone",
  "flash",
  "none",
] as const;
const announcementIcon = z.string().refine(isAnnouncementIcon, "Choose an icon from the list");

export const announcementSchema = z.object({
  enabled: z.boolean(),
  /** When false, the storefront bar stays still (no marquee). */
  scrolling: z.boolean().default(true),
  speed: z.enum(["slow", "normal", "fast"]),
  pauseOnHover: z.boolean(),
  /** Minimum bar height in pixels. */
  barHeight: z.number().int().min(28).max(96).default(40),
  background: hex,
  textColor: hex,
  messages: z.array(z.object({
    id: z.string().trim().min(1).max(80),
    text: z.string().trim().min(1).max(160),
    href: href.default(""),
    icon: announcementIcon.default("bullet"),
  })).max(10),
});

export type Announcement = z.infer<typeof announcementSchema>;

function normalizeAnnouncement(value: unknown): Announcement | null {
  const parsed = announcementSchema.safeParse(value);
  if (parsed.success) return parsed.data;

  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const messages = Array.isArray(raw.messages)
    ? raw.messages.map((entry, index) => {
        const message = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
        const icon = isAnnouncementIcon(message.icon)
          ? message.icon
          : "bullet";
        return {
          id: typeof message.id === "string" && message.id.trim() ? message.id : `message-${index + 1}`,
          text: typeof message.text === "string" ? message.text : "",
          href: typeof message.href === "string" ? message.href : "",
          icon,
        };
      })
    : [];
  const fallback = announcementSchema.safeParse({
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
    speed: raw.speed === "slow" || raw.speed === "fast" || raw.speed === "normal" ? raw.speed : "normal",
    pauseOnHover: typeof raw.pauseOnHover === "boolean" ? raw.pauseOnHover : true,
    barHeight: typeof raw.barHeight === "number" ? Math.min(96, Math.max(28, Math.round(raw.barHeight))) : 40,
    background: typeof raw.background === "string" ? raw.background : "#d14327",
    textColor: typeof raw.textColor === "string" ? raw.textColor : "#ffffff",
    messages: messages.filter((message) => message.text.trim()),
  });
  return fallback.success ? fallback.data : null;
}

// Until staff save their own messages, the bar keeps showing the free-shipping message it always had.
async function defaultAnnouncement(): Promise<Announcement> {
  const config = await loadConfig();
  const frames = config.frames.filter((frame) => frame.id !== "none").map((frame) => frame.label);
  const text = config.freeShippingOver > 0
    ? `Free standard shipping over ₹${config.freeShippingOver.toLocaleString("en-IN")}${frames.length ? ` · ${frames.join(", ")} frames` : ""}`
    : "";
  return {
    enabled: true,
    speed: "normal",
    scrolling: true,
    pauseOnHover: true,
    barHeight: 40,
    background: "#d14327",
    textColor: "#ffffff",
    messages: text ? [{ id: "free-shipping", text, href: "", icon: "bullet" }] : [],
  };
}

export async function loadAnnouncement(): Promise<Announcement> {
  const row = await prisma.siteSetting.findUnique({ where: { key: KEY } });
  return normalizeAnnouncement(row?.data) ?? defaultAnnouncement();
}

export async function saveAnnouncement(input: Announcement): Promise<Announcement> {
  const saved = announcementSchema.parse(input);
  await prisma.siteSetting.upsert({ where: { key: KEY }, update: { data: json(saved) }, create: { key: KEY, data: json(saved) } });
  return saved;
}
