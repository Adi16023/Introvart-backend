import { shopifyAdminGraphql, shopifyConfigured } from "./client";

const ARTIST_ID = {
  namespace: "introvart",
  key: "artist_id",
  name: "Introvart Artist ID",
  type: "single_line_text_field",
  ownerType: "PRODUCT",
} as const;

const FULFILMENT = {
  namespace: "introvart",
  key: "fulfilment",
  name: "Introvart Fulfilment",
  type: "single_line_text_field",
  ownerType: "PRODUCT",
} as const;

type DefinitionCreate = {
  metafieldDefinitionCreate: {
    createdDefinition: { id: string; namespace: string; key: string } | null;
    userErrors: { field: string[] | null; message: string }[];
  };
};

async function ensureDefinition(def: typeof ARTIST_ID | typeof FULFILMENT) {
  const data = await shopifyAdminGraphql<DefinitionCreate>(
    `#graphql
    mutation EnsureMetafield($definition: MetafieldDefinitionInput!) {
      metafieldDefinitionCreate(definition: $definition) {
        createdDefinition { id namespace key }
        userErrors { field message }
      }
    }`,
    {
      definition: {
        name: def.name,
        namespace: def.namespace,
        key: def.key,
        type: def.type,
        ownerType: def.ownerType,
        access: { storefront: "PUBLIC_READ" },
      },
    },
  );
  const errors = data.metafieldDefinitionCreate.userErrors;
  if (errors.length && !errors.every((error) => /taken|already exists|in use/i.test(error.message))) {
    throw new Error(errors.map((error) => error.message).join("; "));
  }
  return data.metafieldDefinitionCreate.createdDefinition;
}

export async function ensureIntrovartMetafields() {
  if (!shopifyConfigured()) return { ok: false as const, reason: "Shopify is not configured" };
  const artist = await ensureDefinition(ARTIST_ID);
  const fulfilment = await ensureDefinition(FULFILMENT);
  return { ok: true as const, artist, fulfilment };
}

export const introvartMetafieldKeys = {
  artistId: ARTIST_ID,
  fulfilment: FULFILMENT,
};
