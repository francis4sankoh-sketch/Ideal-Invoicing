import { NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { sendNewEnquiryNotification } from '@/lib/resend/emails';
import { sendTelegram, enquiryAlertText } from '@/lib/notify/telegram';
import { findOrgBySecret, getDefaultOrg, loadBrand, type Organization } from '@/lib/org/server';
import { APP_URL } from '@/lib/app-config';
import { roundCents } from '@/lib/utils/money';
import { randomUUID, timingSafeEqual } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';

type SelectedItemObj = {
  // Supports the new website ({product_id, product_name, quantity}),
  // the Base44 legacy shape ({equipment_id, equipment_name, quantity}),
  // and a generic {name, quantity} shape.
  product_id?: string;
  product_name?: string;
  equipment_id?: string;
  equipment_name?: string;
  name?: string;
  quantity?: number;
  notes?: string;
};

// The website currently sends either objects (above) or strings like "Peacock Chair (x1)".
type SelectedItem = SelectedItemObj | string;

type ProductRow = {
  id: string;
  name: string;
  default_price: number;
  description: string | null;
  photos: string[] | null;
};

// The quantity on the end of a website item: "(x2)", "(×16)" (the website's multiplication sign), "(* 3)".
const QTY = '\\(\\s*[x×*]\\s*(\\d+)\\s*\\)';

/**
 * Parse a string item like "Tiffany Chair ·Gold (×16)" into { name, quantity }.
 * Falls back to quantity=1 when there's no quantity on the end.
 */
function parseStringItem(s: string): { name: string; quantity: number } {
  const match = s.match(new RegExp(`^(.*?)\\s*${QTY}\\s*$`, 'i'));
  if (match) {
    return { name: match[1].trim(), quantity: Number(match[2]) || 1 };
  }
  return { name: s.trim(), quantity: 1 };
}

/**
 * Normalise any incoming selected_items entry to { name, quantity, notes? }.
 * Handles:
 *  - object forms ({product_name, equipment_name, name}) with quantity
 *  - string forms ("Peacock Chair (x1)")
 *  - comma-separated string forms ("Chairs (x1), Tables (x2)") — split into multiple
 */
function normaliseItems(raw: SelectedItem[] | undefined): Array<{ name: string; quantity: number; notes?: string }> {
  if (!raw) return [];
  const out: Array<{ name: string; quantity: number; notes?: string }> = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      // If the string contains commas and multiple quantity markers, split it
      const parts = item.includes(',') && new RegExp(QTY, 'i').test(item)
        ? item.split(new RegExp(`,\\s*(?=[^,]*${QTY.replace('(\\d+)', '\\d+')})`, 'i'))
        : [item];
      for (const part of parts) {
        const parsed = parseStringItem(part);
        if (parsed.name) out.push(parsed);
      }
    } else if (item && typeof item === 'object') {
      const name = item.product_name || item.equipment_name || item.name || '';
      const quantity = Math.max(1, Math.round(Number(item.quantity ?? 1)) || 1);
      if (name) out.push({ name, quantity, notes: item.notes });
    }
  }
  return out;
}

/**
 * Try to match a requested item (by name) against an actual product row.
 * Falls back to fuzzy "contains" and token overlap if exact match fails.
 */
function matchProduct(
  requestedName: string | undefined,
  products: ProductRow[]
): ProductRow | null {
  if (!requestedName) return null;
  // Compare letters and numbers only, so "Tiffany Chair ·Ghost" finds "Tiffany Chair - Ghost/Clear"
  // and "360° Photo Booth" finds "360 Photo Booth".
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const target = norm(requestedName);
  if (!target) return null;

  // Exact match
  const exact = products.find((p) => norm(p.name) === target);
  if (exact) return exact;

  // Target contains product name, or product name contains target
  const contained = products.find((p) => {
    const name = norm(p.name);
    return !!name && (` ${target} `.includes(` ${name} `) || ` ${name} `.includes(` ${target} `));
  });
  if (contained) return contained;

  // Token overlap — ignore short/common words
  const stop = new Set(['the', 'and', 'with', 'for', 'hire', 'backdrop', 'backdrops', 'package', 'packages', 'set', 'sets']);
  const targetTokens = target.split(' ').filter((t) => t.length > 2 && !stop.has(t));
  if (targetTokens.length === 0) return null;

  let bestScore = 0;
  let best: ProductRow | null = null;
  for (const p of products) {
    const nameTokens = norm(p.name).split(' ').filter((t) => t.length > 2 && !stop.has(t));
    const score = nameTokens.filter((t) => targetTokens.includes(t)).length;
    if (score > bestScore) {
      bestScore = score;
      best = p;
    }
  }
  return bestScore > 0 ? best : null;
}

// Each business's website sends its own secret (organizations.enquiry_api_key) in x-api-secret,
// which decides whose enquiry this is. The original business's old secret (ENQUIRY_API_SECRET)
// still works, so its live website needs no change.
async function orgForSecret(supabase: SupabaseClient, secret: string): Promise<Organization | null> {
  const legacy = process.env.ENQUIRY_API_SECRET;
  if (legacy && secret.length === legacy.length && timingSafeEqual(Buffer.from(secret), Buffer.from(legacy))) {
    return getDefaultOrg(supabase);
  }
  return findOrgBySecret(supabase, 'enquiry_api_key', secret);
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createServiceRoleClient();
    const org = await orgForSecret(supabase, request.headers.get('x-api-secret') || '');
    if (!org) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const orgId = org.id;

    const body = await request.json();
    const {
      name,
      email,
      phone,
      event_type,
      event_date,
      event_location,
      guest_count,
      budget_range,
      venue_access,
      selected_items,
      additional_notes,
    } = body as {
      name?: string;
      email?: string;
      phone?: string;
      event_type?: string;
      event_date?: string;
      event_location?: string;
      // Qualification fields — all optional strings from the website form
      guest_count?: string | number; // accept either for back-compat
      budget_range?: string;
      venue_access?: string;
      selected_items?: SelectedItem[];
      additional_notes?: string;
    };

    // Normalise guest_count to string (website now sends ranges like "30-60")
    const guestCountStr =
      guest_count === undefined || guest_count === null || guest_count === ''
        ? null
        : String(guest_count);
    const budgetRangeStr = budget_range?.trim() || null;
    const venueAccessStr = venue_access?.trim() || null;

    if (!name || !email) {
      return Response.json({ error: 'Name and email are required' }, { status: 400 });
    }

    const emailNormalised = email.toLowerCase().trim();

    // 1. Find or create customer
    const { data: existingCustomer } = await supabase
      .from('customers')
      .select('*')
      .eq('organization_id', orgId)
      .eq('email', emailNormalised)
      .limit(1)
      .maybeSingle();

    let customerId: string;
    if (existingCustomer) {
      customerId = existingCustomer.id;
    } else {
      const { data: newCustomer, error: custError } = await supabase
        .from('customers')
        .insert({
          organization_id: orgId,
          contact_name: name,
          email: emailNormalised,
          phone: phone || null,
          notes: event_type ? `From website. Event type: ${event_type}` : 'From website enquiry',
        })
        .select()
        .single();

      if (custError || !newCustomer) {
        return Response.json({ error: 'Failed to create customer' }, { status: 500 });
      }
      customerId = newCustomer.id;
    }

    // 2. Create the enquiry record first (so it exists even if quote creation fails)
    const { data: enquiry, error: enqError } = await supabase
      .from('website_enquiries')
      .insert({
        organization_id: orgId,
        customer_id: customerId,
        name,
        email: emailNormalised,
        phone: phone || null,
        event_type: event_type || null,
        event_date: event_date || null,
        event_location: event_location || null,
        guest_count: guestCountStr,
        budget_range: budgetRangeStr,
        venue_access: venueAccessStr,
        selected_items: selected_items || [],
        additional_notes: additional_notes || null,
        source: 'website',
        status: 'new',
      })
      .select()
      .single();

    if (enqError || !enquiry) {
      return Response.json({ error: 'Failed to create enquiry' }, { status: 500 });
    }

    // 3. Build a draft invoice from the enquiry (bookings now start as an
    // invoice directly rather than a quote — see migration 008). It's left
    // in 'draft' status with no issue/due date until it's reviewed and sent,
    // so it never shows up as a live outstanding invoice before then.
    let draftInvoiceId: string | null = null;
    try {
      const { data: products } = await supabase
        .from('products')
        .select('id, name, default_price, description, photos')
        .eq('organization_id', orgId)
        .eq('is_active', true);

      const { data: settings } = await supabase
        .from('business_settings')
        .select('default_terms')
        .eq('organization_id', orgId)
        .maybeSingle();

      if (settings) {
        const { data: invoiceNumber, error: numberError } = await supabase.rpc('take_number_for_org', {
          p_org: orgId,
          p_kind: 'invoice',
        });
        if (numberError || !invoiceNumber) throw new Error(numberError?.message || 'No invoice number');

        const normalisedItems = normaliseItems(selected_items);
        const lineItems = normalisedItems.map((item) => {
          const product = matchProduct(item.name, products || []);
          const unitPrice = product?.default_price ?? 0;
          return {
            id: randomUUID(),
            description: item.name || product?.name || '',
            quantity: item.quantity,
            unit_price: unitPrice,
            total: unitPrice * item.quantity,
            notes: item.notes || product?.description || '',
            photos: product?.photos || [],
          };
        });

        const subtotal = roundCents(lineItems.reduce((s, li) => s + li.total, 0));
        const total = subtotal; // no discount, no GST by default
        const depositPct = 20;
        const depositAmount = roundCents(total * (depositPct / 100));

        const title = event_type
          ? `${event_type} — website enquiry`
          : `Website Enquiry — ${name}`;

        const unmatchedCount = lineItems.filter((li) => li.unit_price === 0).length;
        const noteLines = ['Auto-created from website enquiry.'];
        if (unmatchedCount > 0) {
          noteLines.push(`${unmatchedCount} item(s) could not be matched to a product — review pricing before sending.`);
        }
        const qualifyingLines: string[] = [];
        if (guestCountStr) qualifyingLines.push(`Guest count: ${guestCountStr}`);
        if (budgetRangeStr) qualifyingLines.push(`Budget: ${budgetRangeStr}`);
        if (venueAccessStr) qualifyingLines.push(`Venue access: ${venueAccessStr}`);
        if (qualifyingLines.length > 0) {
          noteLines.push('', 'Qualification:', ...qualifyingLines);
        }
        if (additional_notes) {
          noteLines.push('', 'Customer notes:', additional_notes);
        }

        const { data: invoice, error: invoiceErr } = await supabase
          .from('invoices')
          .insert({
            organization_id: orgId,
            invoice_number: invoiceNumber,
            customer_id: customerId,
            title,
            event_date: event_date || null,
            event_location: event_location || null,
            line_items: lineItems,
            subtotal,
            discount_type: null,
            discount_value: 0,
            discount_amount: 0,
            include_gst: false,
            gst_amount: 0,
            total,
            deposit_percentage: depositPct,
            deposit_amount: depositAmount,
            amount_paid: 0,
            balance_due: total,
            payment_history: [],
            status: 'draft',
            issue_date: null,
            due_date: null,
            notes: noteLines.join('\n'),
            terms: settings.default_terms,
          })
          .select('id')
          .single();

        if (!invoiceErr && invoice) {
          draftInvoiceId = invoice.id;

          // Link the enquiry to the invoice
          await supabase
            .from('website_enquiries')
            .update({ invoice_id: invoice.id })
            .eq('id', enquiry.id);
        } else if (invoiceErr) {
          console.error('Failed to auto-create draft invoice:', invoiceErr.message);
        }
      }
    } catch (invoiceCreateErr) {
      console.error('Draft invoice creation error:', invoiceCreateErr);
      // Don't fail the enquiry if invoice creation fails
    }

    // 4. Send notification email
    try {
      await sendNewEnquiryNotification(await loadBrand(supabase, orgId), {
        name,
        email,
        event_type,
        event_date,
        event_location,
        guest_count: guestCountStr,
        budget_range: budgetRangeStr,
        venue_access: venueAccessStr,
        additional_notes,
        selected_items: normaliseItems(selected_items).map((i) => ({
          product_name: i.name,
          quantity: i.quantity,
        })),
      });
    } catch (emailErr) {
      console.error('Failed to send notification email:', emailErr);
    }

    // 5. Telegram alert to the owner's phone (the Telegram bot belongs to the original business)
    try {
      if (org.is_default) await sendTelegram(
        enquiryAlertText({
          name,
          email,
          phone,
          event_type,
          event_date,
          event_location,
          guest_count: guestCountStr,
          budget_range: budgetRangeStr,
          items: normaliseItems(selected_items),
          notes: additional_notes,
          appUrl: APP_URL,
        })
      );
    } catch (telegramErr) {
      console.error('Failed to send Telegram alert:', telegramErr);
    }

    return Response.json({
      success: true,
      enquiry_id: enquiry.id,
      draft_invoice_id: draftInvoiceId,
      message: 'Enquiry received successfully',
    });
  } catch (error) {
    console.error('Enquiry API error:', error);
    return Response.json({ error: 'Internal server error' }, { status: 500 });
  }
}
