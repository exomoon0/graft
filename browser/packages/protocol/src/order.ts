import { z } from "zod";

// Structured checkout summary an approval request may carry: what is being bought, how many,
// and the price breakdown. Bounded and optional so a plain hand-off stays exactly as it was.

const OrderAmountSchema = z.union([z.string().trim().min(1).max(40), z.number().finite()]);
export type OrderAmount = z.infer<typeof OrderAmountSchema>;

const OrderItemSchema = z.union([
  z.string().trim().min(1).max(160),
  z
    .object({
      name: z.string().trim().min(1).max(160),
      quantity: z.union([z.number().finite(), z.string().trim().min(1).max(40)]).optional(),
      price: OrderAmountSchema.optional(),
    })
    .strict(),
]);
export type OrderItem = z.infer<typeof OrderItemSchema>;

const OrderQuantitiesSchema = z.union([
  z.array(z.union([z.number().finite(), z.string().trim().min(1).max(40)])).max(100),
  z.record(
    z.string().trim().min(1).max(120),
    z.union([z.number().finite(), z.string().trim().min(1).max(40)]),
  ),
  z.number().finite(),
  z.string().trim().min(1).max(80),
]);
export type OrderQuantities = z.infer<typeof OrderQuantitiesSchema>;

const OrderFeesSchema = z.union([
  OrderAmountSchema,
  z.record(z.string().trim().min(1).max(60), OrderAmountSchema),
  z
    .array(
      z
        .object({
          label: z.string().trim().min(1).max(60),
          amount: OrderAmountSchema,
        })
        .strict(),
    )
    .max(20),
]);
export type OrderFees = z.infer<typeof OrderFeesSchema>;

export const CheckoutOrderSchema = z
  .object({
    items: z.array(OrderItemSchema).max(100).optional(),
    quantities: OrderQuantitiesSchema.optional(),
    fees: OrderFeesSchema.optional(),
    tax: OrderAmountSchema.optional(),
    shipping: OrderAmountSchema.optional(),
    total: OrderAmountSchema.optional(),
  })
  .strict();
export type CheckoutOrder = z.infer<typeof CheckoutOrderSchema>;

/** Parses an order payload; refuses malformed or empty objects with a clear message. */
export function orderMeta(input: unknown): CheckoutOrder | undefined {
  if (input === undefined || input === null) return undefined;
  const parsed = CheckoutOrderSchema.safeParse(input);
  if (!parsed.success)
    throw new Error(
      "INVALID_INPUT: bu.handoff order must be an object with bounded items, quantities, fees, tax, shipping and total values",
    );
  const order = parsed.data;
  if (!Object.values(order).some((value) => value !== undefined))
    throw new Error(
      "INVALID_INPUT: bu.handoff order must include at least one of items, quantities, fees, tax, shipping or total",
    );
  return order;
}

/** The numeric amount of an order field ("$1,299.50", "₹42", 42) when it parses. */
export function parseOrderAmount(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  const numeric = text.replace(/^[^\d(-]+/, "").replace(/[^\d.,)]+/g, "");
  const negative = /^\(.*\)$/.test(numeric);
  let cleaned = numeric.replace(/[()]/g, "");
  if (cleaned.includes(",") && cleaned.includes(".")) cleaned = cleaned.replace(/,/g, "");
  else if (/,\d{1,2}$/.test(cleaned)) cleaned = cleaned.replace(",", ".");
  else cleaned = cleaned.replace(/,/g, "");
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return undefined;
  const amount = Number(cleaned);
  if (!Number.isFinite(amount)) return undefined;
  return negative ? -amount : amount;
}

function currencyOf(text: string): string {
  return (text.match(/^[^\d\s.,()-]+/) ?? [""])[0]?.toUpperCase() ?? "";
}

/** True when a later order's total differs from the approved one. Unknown totals never match. */
export function orderTotalChanged(
  approved: Pick<CheckoutOrder, "total"> | undefined,
  current: Pick<CheckoutOrder, "total"> | undefined,
): boolean {
  const before = approved?.total;
  const after = current?.total;
  if (before === undefined || after === undefined) return false;
  const left = parseOrderAmount(before);
  const right = parseOrderAmount(after);
  if (left !== undefined && right !== undefined) {
    if (Math.abs(left - right) > 1e-9) return true;
    const a = typeof before === "string" ? currencyOf(before) : "";
    const b = typeof after === "string" ? currencyOf(after) : "";
    return Boolean(a && b && a !== b);
  }
  return String(before).trim() !== String(after).trim();
}

/** Human line for an amount field: strings stay as written; numbers get plain formatting. */
export function orderAmountText(value: OrderAmount | undefined): string {
  return value === undefined ? "" : String(value);
}
