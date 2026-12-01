import { productKey } from "./product-key";

type CatalogueEntry = { id: string; name?: unknown; retiredAt?: unknown };

/**
 * Why a new item would duplicate one already in the catalogue, or null.
 *
 * Same brand, size and container is the same product whatever the spelling.
 * A second copy splits its stock: deliveries land on one, the till sells the
 * other, and the one the till sells goes negative. Menu editors may restore
 * a removed item by adding it again.
 */
export function duplicateNameRefusal(catalogue: readonly CatalogueEntry[], name: string): string | null {
  const key = productKey(name);
  const twins = catalogue.filter((product) => productKey(product.name) === key);
  const live = twins.find((product) => !product.retiredAt);
  if (live) return `"${String(live.name)}" already exists. Use that item: Add / Remove stock changes its count.`;
  return null;
}
