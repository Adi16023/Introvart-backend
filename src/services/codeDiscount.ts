import { json, prisma } from "../lib/db";
import { shopifyAdminGraphql, shopifyConfigured } from "./shopify/client";

type UserErrors = { field?: string[] | null; message: string }[];
type Ref = { id: string; code: string };

const failIfErrors = (errors: UserErrors | undefined) => {
  if (errors?.length) throw new Error(errors.map((entry) => entry.message).join(" "));
};

async function readRef(key: string): Promise<Ref | null> {
  const row = await prisma.siteSetting.findUnique({ where: { key } });
  const data = row?.data;
  return data && typeof data === "object" && !Array.isArray(data) ? data as Ref : null;
}

/**
 * Keeps one Shopify percentage code in step with a CMS feature (flash sale, promo popup...).
 * `active: false` or an empty code deactivates it. Shopify is called first so a refusal blocks the save.
 */
export async function syncCodeDiscount(key: string, input: { label: string; code: string; percentOff: number; endsAt: string; active: boolean }) {
  const wanted = input.active && Boolean(input.code) && input.percentOff > 0;
  const ref = await readRef(key);
  if (!wanted) {
    if (ref?.id && shopifyConfigured()) await shopifyAdminGraphql(`mutation($id: ID!) { discountCodeDeactivate(id: $id) { userErrors { message } } }`, { id: ref.id });
    return;
  }
  if (!shopifyConfigured()) throw new Error("Shopify is not configured, so the code cannot be created.");
  const discount = {
    title: `${input.label} ${input.code}`,
    code: input.code,
    endsAt: input.endsAt || null,
    customerSelection: { all: true },
    customerGets: { value: { percentage: input.percentOff / 100 }, items: { all: true } },
    appliesOncePerCustomer: false,
  };
  let id = ref?.id ?? "";
  if (id) {
    const updated = await shopifyAdminGraphql<{ discountCodeBasicUpdate: { userErrors: UserErrors } }>(
      `mutation($id: ID!, $input: DiscountCodeBasicInput!) { discountCodeBasicUpdate(id: $id, basicCodeDiscount: $input) { userErrors { message } } }`,
      { id, input: discount },
    );
    failIfErrors(updated.discountCodeBasicUpdate.userErrors);
    await shopifyAdminGraphql(`mutation($id: ID!) { discountCodeActivate(id: $id) { userErrors { message } } }`, { id });
  } else {
    const created = await shopifyAdminGraphql<{ discountCodeBasicCreate: { codeDiscountNode: { id: string } | null; userErrors: UserErrors } }>(
      `mutation($input: DiscountCodeBasicInput!) { discountCodeBasicCreate(basicCodeDiscount: $input) { codeDiscountNode { id } userErrors { message } } }`,
      { input: { ...discount, startsAt: new Date().toISOString() } },
    );
    failIfErrors(created.discountCodeBasicCreate.userErrors);
    id = created.discountCodeBasicCreate.codeDiscountNode?.id ?? "";
    if (!id) throw new Error("Shopify did not create the code.");
  }
  const data = json({ id, code: input.code } satisfies Ref);
  await prisma.siteSetting.upsert({ where: { key }, update: { data }, create: { key, data } });
}
