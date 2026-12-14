import { shopifyAdminGraphql, shopifyConfigured } from "./client";

export type CartReward = { kind: "none" | "percent" | "fixed" | "shipping"; value: number };
export type CartMilestone = { amount: number; label: string; reward?: CartReward; shopifyDiscountId?: string | null };

type MutationResult = { discountAutomaticBasicCreate?: Payload; discountAutomaticBasicUpdate?: Payload; discountAutomaticDelete?: { userErrors: UserError[] } };
type UserError = { field?: string[]; message: string };
type Payload = { automaticDiscountNode?: { id: string } | null; userErrors: UserError[] };

const CREATE = `mutation($d: DiscountAutomaticBasicInput!) { discountAutomaticBasicCreate(automaticBasicDiscount: $d) { automaticDiscountNode { id } userErrors { field message } } }`;
const UPDATE = `mutation($id: ID!, $d: DiscountAutomaticBasicInput!) { discountAutomaticBasicUpdate(id: $id, automaticBasicDiscount: $d) { automaticDiscountNode { id } userErrors { field message } } }`;
const REMOVE = `mutation($id: ID!) { discountAutomaticDelete(id: $id) { userErrors { field message } } }`;

const hasDiscount = (reward?: CartReward) => reward?.kind === "percent" || reward?.kind === "fixed";

function input(milestone: CartMilestone) {
  const reward = milestone.reward as CartReward;
  return {
    title: `Cart reward: ${reward.kind === "percent" ? `${reward.value}% off` : `₹${reward.value} off`} at ₹${milestone.amount}`,
    startsAt: new Date().toISOString(),
    combinesWith: { productDiscounts: true, orderDiscounts: false, shippingDiscounts: true },
    minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: String(milestone.amount) } },
    customerGets: {
      items: { all: true },
      value: reward.kind === "percent"
        ? { percentage: reward.value / 100 }
        : { discountAmount: { amount: String(reward.value), appliesOnEachItem: false } },
    },
  };
}

/**
 * Makes Shopify automatic discounts match the checkpoints. Percent and fixed rewards become automatic
 * order discounts with a minimum subtotal; checkpoints without one have theirs removed. Needs the
 * write_discounts scope, so failures come back as a message instead of blocking the save.
 */
export async function syncCartRewards(previous: CartMilestone[], next: CartMilestone[]): Promise<{ milestones: CartMilestone[]; warning?: string }> {
  if (!shopifyConfigured()) {
    return { milestones: next.map((m) => ({ ...m, shopifyDiscountId: m.shopifyDiscountId ?? null })), warning: hasDiscount(next.find((m) => hasDiscount(m.reward))?.reward) ? "Shopify is not configured, so discounts were not created." : undefined };
  }
  const warnings: string[] = [];
  const oldIds = previous.map((m) => m.shopifyDiscountId).filter((id): id is string => Boolean(id));
  const used = new Set<string>();
  const out: CartMilestone[] = [];

  for (let index = 0; index < next.length; index++) {
    const milestone = { ...next[index] };
    // Reuse the discount of the checkpoint in the same position, or the one the client sent back.
    const existing = milestone.shopifyDiscountId ?? previous[index]?.shopifyDiscountId ?? null;
    try {
      if (hasDiscount(milestone.reward)) {
        const result = existing
          ? await shopifyAdminGraphql<MutationResult>(UPDATE, { id: existing, d: input(milestone) })
          : await shopifyAdminGraphql<MutationResult>(CREATE, { d: input(milestone) });
        const payload = result.discountAutomaticBasicUpdate ?? result.discountAutomaticBasicCreate;
        if (payload?.userErrors?.length) throw new Error(payload.userErrors.map((e) => e.message).join("; "));
        milestone.shopifyDiscountId = payload?.automaticDiscountNode?.id ?? existing;
      } else {
        milestone.shopifyDiscountId = null;
      }
    } catch (error) {
      milestone.shopifyDiscountId = existing;
      warnings.push(`₹${milestone.amount}: ${error instanceof Error ? error.message : "Shopify rejected the discount"}`);
    }
    if (milestone.shopifyDiscountId) used.add(milestone.shopifyDiscountId);
    out.push(milestone);
  }

  for (const id of oldIds) {
    if (used.has(id)) continue;
    try {
      const result = await shopifyAdminGraphql<MutationResult>(REMOVE, { id });
      if (result.discountAutomaticDelete?.userErrors?.length) throw new Error(result.discountAutomaticDelete.userErrors[0].message);
    } catch (error) {
      warnings.push(`Could not remove an old discount: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }
  return { milestones: out, warning: warnings.length ? warnings.join(" · ") : undefined };
}
