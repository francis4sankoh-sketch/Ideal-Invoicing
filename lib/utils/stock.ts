import type { SupabaseClient } from '@supabase/supabase-js';
import type { LineItem, Product } from '@/types';
import { formatDateAU } from '@/lib/utils/format';

// Double-booking check. Line items match products by name, and only products with a stock
// count (quantity_owned) are checked. A blank count means "not tracked", for things like
// delivery fees or styling packages.

const norm = (s: string) => s.toLowerCase().trim();

type Tracked = Map<string, { name: string; owned: number }>;

function trackedProducts(products: Pick<Product, 'name' | 'quantity_owned'>[]): Tracked {
  const tracked: Tracked = new Map();
  for (const p of products) {
    if (p.quantity_owned != null) tracked.set(norm(p.name), { name: p.name, owned: p.quantity_owned });
  }
  return tracked;
}

// Pure part, kept separate so it can be tested without a database.
export function stockWarnings(
  products: Pick<Product, 'name' | 'quantity_owned'>[],
  items: LineItem[],
  otherBookings: (LineItem[] | null | undefined)[],
  eventDate: string
): string[] {
  const tracked = trackedProducts(products);
  if (tracked.size === 0) return [];

  const committed = new Map<string, number>();
  for (const booking of otherBookings) {
    for (const li of booking || []) {
      const key = norm(li.description || '');
      if (tracked.has(key)) committed.set(key, (committed.get(key) || 0) + (Number(li.quantity) || 0));
    }
  }

  // The same product can appear on two lines of one booking, so add those up first.
  const needed = new Map<string, number>();
  for (const li of items) {
    const key = norm(li.description || '');
    if (tracked.has(key)) needed.set(key, (needed.get(key) || 0) + (Number(li.quantity) || 0));
  }

  const warnings: string[] = [];
  for (const [key, here] of needed) {
    const t = tracked.get(key)!;
    const already = committed.get(key) || 0;
    if (already + here > t.owned) {
      warnings.push(
        `${t.name}: need ${already + here} on ${formatDateAU(eventDate)} (${already} already booked + ${here} here) but you only own ${t.owned}.`
      );
    }
  }
  return warnings;
}

// Everything else booked on the same day: invoices that aren't cancelled, plus accepted quotes
// that haven't become an invoice yet (once converted, the invoice already counts them).
export async function checkStock(
  supabase: SupabaseClient,
  opts: {
    products: Product[];
    items: LineItem[];
    eventDate: string;
    excludeInvoiceId?: string | null;
    excludeQuoteId?: string | null;
  }
): Promise<string[]> {
  if (trackedProducts(opts.products).size === 0) return [];
  const none = '00000000-0000-0000-0000-000000000000';
  const [invoicesRes, quotesRes] = await Promise.all([
    supabase
      .from('invoices')
      .select('line_items')
      .eq('event_date', opts.eventDate)
      .neq('status', 'cancelled')
      .neq('id', opts.excludeInvoiceId || none),
    supabase
      .from('quotes')
      .select('line_items')
      .eq('event_date', opts.eventDate)
      .eq('status', 'accepted')
      .not('converted_to_invoice', 'is', true)
      .neq('id', opts.excludeQuoteId || none),
  ]);
  const others = [...(invoicesRes.data || []), ...(quotesRes.data || [])].map(
    (r) => r.line_items as LineItem[] | null
  );
  return stockWarnings(opts.products, opts.items, others, opts.eventDate);
}
