'use client';

import { useState, useEffect, useRef, use } from 'react';
import { createClient } from '@/lib/supabase/client';
import { Button } from '@/components/ui/button';
import { Input, Textarea, Select } from '@/components/ui/input';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Modal } from '@/components/ui/modal';
import { Invoice, Customer, LineItem, Product, BusinessSettings, Expense, PaymentRecord, Appointment, QuoteMessage, PAYMENT_METHODS } from '@/types';
import { formatCurrency, formatDateAU, formatDateDocument, formatDatetime, generateId } from '@/lib/utils/format';
import {
  ArrowLeft, Send, Bell, MessageCircle, DollarSign, Ban, Copy, TrendingUp, TrendingDown, Receipt,
  Plus, Trash2, Pencil, CheckCircle2, Save, ChevronDown, ChevronUp, AlertTriangle, UserPlus,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { PDFDownloadButton } from '@/components/pdf-download-button';
import { LineItemPhotos } from '@/components/shared/line-item-photos';
import { ProductPicker } from '@/components/shared/product-picker';
import { ReviewRequestButton } from '@/components/shared/review-request-button';
import { QuickAddCustomer } from '@/components/shared/quick-add-customer';
import { deletePhotosForLineItems } from '@/lib/utils/photo-upload';
import { cached, TTL } from '@/lib/utils/cache';
import { depositMet as isDepositMet, isOverdue, roundCents } from '@/lib/utils/money';
import { takeNumber } from '@/lib/utils/take-number';
import { sendEmail } from '@/lib/utils/send-email';
import { advanceEnquiryForInvoice } from '@/lib/utils/enquiry-status';
import {
  recalculateTotals as recalculate,
  normalizeForEditing,
  totalsMismatch,
  mismatchSummary,
  settleAfterEdit,
  localDate,
  moveToDate,
} from '@/lib/utils/invoice-edit';

const EMAIL_STATUS: Record<string, { label: string; className: string }> = {
  sent: { label: 'Email sent', className: 'bg-blue-50 text-blue-700' },
  delivered: { label: 'Email delivered', className: 'bg-green-50 text-green-700' },
  delayed: { label: 'Email delayed', className: 'bg-amber-50 text-amber-700' },
  bounced: { label: 'Email bounced', className: 'bg-red-100 text-red-700' },
  failed: { label: 'Email failed', className: 'bg-red-100 text-red-700' },
  complained: { label: 'Marked as spam', className: 'bg-red-100 text-red-700' },
  suppressed: { label: 'Email blocked', className: 'bg-red-100 text-red-700' },
};

function EmailStatus({ status, at, detail }: { status?: string | null; at?: string | null; detail?: string | null }) {
  const s = status ? EMAIL_STATUS[status] : null;
  if (!s) return null;
  const problem = s.className.includes('red');
  return (
    <span
      className={`text-xs font-medium px-2 py-0.5 rounded-full ${s.className}`}
      title={[at && `Updated ${formatDatetime(at)}`, detail, problem && 'Check the customer\'s email address, then use Send Invoice again.'].filter(Boolean).join('\n')}
    >
      {s.label}{at ? ` · ${formatDateAU(at)}` : ''}
    </span>
  );
}

export default function InvoiceDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const isNew = id === 'new';
  const supabase = createClient();
  const router = useRouter();

  const [invoice, setInvoice] = useState<Invoice | null>(null);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [settings, setSettings] = useState<BusinessSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);
  // null = recording a new payment; a number = editing that index in payment_history
  const [editingPaymentIndex, setEditingPaymentIndex] = useState<number | null>(null);
  const [eventDetailsModalOpen, setEventDetailsModalOpen] = useState(false);
  const [eventDetails, setEventDetails] = useState({ event_date: '', event_location: '' });
  const [sendModalOpen, setSendModalOpen] = useState(false);
  const [emailSubject, setEmailSubject] = useState('');
  const [emailBody, setEmailBody] = useState('');
  const [productPickerOpen, setProductPickerOpen] = useState(false);
  const [quickAddCustomerOpen, setQuickAddCustomerOpen] = useState(false);
  const [expandedItems, setExpandedItems] = useState<Set<string>>(new Set());
  const [stockWarnings, setStockWarnings] = useState<string[]>([]);
  // Editing an invoice that's already been sent: the snapshot is what Cancel restores
  const [editingSent, setEditingSent] = useState(false);
  const [editSnapshot, setEditSnapshot] = useState<{ invoice: Invoice; customer: Customer | null } | null>(null);
  const [justSaved, setJustSaved] = useState<string | null>(null);
  const editBaseline = useRef('');
  const pendingPhotoDeletes = useRef<string[]>([]);

  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [messages, setMessages] = useState<QuoteMessage[]>([]);
  const [replyText, setReplyText] = useState('');
  const [replying, setReplying] = useState(false);

  const [payment, setPayment] = useState({
    date: new Date().toISOString().split('T')[0],
    amount: 0,
    payment_method: 'bank_transfer',
    notes: '',
  });

  const isDraftMode = isNew || invoice?.status === 'draft';
  const isBuilderMode = isDraftMode || editingSent;

  useEffect(() => { loadData(); }, [id]);

  // Stock/double-booking check — only meaningful while building a draft or editing a sent invoice.
  useEffect(() => {
    if (!isBuilderMode || !invoice?.event_date || !invoice.line_items?.length || products.length === 0) {
      setStockWarnings([]);
      return;
    }
    checkAvailability();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isBuilderMode, invoice?.event_date, invoice?.line_items, products]);

  const checkAvailability = async () => {
    if (!invoice?.event_date) return;

    const norm = (s: string) => s.toLowerCase().trim();
    const tracked = new Map<string, { name: string; owned: number }>();
    for (const p of products) {
      if (p.quantity_owned != null) tracked.set(norm(p.name), { name: p.name, owned: p.quantity_owned });
    }
    if (tracked.size === 0) {
      setStockWarnings([]);
      return;
    }

    // Other bookings on the same event date: non-cancelled invoices + any still-open quotes
    const [otherInvoicesRes, otherQuotesRes] = await Promise.all([
      supabase
        .from('invoices')
        .select('id, invoice_number, line_items, status')
        .eq('event_date', invoice.event_date)
        .neq('status', 'cancelled')
        .neq('id', invoice.id || '00000000-0000-0000-0000-000000000000'),
      supabase
        .from('quotes')
        .select('id, quote_number, line_items')
        .eq('event_date', invoice.event_date)
        .eq('status', 'accepted'),
    ]);

    const committed = new Map<string, number>();
    const addItems = (items: LineItem[] | undefined) => {
      for (const li of items || []) {
        const key = norm(li.description || '');
        if (tracked.has(key)) committed.set(key, (committed.get(key) || 0) + (li.quantity || 0));
      }
    };
    for (const inv of otherInvoicesRes.data || []) addItems(inv.line_items as LineItem[]);
    for (const q of otherQuotesRes.data || []) addItems(q.line_items as LineItem[]);

    const warnings: string[] = [];
    for (const li of invoice.line_items) {
      const key = norm(li.description || '');
      const t = tracked.get(key);
      if (!t) continue;
      const already = committed.get(key) || 0;
      const totalNeeded = already + (li.quantity || 0);
      if (totalNeeded > t.owned) {
        warnings.push(
          `${t.name}: need ${totalNeeded} on ${formatDateAU(invoice.event_date)} (${already} already booked + ${li.quantity} here) but you only own ${t.owned}.`
        );
      }
    }
    setStockWarnings(warnings);
  };

  // Customer messages on this invoice (from the portal); opening the invoice marks them read.
  const loadMessages = async () => {
    const { data } = await supabase
      .from('quote_messages')
      .select('*')
      .eq('invoice_id', id)
      .order('created_at', { ascending: true });
    setMessages(data || []);
    if (data?.some((m) => m.sender_type === 'customer' && !m.read)) {
      await supabase
        .from('quote_messages')
        .update({ read: true })
        .eq('invoice_id', id)
        .eq('sender_type', 'customer')
        .eq('read', false);
    }
  };

  const handleReply = async () => {
    if (!replyText.trim() || replying) return;
    setReplying(true);
    const res = await fetch('/api/messages/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'invoice', id, message: replyText.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      alert(`Your reply wasn't sent: ${data.error || res.status}`);
    } else {
      setReplyText('');
      await loadMessages();
      if (!data.emailed) alert("Your reply is in the customer's portal, but the email letting them know didn't go out.");
    }
    setReplying(false);
  };

  // The customer list + product catalogue the builder needs. Returns false if the customers didn't load.
  const loadBuilderLists = async () => {
    const [customersRes, productsData] = await Promise.all([
      supabase.from('customers').select('*').order('contact_name'),
      cached('products_active', TTL.medium, async () => {
        const { data } = await supabase.from('products').select('*').eq('is_active', true).order('name');
        return data || [];
      }),
    ]);
    setCustomers(customersRes.data || []);
    setProducts(productsData);
    return !customersRes.error;
  };

  const loadData = async () => {
    const settingsResPromise = cached('business_settings', TTL.long, async () =>
      supabase.from('business_settings').select('*').limit(1).single()
    );

    if (isNew) {
      const [settingsRes, customersRes, productsData] = await Promise.all([
        settingsResPromise,
        supabase.from('customers').select('*').order('contact_name'),
        cached('products_active', TTL.medium, async () => {
          const { data } = await supabase.from('products').select('*').eq('is_active', true).order('name');
          return data || [];
        }),
      ]);
      setSettings(settingsRes.data);
      setCustomers(customersRes.data || []);
      setProducts(productsData);

      const s = settingsRes.data;
      const invoiceNum = s ? `${s.invoice_prefix}-${s.next_invoice_number}` : 'INV-1001';
      setInvoice({
        id: '',
        invoice_number: invoiceNum,
        quote_id: null,
        customer_id: '',
        title: '',
        event_date: null,
        event_location: null,
        line_items: [],
        subtotal: 0,
        discount_type: null,
        discount_value: 0,
        discount_amount: 0,
        include_gst: false,
        gst_amount: 0,
        total: 0,
        deposit_percentage: 20,
        deposit_amount: 0,
        amount_paid: 0,
        balance_due: 0,
        payment_history: [],
        status: 'draft',
        issue_date: null,
        due_date: null,
        paid_date: null,
        payment_method: null,
        notes: null,
        terms: s?.default_terms || null,
        last_reminder_sent: null,
        view_history: [],
        last_viewed: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      setLoading(false);
      return;
    }

    const [invRes, settingsRes] = await Promise.all([
      supabase.from('invoices').select('*').eq('id', id).single(),
      settingsResPromise,
    ]);
    setSettings(settingsRes.data);

    if (invRes.data) {
      setInvoice(invRes.data);
      setPayment((p) => ({ ...p, amount: invRes.data.balance_due }));

      const [custRes, expensesRes] = await Promise.all([
        supabase.from('customers').select('*').eq('id', invRes.data.customer_id).single(),
        supabase.from('expenses').select('*').eq('invoice_id', id).order('date', { ascending: false }),
      ]);
      if (custRes.data) setCustomer(custRes.data);
      setExpenses(expensesRes.data || []);
      loadMessages();

      // A draft needs the full customer list + product catalogue to keep editing
      if (invRes.data.status === 'draft') await loadBuilderLists();
    }
    setLoading(false);
  };

  // ===== Draft builder: totals, line items =====

  const updateInvoice = (updates: Partial<Invoice>) => {
    if (!invoice) return;
    const updated = { ...invoice, ...updates };
    const calcs = recalculate(
      updated.line_items,
      updated.discount_type,
      updated.discount_value,
      updated.include_gst,
      updated.deposit_percentage
    );
    // A draft has no payments, so balance == total. A sent invoice keeps the payments already recorded.
    setInvoice({ ...updated, ...calcs, balance_due: Math.max(0, calcs.total - (updated.amount_paid || 0)) });
  };

  const addLineItem = (product?: Product) => {
    if (!invoice) return;
    const item: LineItem = {
      id: generateId(),
      description: product?.name || '',
      quantity: 1,
      unit_price: product?.default_price || 0,
      total: product?.default_price || 0,
      notes: product?.description || '',
      photos: product?.photos || [],
    };
    updateInvoice({ line_items: [...invoice.line_items, item] });
  };

  const updateLineItem = (itemId: string, field: keyof LineItem, value: string | number | string[]) => {
    if (!invoice) return;
    const items = invoice.line_items.map((item) => {
      if (item.id !== itemId) return item;
      const updated = { ...item, [field]: value };
      if (field === 'quantity' || field === 'unit_price') {
        updated.total = updated.quantity * updated.unit_price;
      }
      return updated;
    });
    updateInvoice({ line_items: items });
  };

  const removeLineItem = (itemId: string) => {
    if (!invoice) return;
    const removed = invoice.line_items.find((i) => i.id === itemId);
    updateInvoice({ line_items: invoice.line_items.filter((i) => i.id !== itemId) });
    if (removed?.photos?.length) {
      if (editingSent) {
        // Held back until the edit is saved, so Cancel can't leave the invoice pointing at deleted photos
        pendingPhotoDeletes.current.push(...removed.photos);
      } else {
        deletePhotosForLineItems([removed], supabase).catch((err) =>
          console.error('Photo cleanup failed:', err)
        );
      }
    }
  };

  const toggleExpand = (itemId: string) => {
    const next = new Set(expandedItems);
    if (next.has(itemId)) next.delete(itemId);
    else next.add(itemId);
    setExpandedItems(next);
  };

  const handleSaveDraft = async () => {
    if (!invoice) return;
    if (!invoice.customer_id) {
      alert('Please choose a customer before saving.');
      return;
    }
    setSaving(true);

    const payload = {
      customer_id: invoice.customer_id,
      title: invoice.title?.trim() || 'Untitled Invoice',
      event_date: invoice.event_date || null,
      event_location: invoice.event_location || null,
      line_items: invoice.line_items,
      subtotal: invoice.subtotal,
      discount_type: invoice.discount_type,
      discount_value: invoice.discount_value,
      discount_amount: invoice.discount_amount,
      include_gst: invoice.include_gst,
      gst_amount: invoice.gst_amount,
      total: invoice.total,
      deposit_percentage: invoice.deposit_percentage,
      deposit_amount: invoice.deposit_amount,
      balance_due: invoice.total,
      status: 'draft' as const,
      notes: invoice.notes,
      terms: invoice.terms,
    };

    if (isNew) {
      const taken = await takeNumber(supabase, 'invoice');
      if ('error' in taken) {
        setSaving(false);
        alert(`Failed to save invoice: ${taken.error}`);
        return;
      }
      const { data, error } = await supabase
        .from('invoices')
        .insert({ ...payload, invoice_number: taken.number })
        .select()
        .single();
      if (error || !data) {
        setSaving(false);
        alert(`Failed to save invoice: ${error?.message || 'Unknown error'}`);
        return;
      }
      router.push(`/invoices/${data.id}`);
    } else {
      const { error } = await supabase.from('invoices').update(payload).eq('id', invoice.id);
      if (error) {
        setSaving(false);
        alert(`Failed to save invoice: ${error.message}`);
        return;
      }
      setInvoice({ ...invoice, ...payload });
    }
    setSaving(false);
  };

  // Transitions a draft to 'unpaid' and sends it — the first real send.
  const handleSendDraft = async () => {
    if (!invoice || isNew) return;
    if (!invoice.customer_id) {
      alert('Please choose a customer before sending.');
      return;
    }
    if (!invoice.title?.trim()) {
      alert('Please add a title before sending this invoice.');
      return;
    }
    const cust = customers.find((c) => c.id === invoice.customer_id);
    if (!cust) {
      alert('Selected customer could not be found.');
      return;
    }
    setSaving(true);

    // Due date defaults to the event date — the balance is expected to be
    // settled by the time the event happens. Falls back to the standard
    // payment-terms window when there's no event date.
    let dueDate: Date;
    if (invoice.event_date) {
      dueDate = new Date(invoice.event_date);
    } else {
      dueDate = new Date();
      dueDate.setDate(dueDate.getDate() + (settings?.default_payment_terms || 14));
    }
    const issueDate = new Date().toISOString().split('T')[0];
    const dueDateStr = dueDate.toISOString().split('T')[0];

    const payload = {
      customer_id: invoice.customer_id,
      title: invoice.title.trim(),
      event_date: invoice.event_date || null,
      event_location: invoice.event_location || null,
      line_items: invoice.line_items,
      subtotal: invoice.subtotal,
      discount_type: invoice.discount_type,
      discount_value: invoice.discount_value,
      discount_amount: invoice.discount_amount,
      include_gst: invoice.include_gst,
      gst_amount: invoice.gst_amount,
      total: invoice.total,
      deposit_percentage: invoice.deposit_percentage,
      deposit_amount: invoice.deposit_amount,
      balance_due: invoice.total,
      notes: invoice.notes,
      terms: invoice.terms,
      status: 'unpaid' as const,
      issue_date: issueDate,
      due_date: dueDateStr,
    };

    const { error } = await supabase.from('invoices').update(payload).eq('id', invoice.id);
    if (error) {
      setSaving(false);
      alert(`Failed to save invoice before sending: ${error.message}`);
      return;
    }

    const updated = { ...invoice, ...payload };
    setInvoice(updated);
    advanceEnquiryForInvoice(supabase, invoice.id, updated.status);
    setCustomer(cust);

    const portalUrl = `${window.location.origin}/portal/${cust.portal_token}?invoice=${invoice.id}`;
    const bankDetails = `
      <div class="detail-row"><span class="detail-label">Bank:</span> <span class="detail-value">${settings?.bank_name || 'N/A'}</span></div>
      <div class="detail-row"><span class="detail-label">Account Name:</span> <span class="detail-value">${settings?.account_name || 'N/A'}</span></div>
      <div class="detail-row"><span class="detail-label">BSB:</span> <span class="detail-value">${settings?.bsb || 'N/A'}</span></div>
      <div class="detail-row"><span class="detail-label">Account Number:</span> <span class="detail-value">${settings?.account_number || 'N/A'}</span></div>
      ${settings?.bank_reference_note ? `<p style="margin-top:8px;font-size:12px;color:#555;">${settings.bank_reference_note}</p>` : ''}
    `;

    const emailError = await sendEmail({
      type: 'invoice_sent',
      invoiceId: invoice.id,
      customerEmail: cust.email,
      customerName: cust.contact_name,
      invoiceNumber: invoice.invoice_number,
      total: formatCurrency(updated.total),
      balanceDue: formatCurrency(updated.total),
      dueDate: formatDateDocument(dueDateStr),
      bankDetails,
      portalUrl,
      subject: emailSubject,
    });
    setSendModalOpen(false);
    if (emailError) {
      alert(`The invoice is saved as sent, but the email to ${cust.email} didn't go out: ${emailError}\n\nUse Send Invoice to try again.`);
    } else {
      setInvoice((prev) => (prev ? { ...prev, email_status: 'sent', email_status_at: new Date().toISOString(), email_status_detail: null } : prev));
    }
    setSaving(false);
  };

  // ===== Existing (sent/paid/etc.) invoice functionality — unchanged =====

  // Recompute amount_paid / balance_due / status from a payment_history array.
  const recomputeTotals = (history: PaymentRecord[]) => {
    if (!invoice) return null;
    const amountPaid = roundCents(history.reduce((s, p) => s + p.amount, 0));
    const balanceDue = roundCents(invoice.total - amountPaid);
    let status: Invoice['status'] = 'partially_paid';
    if (history.length === 0 || amountPaid === 0) status = 'unpaid';
    else if (balanceDue <= 0) status = 'paid';
    return {
      payment_history: history,
      amount_paid: amountPaid,
      balance_due: Math.max(0, balanceDue),
      status,
      paid_date:
        status === 'paid'
          ? invoice.paid_date || new Date().toISOString().split('T')[0]
          : null,
    };
  };

  // When the deposit (or more) has been paid, make sure there's a calendar
  // appointment for the event. Idempotent — won't create a second one.
  const ensureConfirmedAppointment = async (amountPaid: number) => {
    if (!invoice) return;
    if (!isDepositMet(invoice, amountPaid) || !invoice.event_date) return;

    // Already have an appointment linked to this invoice?
    const { data: existing } = await supabase
      .from('appointments')
      .select('id')
      .eq('invoice_id', invoice.id)
      .limit(1);
    if (existing && existing.length > 0) return;

    const start = new Date(`${invoice.event_date}T09:00:00`);
    const end = new Date(`${invoice.event_date}T17:00:00`);
    await supabase.from('appointments').insert({
      title: `${invoice.title || 'Event'} (${invoice.invoice_number})`,
      customer_id: invoice.customer_id,
      start_time: start.toISOString(),
      end_time: end.toISOString(),
      location: invoice.event_location,
      status: 'scheduled',
      invoice_id: invoice.id,
      notes: 'Auto-created when deposit was paid.',
    });
  };

  // ===== Editing an invoice that has already been sent =====

  const startEditing = async () => {
    if (!invoice || invoice.status === 'cancelled') return;

    let working = normalizeForEditing(invoice);
    const calcs = recalculate(
      working.line_items,
      working.discount_type,
      working.discount_value,
      working.include_gst,
      working.deposit_percentage
    );
    if (totalsMismatch(invoice, calcs)) {
      const proceed = confirm(
        `On ${invoice.invoice_number}, ${mismatchSummary(invoice, calcs, formatCurrency)}. If you edit it, the invoice will use the figures worked out from its line items. Continue?`
      );
      if (!proceed) return;
      working = { ...working, ...calcs, balance_due: Math.max(0, calcs.total - working.amount_paid) };
    }

    setSaving(true);
    const listsLoaded = await loadBuilderLists();
    setSaving(false);
    if (!listsLoaded) {
      alert("Couldn't load your customer list, so this invoice can't be edited right now. Please try again.");
      return;
    }

    setEditSnapshot({ invoice, customer });
    editBaseline.current = JSON.stringify(working);
    pendingPhotoDeletes.current = [];
    setJustSaved(null);
    setInvoice(working);
    setEditingSent(true);
  };

  const cancelEditing = () => {
    if (!editSnapshot) return;
    if (JSON.stringify(invoice) !== editBaseline.current && !confirm('Discard your changes to this invoice?')) return;
    setInvoice(editSnapshot.invoice);
    setCustomer(editSnapshot.customer);
    pendingPhotoDeletes.current = [];
    setStockWarnings([]);
    setEditSnapshot(null);
    setEditingSent(false);
  };

  // Keeps the calendar entry in step when the event date or location changes. Only touches a
  // single linked entry that's still on the old date, so entries moved by hand stay put.
  const syncAppointment = async (before: Invoice, after: Invoice): Promise<string> => {
    const dateChanged = before.event_date !== after.event_date;
    const locationChanged = (before.event_location || '') !== (after.event_location || '');
    if (!dateChanged && !locationChanged) return '';

    const { data: linked } = await supabase.from('appointments').select('*').eq('invoice_id', after.id);
    if (!linked || linked.length === 0) return '';
    if (linked.length > 1) return ' This invoice has more than one calendar entry, so they were left as they were.';

    const appt = linked[0] as Appointment;
    const updates: Partial<Pick<Appointment, 'location' | 'start_time' | 'end_time'>> = {};
    let note = '';
    if (locationChanged) {
      updates.location = after.event_location;
      note = ' The calendar entry has the new location.';
    }
    if (dateChanged && after.event_date) {
      if (before.event_date && localDate(appt.start_time) === before.event_date) {
        const duration = new Date(appt.end_time).getTime() - new Date(appt.start_time).getTime();
        const start = moveToDate(appt.start_time, after.event_date);
        updates.start_time = start;
        updates.end_time = new Date(new Date(start).getTime() + duration).toISOString();
        note = ' The calendar entry moved to the new date.';
      } else {
        note = " The calendar entry wasn't on the old event date, so its date was left alone.";
      }
    }
    if (Object.keys(updates).length > 0) {
      const { error } = await supabase.from('appointments').update(updates).eq('id', appt.id);
      if (error) return ' The calendar entry could not be updated, so please change it on the Calendar page.';
    }
    return note;
  };

  const handleSaveEdits = async () => {
    if (!invoice || !editSnapshot) return;
    if (!invoice.customer_id) {
      alert('Please choose a customer before saving.');
      return;
    }
    if (!invoice.title?.trim()) {
      alert('Please add a title before saving.');
      return;
    }
    if (invoice.line_items.length === 0) {
      alert('Add at least one line item before saving.');
      return;
    }
    const settled = settleAfterEdit(editSnapshot.invoice, invoice.total, new Date().toISOString().split('T')[0]);
    // An acceptance only covers the terms (and customer) it was given for.
    const resetAcceptance =
      !!editSnapshot.invoice.terms_accepted_at &&
      ((editSnapshot.invoice.terms || '').trim() !== (invoice.terms || '').trim() ||
        editSnapshot.invoice.customer_id !== invoice.customer_id);
    setSaving(true);

    const payload = {
      customer_id: invoice.customer_id,
      title: invoice.title.trim(),
      event_date: invoice.event_date || null,
      event_location: invoice.event_location || null,
      due_date: invoice.due_date || null,
      line_items: invoice.line_items,
      subtotal: invoice.subtotal,
      discount_type: invoice.discount_type,
      discount_value: invoice.discount_value,
      discount_amount: invoice.discount_amount,
      include_gst: invoice.include_gst,
      gst_amount: invoice.gst_amount,
      total: invoice.total,
      deposit_percentage: invoice.deposit_percentage,
      deposit_amount: invoice.deposit_amount,
      notes: invoice.notes,
      terms: invoice.terms,
      ...settled,
      ...(resetAcceptance ? { terms_accepted_at: null, terms_accepted_by: null, terms_accepted_ip: null } : {}),
    };

    const { error } = await supabase.from('invoices').update(payload).eq('id', invoice.id);
    if (error) {
      setSaving(false);
      alert(`Failed to save changes: ${error.message}`);
      return;
    }

    const saved: Invoice = { ...invoice, ...payload };
    setInvoice(saved);
    advanceEnquiryForInvoice(supabase, saved.id, saved.status);
    setCustomer(customers.find((c) => c.id === saved.customer_id) || customer);
    setPayment((p) => ({ ...p, amount: saved.balance_due }));

    const stillUsed = new Set(saved.line_items.flatMap((li) => li.photos || []));
    const stale = pendingPhotoDeletes.current.filter((url) => !stillUsed.has(url));
    pendingPhotoDeletes.current = [];
    if (stale.length > 0) {
      deletePhotosForLineItems([{ photos: stale }], supabase).catch((err) =>
        console.error('Photo cleanup failed:', err)
      );
    }

    let calendarNote = '';
    try {
      calendarNote = await syncAppointment(editSnapshot.invoice, saved);
      await ensureConfirmedAppointment(saved.amount_paid);
    } catch (err) {
      console.error('Failed to update the calendar entry:', err);
    }

    setEditSnapshot(null);
    setEditingSent(false);
    const acceptanceNote = resetAcceptance
      ? ' The terms changed, so the customer will need to accept the invoice again. Use Send Updated Invoice to let them know.'
      : '';
    setJustSaved(`Invoice updated.${acceptanceNote}${calendarNote}`);
    setSaving(false);
  };

  const openSendUpdated = () => {
    if (!invoice) return;
    setEmailSubject(`Updated invoice ${invoice.invoice_number} from ${settings?.business_name || 'us'}`);
    setEmailBody('');
    setSendModalOpen(true);
  };

  const handleRecordPayment = async () => {
    if (!invoice || payment.amount <= 0) return;
    setSaving(true);

    const entry: PaymentRecord = {
      date: payment.date,
      amount: payment.amount,
      payment_method: payment.payment_method,
      notes: payment.notes,
    };

    const isEditing = editingPaymentIndex !== null;
    const previous = invoice.payment_history || [];
    const history = isEditing
      ? previous.map((p, i) => (i === editingPaymentIndex ? entry : p))
      : [...previous, entry];

    const updates = recomputeTotals(history);
    if (!updates) return;

    const { error } = await supabase.from('invoices').update(updates).eq('id', invoice.id);
    if (error) {
      console.error('Failed to save payment:', error);
      alert(`Failed to save payment: ${error.message}`);
      setSaving(false);
      return;
    }
    setInvoice({ ...invoice, ...updates });
    advanceEnquiryForInvoice(supabase, invoice.id, updates.status);

    // Auto-create the calendar appointment once the deposit is covered
    try {
      await ensureConfirmedAppointment(updates.amount_paid);
    } catch (err) {
      console.error('Failed to auto-create appointment:', err);
    }

    // Only send confirmation email when ADDING a new payment, not when editing
    if (!isEditing && customer) {
      const emailError = await sendEmail({
        type: 'payment_confirmation',
        customerEmail: customer.email,
        customerName: customer.contact_name,
        invoiceNumber: invoice.invoice_number,
        amountPaid: formatCurrency(payment.amount),
        remainingBalance: formatCurrency(updates.balance_due),
      });
      if (emailError) {
        alert(`The payment is recorded, but the confirmation email to ${customer.email} didn't go out: ${emailError}`);
      }
    }

    setPaymentModalOpen(false);
    setEditingPaymentIndex(null);
    setSaving(false);
  };

  const handleOpenPaymentModal = (editIndex: number | null = null) => {
    if (editIndex !== null && invoice?.payment_history?.[editIndex]) {
      const p = invoice.payment_history[editIndex];
      setPayment({
        date: p.date,
        amount: p.amount,
        payment_method: p.payment_method,
        notes: p.notes || '',
      });
      setEditingPaymentIndex(editIndex);
    } else {
      // New payment — default to remaining balance
      setPayment({
        date: new Date().toISOString().split('T')[0],
        amount: invoice?.balance_due || 0,
        payment_method: 'bank_transfer',
        notes: '',
      });
      setEditingPaymentIndex(null);
    }
    setPaymentModalOpen(true);
  };

  const handleOpenEventDetails = () => {
    if (!invoice) return;
    setEventDetails({
      event_date: invoice.event_date || '',
      event_location: invoice.event_location || '',
    });
    setEventDetailsModalOpen(true);
  };

  const handleSaveEventDetails = async () => {
    if (!invoice) return;
    setSaving(true);
    const updates = {
      event_date: eventDetails.event_date || null,
      event_location: eventDetails.event_location.trim() || null,
    };
    const { error } = await supabase.from('invoices').update(updates).eq('id', invoice.id);
    if (error) {
      alert(`Failed to update event details: ${error.message}`);
      setSaving(false);
      return;
    }
    setInvoice({ ...invoice, ...updates });
    setEventDetailsModalOpen(false);
    setSaving(false);
  };

  const handleDeletePayment = async (index: number) => {
    if (!invoice || !invoice.payment_history) return;
    const p = invoice.payment_history[index];
    if (!p) return;
    if (
      !confirm(
        `Delete this payment of ${formatCurrency(p.amount)} on ${formatDateAU(p.date)}? This will recalculate the invoice balance.`
      )
    )
      return;

    setSaving(true);
    const history = invoice.payment_history.filter((_, i) => i !== index);
    const updates = recomputeTotals(history);
    if (!updates) return;

    const { error } = await supabase.from('invoices').update(updates).eq('id', invoice.id);
    if (error) {
      alert(`Failed to delete payment: ${error.message}`);
      setSaving(false);
      return;
    }
    setInvoice({ ...invoice, ...updates });
    setSaving(false);
  };

  const handleSendInvoice = async () => {
    if (!invoice || !customer || !settings) return;
    setSaving(true);

    const portalUrl = `${window.location.origin}/portal/${customer.portal_token}?invoice=${invoice.id}`;
    const bankDetails = `
      <div class="detail-row"><span class="detail-label">Bank:</span> <span class="detail-value">${settings.bank_name || 'N/A'}</span></div>
      <div class="detail-row"><span class="detail-label">Account Name:</span> <span class="detail-value">${settings.account_name || 'N/A'}</span></div>
      <div class="detail-row"><span class="detail-label">BSB:</span> <span class="detail-value">${settings.bsb || 'N/A'}</span></div>
      <div class="detail-row"><span class="detail-label">Account Number:</span> <span class="detail-value">${settings.account_number || 'N/A'}</span></div>
      ${settings.bank_reference_note ? `<p style="margin-top:8px;font-size:12px;color:#555;">${settings.bank_reference_note}</p>` : ''}
    `;

    const emailError = await sendEmail({
      type: 'invoice_sent',
      invoiceId: invoice.id,
      customerEmail: customer.email,
      customerName: customer.contact_name,
      invoiceNumber: invoice.invoice_number,
      total: formatCurrency(invoice.total),
      balanceDue: formatCurrency(invoice.balance_due),
      dueDate: invoice.due_date ? formatDateDocument(invoice.due_date) : 'Not set',
      bankDetails,
      portalUrl,
      subject: emailSubject,
      body: emailBody,
    });
    if (emailError) {
      alert(`The invoice email to ${customer.email} didn't go out: ${emailError}`);
    } else {
      setInvoice({ ...invoice, email_status: 'sent', email_status_at: new Date().toISOString(), email_status_detail: null });
      setSendModalOpen(false);
    }
    setSaving(false);
  };

  const handleSendReminder = async () => {
    if (!invoice || !customer || !settings) return;
    setSaving(true);

    const portalUrl = `${window.location.origin}/portal/${customer.portal_token}?invoice=${invoice.id}`;
    const bankDetails = `
      <div class="detail-row"><span class="detail-label">BSB:</span> <span class="detail-value">${settings.bsb || 'N/A'}</span></div>
      <div class="detail-row"><span class="detail-label">Account:</span> <span class="detail-value">${settings.account_number || 'N/A'}</span></div>
    `;

    const emailError = await sendEmail({
      type: 'payment_reminder',
      invoiceId: invoice.id,
      customerEmail: customer.email,
      customerName: customer.contact_name,
      invoiceNumber: invoice.invoice_number,
      balanceDue: formatCurrency(invoice.balance_due),
      dueDate: invoice.due_date ? formatDateDocument(invoice.due_date) : 'Not set',
      bankDetails,
      portalUrl,
    });
    if (emailError) {
      alert(`The reminder to ${customer.email} didn't go out: ${emailError}`);
    } else {
      await supabase.from('invoices').update({ last_reminder_sent: new Date().toISOString().split('T')[0] }).eq('id', invoice.id);
      alert(`Reminder sent to ${customer.email}.`);
    }
    setSaving(false);
  };

  const handleCancel = async () => {
    if (!invoice || !confirm('Are you sure you want to cancel this invoice?')) return;
    await supabase.from('invoices').update({ status: 'cancelled' }).eq('id', invoice.id);
    setInvoice({ ...invoice, status: 'cancelled' });
  };

  const handleDelete = async () => {
    if (!invoice) return;
    if (invoice.amount_paid > 0) {
      alert('This invoice already has payments recorded and cannot be deleted. Cancel it instead.');
      return;
    }
    if (!confirm(`Delete invoice ${invoice.invoice_number}? This cannot be undone.`)) return;
    setSaving(true);
    if (invoice.quote_id) {
      await supabase
        .from('quotes')
        .update({ converted_to_invoice: false, invoice_id: null })
        .eq('id', invoice.quote_id);
    }
    await supabase.from('expenses').update({ invoice_id: null }).eq('invoice_id', invoice.id);
    await deletePhotosForLineItems(invoice.line_items, supabase).catch((err) =>
      console.error('Photo cleanup failed:', err)
    );
    const { error } = await supabase.from('invoices').delete().eq('id', invoice.id);
    setSaving(false);
    if (error) {
      alert(`Failed to delete invoice: ${error.message}`);
      return;
    }
    router.push('/invoices');
  };

  const copyPortalLink = () => {
    if (!customer || !invoice) return;
    navigator.clipboard.writeText(`${window.location.origin}/portal/${customer.portal_token}?invoice=${invoice.id}`);
  };

  if (loading || !invoice) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--color-primary)]" />
      </div>
    );
  }

  // ===== Draft / new invoice, or a sent invoice being edited: editable builder =====
  if (isBuilderMode) {
    const selectedCustomer = customers.find((c) => c.id === invoice.customer_id);

    return (
      <div className="max-w-5xl mx-auto space-y-6 pb-24">
        <Link href="/invoices" className="inline-flex items-center gap-1 text-sm text-[var(--color-text-muted)] hover:text-[var(--color-text)]">
          <ArrowLeft className="w-4 h-4" /> Back to Invoices
        </Link>

        {/* Header */}
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center gap-3">
            <h2 className="text-xl font-bold" style={{ fontFamily: "'Libre Baskerville', Georgia, serif" }}>
              {isNew ? 'New Invoice' : invoice.invoice_number}
            </h2>
            {!isNew && <Badge status={invoice.status} />}
            {editingSent && (
              <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-[var(--color-accent-light)] text-[var(--color-primary)]">
                Editing
              </span>
            )}
          </div>
          {!isNew && !editingSent && (
            <div className="flex gap-2 flex-wrap">
              {settings && (
                <PDFDownloadButton type="invoice" data={invoice} customer={selectedCustomer} settings={settings} />
              )}
              <Button variant="danger" size="sm" onClick={handleDelete} loading={saving}>
                <Trash2 className="w-3.5 h-3.5" /> Delete
              </Button>
              <Button
                size="sm"
                onClick={() => {
                  setEmailSubject(`Invoice ${invoice.invoice_number} from ${settings?.business_name || 'us'}`);
                  setSendModalOpen(true);
                }}
              >
                <Send className="w-3.5 h-3.5" /> Send Invoice
              </Button>
            </div>
          )}
        </div>

        {/* Invoice Form */}
        <Card>
          <CardContent className="space-y-6 py-6">
            {/* Header Fields */}
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              <Input label="Invoice Number" value={invoice.invoice_number} disabled />
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <label className="block text-sm font-medium text-[var(--color-text)]">Customer *</label>
                  <button
                    type="button"
                    onClick={() => setQuickAddCustomerOpen(true)}
                    className="inline-flex items-center gap-1 text-xs text-[var(--color-primary)] hover:underline"
                  >
                    <UserPlus className="w-3.5 h-3.5" /> New customer
                  </button>
                </div>
                <select
                  value={invoice.customer_id}
                  onChange={(e) => updateInvoice({ customer_id: e.target.value })}
                  className="w-full px-3 py-2 border border-[var(--color-border)] rounded-md text-sm bg-white dark:bg-[#1a1a1a] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]"
                >
                  <option value="">Select customer...</option>
                  {customers.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.contact_name} {c.business_name ? `(${c.business_name})` : ''} — {c.email}
                    </option>
                  ))}
                </select>
              </div>
              <Input label="Title *" value={invoice.title} onChange={(e) => updateInvoice({ title: e.target.value })} placeholder="e.g. Wedding Styling Package" />
              <Input label="Event Date" type="date" value={invoice.event_date || ''} onChange={(e) => updateInvoice({ event_date: e.target.value || null })} />
              <Input label="Event Location" value={invoice.event_location || ''} onChange={(e) => updateInvoice({ event_location: e.target.value || null })} />
              {editingSent && (
                <Input label="Due Date" type="date" value={invoice.due_date || ''} onChange={(e) => updateInvoice({ due_date: e.target.value || null })} />
              )}
            </div>
            <p className="text-xs text-[var(--color-text-muted)] -mt-3">
              {editingSent
                ? "Changing the event date doesn't move the due date. Saving updates what the customer sees on their portal link straight away."
                : 'The due date is set automatically to the event date when you send this invoice.'}
            </p>

            {/* Line Items */}
            <div>
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-sm font-bold text-[var(--color-text)]">Line Items</h3>
                <div className="flex gap-2">
                  <Button variant="outline" size="sm" onClick={() => setProductPickerOpen(true)}>
                    <Plus className="w-3 h-3" /> From Products
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => addLineItem()}>
                    <Plus className="w-3 h-3" /> Manual Item
                  </Button>
                </div>
              </div>

              {stockWarnings.length > 0 && (
                <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-900/10 p-3">
                  <div className="flex items-center gap-2 mb-1">
                    <AlertTriangle className="w-4 h-4 text-amber-600" />
                    <span className="text-sm font-semibold text-amber-700 dark:text-amber-400">
                      Possible double-booking
                    </span>
                  </div>
                  <ul className="text-xs text-amber-700 dark:text-amber-300 space-y-1 list-disc pl-5">
                    {stockWarnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>
              )}

              {invoice.line_items.length === 0 ? (
                <div className="text-center py-8 text-sm text-[var(--color-text-muted)] border border-dashed border-[var(--color-border)] rounded-lg">
                  No items yet. Add items from products or manually.
                </div>
              ) : (
                <div className="space-y-3">
                  {invoice.line_items.map((item, idx) => (
                    <div key={item.id} className="border border-[var(--color-border)] rounded-lg p-4">
                      <div className="flex items-start gap-3">
                        <span className="text-xs text-[var(--color-text-muted)] mt-2 w-6">{idx + 1}.</span>
                        <div className="flex-1 grid grid-cols-12 gap-3">
                          <div className="col-span-12 md:col-span-5">
                            <label className="block text-[11px] font-medium uppercase tracking-wide whitespace-nowrap text-[var(--color-text-muted)] mb-1">Item</label>
                            <textarea
                              value={item.description}
                              onChange={(e) => updateLineItem(item.id, 'description', e.target.value)}
                              placeholder="Description"
                              rows={item.description.includes('\n') ? Math.min(item.description.split('\n').length + 1, 10) : 1}
                              className="w-full px-3 py-2 border border-[var(--color-border)] rounded-md text-sm bg-white dark:bg-[#1a1a1a] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)] resize-y"
                            />
                          </div>
                          <div className="col-span-4 md:col-span-2">
                            <label className="block text-[11px] font-medium uppercase tracking-wide whitespace-nowrap text-[var(--color-text-muted)] mb-1">Qty</label>
                            <input
                              type="number"
                              min="1"
                              value={item.quantity}
                              onChange={(e) => updateLineItem(item.id, 'quantity', parseInt(e.target.value) || 1)}
                              placeholder="Qty"
                              className="w-full px-3 py-2 border border-[var(--color-border)] rounded-md text-sm bg-white dark:bg-[#1a1a1a] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]"
                            />
                          </div>
                          <div className="col-span-4 md:col-span-2">
                            <label className="block text-[11px] font-medium uppercase tracking-wide whitespace-nowrap text-[var(--color-text-muted)] mb-1">Price each</label>
                            <input
                              type="number"
                              step="0.01"
                              value={item.unit_price}
                              onChange={(e) => updateLineItem(item.id, 'unit_price', parseFloat(e.target.value) || 0)}
                              placeholder="Unit Price"
                              className="w-full px-3 py-2 border border-[var(--color-border)] rounded-md text-sm bg-white dark:bg-[#1a1a1a] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]"
                            />
                          </div>
                          <div className="col-span-3 md:col-span-2">
                            <label className="block text-[11px] font-medium uppercase tracking-wide whitespace-nowrap text-[var(--color-text-muted)] mb-1">Amount</label>
                            <p className="py-2 text-sm font-medium" title="Qty × price each">{formatCurrency(item.total)}</p>
                          </div>
                          <div className="col-span-1 flex items-center gap-1 pt-6">
                            <button onClick={() => toggleExpand(item.id)} className="text-[var(--color-text-muted)] hover:text-[var(--color-text)]">
                              {expandedItems.has(item.id) ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                            </button>
                            <button onClick={() => removeLineItem(item.id)} className="text-red-400 hover:text-red-600">
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      </div>

                      {expandedItems.has(item.id) && (
                        <div className="ml-9 mt-3 space-y-2">
                          <textarea
                            value={item.notes}
                            onChange={(e) => updateLineItem(item.id, 'notes', e.target.value)}
                            placeholder="Notes for this item..."
                            rows={2}
                            className="w-full px-3 py-2 border border-[var(--color-border)] rounded-md text-sm bg-white dark:bg-[#1a1a1a] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]"
                          />
                          <LineItemPhotos
                            lineItemId={item.id}
                            photos={item.photos || []}
                            onChange={(next) => updateLineItem(item.id, 'photos', next)}
                            max={3}
                            onPhotoRemoved={editingSent ? (url) => { pendingPhotoDeletes.current.push(url); } : undefined}
                          />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Totals */}
            <div className="flex justify-end">
              <div className="w-full max-w-sm space-y-2">
                <div className="flex justify-between text-sm">
                  <span className="text-[var(--color-text-muted)]">Subtotal</span>
                  <span className="font-medium">{formatCurrency(invoice.subtotal)}</span>
                </div>

                {/* Discount */}
                <div className="flex items-center gap-2">
                  <select
                    value={invoice.discount_type || ''}
                    onChange={(e) => updateInvoice({ discount_type: (e.target.value || null) as Invoice['discount_type'] })}
                    className="px-2 py-1.5 border border-[var(--color-border)] rounded text-xs bg-white dark:bg-[#1a1a1a]"
                  >
                    <option value="">No discount</option>
                    <option value="percentage">% Discount</option>
                    <option value="fixed">$ Discount</option>
                  </select>
                  {invoice.discount_type && (
                    <input
                      type="number"
                      step="0.01"
                      value={invoice.discount_value}
                      onChange={(e) => updateInvoice({ discount_value: parseFloat(e.target.value) || 0 })}
                      className="w-20 px-2 py-1.5 border border-[var(--color-border)] rounded text-xs bg-white dark:bg-[#1a1a1a]"
                    />
                  )}
                  {invoice.discount_amount > 0 && (
                    <span className="text-sm text-red-500 ml-auto">-{formatCurrency(invoice.discount_amount)}</span>
                  )}
                </div>

                {/* GST */}
                <div className="flex items-center justify-between">
                  <label className="flex items-center gap-2 text-sm text-[var(--color-text-muted)]">
                    <input
                      type="checkbox"
                      checked={invoice.include_gst}
                      onChange={(e) => updateInvoice({ include_gst: e.target.checked })}
                    />
                    GST (10%)
                  </label>
                  {invoice.include_gst && <span className="text-sm">{formatCurrency(invoice.gst_amount)}</span>}
                </div>

                <div className="border-t border-[var(--color-border)] pt-2 flex justify-between">
                  <span className="font-bold text-[var(--color-text)]">Total</span>
                  <span className="font-bold text-lg text-[var(--color-primary)]">{formatCurrency(invoice.total)}</span>
                </div>

                <div className="flex items-center justify-between text-sm bg-[var(--color-accent-light)] p-3 rounded-md">
                  <div className="flex items-center gap-2">
                    <span className="text-[var(--color-text-muted)]">Deposit</span>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      value={invoice.deposit_percentage}
                      onChange={(e) => updateInvoice({ deposit_percentage: parseFloat(e.target.value) || 0 })}
                      className="w-14 px-1 py-0.5 border border-[var(--color-border)] rounded text-xs text-center bg-white dark:bg-[#1a1a1a]"
                    />
                    <span className="text-xs text-[var(--color-text-muted)]">%</span>
                  </div>
                  <span className="font-bold text-[var(--color-primary)]">{formatCurrency(invoice.deposit_amount)}</span>
                </div>

                {editingSent && (
                  <>
                    <div className="flex justify-between text-sm text-green-600">
                      <span>Amount Paid</span>
                      <span>{formatCurrency(invoice.amount_paid)}</span>
                    </div>
                    <div className="flex justify-between font-bold bg-[var(--color-primary)] text-white p-3 rounded-md">
                      <span>Balance Due</span>
                      <span>{formatCurrency(invoice.balance_due)}</span>
                    </div>
                    {invoice.amount_paid > invoice.total + 0.005 && (
                      <p className="text-xs text-amber-700 dark:text-amber-400">
                        Payments already recorded ({formatCurrency(invoice.amount_paid)}) are more than the new total, so the balance will show as {formatCurrency(0)}.
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* Notes & Terms */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <Textarea label="Notes to Customer" rows={4} value={invoice.notes || ''} onChange={(e) => updateInvoice({ notes: e.target.value || null })} />
              <Textarea label="Terms & Conditions" rows={4} value={invoice.terms || ''} onChange={(e) => updateInvoice({ terms: e.target.value || null })} />
            </div>
          </CardContent>
        </Card>

        {/* Sticky Save Bar */}
        <div className="fixed bottom-0 left-0 lg:left-60 right-0 bg-white dark:bg-[#1a1a1a] border-t border-[var(--color-border)] px-6 py-3 flex justify-end gap-3 z-30">
          {editingSent ? (
            <>
              <Button variant="outline" onClick={cancelEditing} disabled={saving}>
                Cancel
              </Button>
              <Button onClick={handleSaveEdits} loading={saving}>
                <Save className="w-4 h-4" /> Save Changes
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={handleSaveDraft} loading={saving}>
              <Save className="w-4 h-4" /> Save Draft
            </Button>
          )}
        </div>

        {/* Send Invoice Modal */}
        <Modal open={sendModalOpen} onClose={() => setSendModalOpen(false)} title="Send Invoice">
          <div className="space-y-4">
            <p className="text-sm text-[var(--color-text-muted)]">Sending to: <strong>{selectedCustomer?.email}</strong></p>
            <Input label="Subject" value={emailSubject} onChange={(e) => setEmailSubject(e.target.value)} />
          </div>
          <div className="flex justify-end gap-3 mt-6">
            <Button variant="outline" onClick={() => setSendModalOpen(false)}>Cancel</Button>
            <Button onClick={handleSendDraft} loading={saving}>
              <Send className="w-4 h-4" /> Send Invoice
            </Button>
          </div>
        </Modal>

        {/* Product Picker Modal */}
        <ProductPicker
          open={productPickerOpen}
          onClose={() => setProductPickerOpen(false)}
          products={products}
          onSelect={(p) => addLineItem(p)}
        />

        {/* Quick Add Customer Modal */}
        <QuickAddCustomer
          open={quickAddCustomerOpen}
          onClose={() => setQuickAddCustomerOpen(false)}
          onCreated={(newCustomer) => {
            setCustomers((prev) => [...prev, newCustomer].sort((a, b) => a.contact_name.localeCompare(b.contact_name)));
            updateInvoice({ customer_id: newCustomer.id });
          }}
        />
      </div>
    );
  }

  // ===== Sent / paid / cancelled invoice: read-only display + payment tracking =====
  return (
    <div className="max-w-4xl mx-auto space-y-6">
      <Link href="/invoices" className="inline-flex items-center gap-1 text-sm text-[var(--color-text-muted)] hover:text-[var(--color-text)]">
        <ArrowLeft className="w-4 h-4" /> Back to Invoices
      </Link>

      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <h2 className="text-xl font-bold" style={{ fontFamily: "'Libre Baskerville', Georgia, serif" }}>
            {invoice.invoice_number}
          </h2>
          <Badge status={invoice.status} />
          {invoice.status !== 'overdue' && isOverdue(invoice) && <Badge status="overdue" />}
          <EmailStatus status={invoice.email_status} at={invoice.email_status_at} detail={invoice.email_status_detail} />
          {invoice.terms_accepted_at ? (
            <span
              className="text-xs font-medium px-2 py-0.5 rounded-full bg-green-100 text-green-700"
              title={[`Accepted ${formatDatetime(invoice.terms_accepted_at)}`, invoice.terms_accepted_by && `Signed as ${invoice.terms_accepted_by}`, invoice.terms_accepted_ip && `IP ${invoice.terms_accepted_ip}`].filter(Boolean).join('\n')}
            >
              Accepted by {invoice.terms_accepted_by || 'customer'} · {formatDateAU(invoice.terms_accepted_at)}
            </span>
          ) : invoice.status !== 'draft' && invoice.status !== 'cancelled' && invoice.terms?.trim() ? (
            <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-gray-100 text-gray-600" title="The customer hasn't accepted this invoice and its terms yet.">
              Not accepted yet
            </span>
          ) : null}
        </div>
        <div className="flex gap-2 flex-wrap">
          {invoice.status !== 'cancelled' && (
            <Button variant="outline" size="sm" onClick={startEditing} loading={saving}>
              <Pencil className="w-3.5 h-3.5" /> Edit Invoice
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={copyPortalLink}>
            <Copy className="w-3.5 h-3.5" /> Portal Link
          </Button>
          {settings && (
            <PDFDownloadButton type="invoice" data={invoice} customer={customer} settings={settings} />
          )}
          {customer && invoice.status !== 'cancelled' && (
            <ReviewRequestButton
              customer={customer}
              onSent={(at) => setCustomer((c) => (c ? { ...c, review_requested_at: at } : c))}
            />
          )}
          {invoice.status !== 'paid' && invoice.status !== 'cancelled' && (
            <>
              <Button variant="outline" size="sm" onClick={handleSendReminder} loading={saving}>
                <Bell className="w-3.5 h-3.5" /> Send Reminder
              </Button>
              <Button variant="outline" size="sm" onClick={() => {
                setEmailSubject(`Invoice ${invoice.invoice_number} from ${settings?.business_name || 'us'}`);
                setEmailBody('');
                setSendModalOpen(true);
              }}>
                <Send className="w-3.5 h-3.5" /> Send Invoice
              </Button>
              <Button size="sm" onClick={() => handleOpenPaymentModal(null)}>
                <DollarSign className="w-3.5 h-3.5" /> Record Payment
              </Button>
            </>
          )}
        </div>
      </div>

      {justSaved && (
        <div className="rounded-lg border border-green-300 bg-green-50 dark:bg-green-900/20 dark:border-green-800 px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-3">
          <div className="flex-1 text-sm">
            <p className="font-medium text-green-800 dark:text-green-300">{justSaved}</p>
            <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
              The customer&apos;s portal link shows the changes now. The email they already have doesn&apos;t change.
            </p>
          </div>
          <div className="flex gap-2 shrink-0">
            {invoice.balance_due > 0 && (
              <Button size="sm" onClick={openSendUpdated}>
                <Send className="w-3.5 h-3.5" /> Email updated invoice
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={() => setJustSaved(null)}>
              Dismiss
            </Button>
          </div>
        </div>
      )}

      {/* Invoice Display */}
      <Card>
        <CardContent className="py-6">
          {/* Business Header */}
          <div className="flex justify-between items-start mb-8">
            <div>
              {settings?.logo_url && <img src={settings.logo_url} alt="Logo" className="h-12 mb-2" />}
              <h3 className="text-lg font-bold text-[var(--color-primary)]" style={{ fontFamily: "'Libre Baskerville', Georgia, serif" }}>
                {settings?.business_name}
              </h3>
              <p className="text-xs text-[var(--color-text-muted)]">
                {settings?.abn && `ABN: ${settings.abn}`}<br />
                {settings?.address}<br />
                {[settings?.city, settings?.state, settings?.postcode].filter(Boolean).join(' ')}<br />
                {settings?.phone} &middot; {settings?.email}
              </p>
            </div>
            <div className="text-right">
              <h2 className="text-2xl font-bold text-[var(--color-primary)]" style={{ fontFamily: "'Libre Baskerville', Georgia, serif" }}>
                INVOICE
              </h2>
              <p className="text-sm font-medium mt-1">{invoice.invoice_number}</p>
              <p className="text-xs text-[var(--color-text-muted)]">
                Issue Date: {invoice.issue_date ? formatDateDocument(invoice.issue_date) : 'N/A'}<br />
                Due Date: {invoice.due_date ? formatDateDocument(invoice.due_date) : 'N/A'}
              </p>
            </div>
          </div>

          {/* Bill To */}
          <div className="grid grid-cols-2 gap-6 mb-8">
            <div>
              <p className="text-xs font-bold text-[var(--color-text-muted)] uppercase mb-1">Bill To</p>
              <p className="text-sm font-medium">{customer?.contact_name}</p>
              {customer?.business_name && <p className="text-sm text-[var(--color-text-muted)]">{customer.business_name}</p>}
              <p className="text-xs text-[var(--color-text-muted)]">{customer?.email}</p>
            </div>
            <div>
              <div className="flex items-center gap-2 mb-1">
                <p className="text-xs font-bold text-[var(--color-text-muted)] uppercase">Event Details</p>
                <button
                  type="button"
                  onClick={handleOpenEventDetails}
                  disabled={saving}
                  aria-label="Edit event details"
                  className="p-1 rounded hover:bg-[var(--color-bg-light)] text-[var(--color-text-muted)] hover:text-[var(--color-primary)] disabled:opacity-50"
                  title="Edit event details"
                >
                  <Pencil className="w-3 h-3" />
                </button>
              </div>
              {invoice.event_date ? (
                <p className="text-sm">{formatDateDocument(invoice.event_date)}</p>
              ) : (
                <p className="text-sm text-[var(--color-text-muted)] italic">No event date set</p>
              )}
              {invoice.event_location && (
                <p className="text-sm text-[var(--color-text-muted)]">{invoice.event_location}</p>
              )}
            </div>
          </div>

          {/* Line Items */}
          <table className="w-full text-sm mb-6">
            <thead>
              <tr className="border-b-2 border-[var(--color-primary)]">
                <th className="py-2 text-left font-medium">Description</th>
                <th className="py-2 text-center font-medium w-16">Qty</th>
                <th className="py-2 text-right font-medium w-28">Unit Price</th>
                <th className="py-2 text-right font-medium w-28">Total</th>
              </tr>
            </thead>
            <tbody>
              {invoice.line_items.map((item, idx) => (
                <tr key={idx} className="border-b border-[var(--color-border)]">
                  <td className="py-3">
                    <p className="font-medium whitespace-pre-line">{item.description}</p>
                    {item.notes && <p className="text-xs text-[var(--color-text-muted)] mt-0.5">{item.notes}</p>}
                    {item.photos && item.photos.length > 0 && (
                      <div className="flex gap-1.5 mt-2">
                        {item.photos.map((url, i) => (
                          // eslint-disable-next-line @next/next/no-img-element
                          <a
                            key={i}
                            href={url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="block w-12 h-12 rounded overflow-hidden border border-[var(--color-border)] bg-[var(--color-bg-light)]"
                          >
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={url} alt="" className="w-full h-full object-cover" />
                          </a>
                        ))}
                      </div>
                    )}
                  </td>
                  <td className="py-3 text-center">{item.quantity}</td>
                  <td className="py-3 text-right">{formatCurrency(item.unit_price)}</td>
                  <td className="py-3 text-right font-medium">{formatCurrency(item.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* Totals */}
          <div className="flex justify-end">
            <div className="w-72 space-y-2">
              <div className="flex justify-between text-sm">
                <span className="text-[var(--color-text-muted)]">Subtotal</span>
                <span>{formatCurrency(invoice.subtotal)}</span>
              </div>
              {invoice.discount_amount > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-[var(--color-text-muted)]">Discount</span>
                  <span className="text-red-500">-{formatCurrency(invoice.discount_amount)}</span>
                </div>
              )}
              {invoice.gst_amount > 0 && (
                <div className="flex justify-between text-sm">
                  <span className="text-[var(--color-text-muted)]">GST (10%)</span>
                  <span>{formatCurrency(invoice.gst_amount)}</span>
                </div>
              )}
              <div className="flex justify-between font-bold border-t border-[var(--color-border)] pt-2">
                <span>Total</span>
                <span>{formatCurrency(invoice.total)}</span>
              </div>
              <div className="flex justify-between items-center text-sm bg-[var(--color-accent-light)] p-2 rounded">
                <span className="flex items-center gap-1.5">
                  Deposit ({invoice.deposit_percentage}%)
                  {isDepositMet(invoice) && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-green-700 bg-green-100 px-1.5 py-0.5 rounded-full">
                      <CheckCircle2 className="w-3 h-3" /> Paid · Confirmed
                    </span>
                  )}
                </span>
                <span className="font-medium">{formatCurrency(invoice.deposit_amount)}</span>
              </div>
              <div className="flex justify-between text-sm text-green-600">
                <span>Amount Paid</span>
                <span>{formatCurrency(invoice.amount_paid)}</span>
              </div>
              <div className="flex justify-between font-bold text-lg bg-[var(--color-primary)] text-white p-3 rounded-md">
                <span>Balance Due</span>
                <span>{formatCurrency(invoice.balance_due)}</span>
              </div>
            </div>
          </div>

          {/* Bank Details */}
          {settings && (settings.bsb || settings.account_number) && (
            <div className="mt-8 p-4 bg-[var(--color-bg-light)] rounded-md">
              <h4 className="text-sm font-bold mb-2">Payment Details</h4>
              <div className="grid grid-cols-2 gap-2 text-sm">
                {settings.bank_name && <><span className="text-[var(--color-text-muted)]">Bank:</span><span>{settings.bank_name}</span></>}
                {settings.account_name && <><span className="text-[var(--color-text-muted)]">Account Name:</span><span>{settings.account_name}</span></>}
                {settings.bsb && <><span className="text-[var(--color-text-muted)]">BSB:</span><span>{settings.bsb}</span></>}
                {settings.account_number && <><span className="text-[var(--color-text-muted)]">Account Number:</span><span>{settings.account_number}</span></>}
              </div>
              {settings.bank_reference_note && (
                <p className="text-xs text-[var(--color-text-muted)] mt-2">{settings.bank_reference_note}</p>
              )}
            </div>
          )}

          {/* Payment History */}
          {invoice.payment_history && invoice.payment_history.length > 0 && (
            <div className="mt-8">
              <h4 className="text-sm font-bold mb-2">Payment History</h4>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-[var(--color-border)]">
                    <th className="py-2 text-left font-medium">Date</th>
                    <th className="py-2 text-right font-medium">Amount</th>
                    <th className="py-2 text-left font-medium">Method</th>
                    <th className="py-2 text-left font-medium">Notes</th>
                    <th className="py-2 text-right font-medium w-24">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {invoice.payment_history.map((p, idx) => (
                    <tr key={idx} className="border-b border-[var(--color-border)]">
                      <td className="py-2">{formatDateAU(p.date)}</td>
                      <td className="py-2 text-right text-green-600 font-medium">{formatCurrency(p.amount)}</td>
                      <td className="py-2 capitalize">{p.payment_method.replace(/_/g, ' ')}</td>
                      <td className="py-2 text-[var(--color-text-muted)]">{p.notes || '—'}</td>
                      <td className="py-2 text-right">
                        <div className="inline-flex gap-1">
                          <button
                            type="button"
                            onClick={() => handleOpenPaymentModal(idx)}
                            disabled={saving}
                            aria-label="Edit payment"
                            className="p-1.5 rounded hover:bg-[var(--color-bg-light)] text-[var(--color-text-muted)] hover:text-[var(--color-primary)] disabled:opacity-50"
                            title="Edit payment"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeletePayment(idx)}
                            disabled={saving}
                            aria-label="Delete payment"
                            className="p-1.5 rounded hover:bg-red-50 text-[var(--color-text-muted)] hover:text-red-600 disabled:opacity-50"
                            title="Delete payment"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {invoice.notes && (
            <div className="mt-6 text-sm text-[var(--color-text-muted)]">
              <strong>Notes:</strong> {invoice.notes}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Customer messages */}
      <Card>
        <CardHeader>
          <h3 className="font-bold flex items-center gap-2" style={{ fontFamily: "'Libre Baskerville', Georgia, serif" }}>
            <MessageCircle className="w-4 h-4" /> Messages
          </h3>
        </CardHeader>
        <CardContent>
          <div className="space-y-3 max-h-72 overflow-y-auto mb-4">
            {messages.length === 0 ? (
              <p className="text-sm text-[var(--color-text-muted)]">
                No messages yet. Customers can message you from their portal link.
              </p>
            ) : (
              messages.map((m) => (
                <div
                  key={m.id}
                  className={`p-3 rounded-lg text-sm max-w-[80%] ${
                    m.sender_type === 'business'
                      ? 'ml-auto bg-[var(--color-primary)] text-white'
                      : 'bg-[var(--color-bg-light)] text-[var(--color-text)]'
                  }`}
                >
                  <p className="text-xs opacity-70 mb-1">{m.sender_name || m.sender_type}</p>
                  <p className="whitespace-pre-wrap">{m.message}</p>
                  <p className="text-xs opacity-50 mt-1">{formatDateAU(m.created_at)}</p>
                </div>
              ))
            )}
          </div>
          <div className="flex gap-2">
            <input
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              placeholder="Reply to the customer (they'll get an email)..."
              className="flex-1 px-3 py-2 border border-[var(--color-border)] rounded-md text-sm bg-white dark:bg-[#1a1a1a] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]"
              onKeyDown={(e) => e.key === 'Enter' && handleReply()}
            />
            <Button size="sm" onClick={handleReply} loading={replying}>
              Send
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Event Profit & Expenses */}
      {(() => {
        const totalExpenses = expenses.reduce((sum, e) => sum + e.amount, 0);
        const revenue = invoice.amount_paid;
        const profit = revenue - totalExpenses;
        const margin = revenue > 0 ? (profit / revenue) * 100 : 0;

        return (
          <Card>
            <div className="px-6 py-4 border-b border-[var(--color-border)] flex items-center justify-between">
              <h3 className="font-bold text-[var(--color-text)]" style={{ fontFamily: "'Libre Baskerville', Georgia, serif" }}>
                Event Profitability
              </h3>
              <Link href={`/expenses`}>
                <Button variant="outline" size="sm">
                  <Plus className="w-3.5 h-3.5" /> Add Expense
                </Button>
              </Link>
            </div>
            <CardContent className="py-4">
              {/* Profit Summary Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 mb-6">
                <div className="text-center p-3 rounded-lg bg-[var(--color-bg-light)]">
                  <p className="text-xs text-[var(--color-text-muted)]">Invoice Total</p>
                  <p className="text-lg font-bold">{formatCurrency(invoice.total)}</p>
                </div>
                <div className="text-center p-3 rounded-lg bg-green-50 dark:bg-green-900/20">
                  <p className="text-xs text-[var(--color-text-muted)]">Revenue (Paid)</p>
                  <p className="text-lg font-bold text-green-600">{formatCurrency(revenue)}</p>
                </div>
                <div className="text-center p-3 rounded-lg bg-red-50 dark:bg-red-900/20">
                  <p className="text-xs text-[var(--color-text-muted)]">Total Expenses</p>
                  <p className="text-lg font-bold text-red-600">{formatCurrency(totalExpenses)}</p>
                </div>
                <div className={`text-center p-3 rounded-lg ${profit >= 0 ? 'bg-green-50 dark:bg-green-900/20' : 'bg-red-50 dark:bg-red-900/20'}`}>
                  <p className="text-xs text-[var(--color-text-muted)]">Profit</p>
                  <div className="flex items-center justify-center gap-1">
                    {profit >= 0 ? <TrendingUp className="w-4 h-4 text-green-600" /> : <TrendingDown className="w-4 h-4 text-red-600" />}
                    <p className={`text-lg font-bold ${profit >= 0 ? 'text-green-600' : 'text-red-600'}`}>
                      {formatCurrency(Math.abs(profit))}
                    </p>
                  </div>
                  {revenue > 0 && (
                    <p className={`text-xs ${profit >= 0 ? 'text-green-500' : 'text-red-500'}`}>
                      {margin.toFixed(1)}% margin
                    </p>
                  )}
                </div>
              </div>

              {/* Expense List */}
              {expenses.length === 0 ? (
                <div className="text-center py-6 text-sm text-[var(--color-text-muted)]">
                  <Receipt className="w-8 h-8 mx-auto mb-2 opacity-40" />
                  <p>No expenses linked to this event yet.</p>
                  <p className="text-xs mt-1">Go to Expenses and link them to this invoice.</p>
                </div>
              ) : (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-[var(--color-border)]">
                      <th className="py-2 text-left font-medium text-[var(--color-text-muted)]">Date</th>
                      <th className="py-2 text-left font-medium text-[var(--color-text-muted)]">Description</th>
                      <th className="py-2 text-left font-medium text-[var(--color-text-muted)]">Category</th>
                      <th className="py-2 text-right font-medium text-[var(--color-text-muted)]">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {expenses.map((e) => (
                      <tr key={e.id} className="border-b border-[var(--color-border)]">
                        <td className="py-2">{formatDateAU(e.date)}</td>
                        <td className="py-2 font-medium">{e.description}</td>
                        <td className="py-2 capitalize text-[var(--color-text-muted)]">{e.category}</td>
                        <td className="py-2 text-right font-medium text-red-600">{formatCurrency(e.amount)}</td>
                      </tr>
                    ))}
                    <tr>
                      <td colSpan={3} className="py-2 text-right font-bold">Total Expenses</td>
                      <td className="py-2 text-right font-bold text-red-600">{formatCurrency(totalExpenses)}</td>
                    </tr>
                  </tbody>
                </table>
              )}
            </CardContent>
          </Card>
        );
      })()}

      <div className="flex justify-end gap-2">
        {invoice.status !== 'paid' && invoice.status !== 'cancelled' && (
          <Button variant="outline" size="sm" onClick={handleCancel}>
            <Ban className="w-3.5 h-3.5" /> Cancel Invoice
          </Button>
        )}
        {invoice.amount_paid === 0 && (
          <Button variant="danger" size="sm" onClick={handleDelete} loading={saving}>
            <Trash2 className="w-3.5 h-3.5" /> Delete Invoice
          </Button>
        )}
      </div>

      {/* Record/Edit Payment Modal */}
      <Modal
        open={paymentModalOpen}
        onClose={() => {
          setPaymentModalOpen(false);
          setEditingPaymentIndex(null);
        }}
        title={editingPaymentIndex !== null ? 'Edit Payment' : 'Record Payment'}
      >
        <div className="space-y-4">
          <Input label="Date" type="date" value={payment.date} onChange={(e) => setPayment({ ...payment, date: e.target.value })} />
          <Input label="Amount (AUD)" type="number" step="0.01" value={payment.amount || ''} onChange={(e) => setPayment({ ...payment, amount: parseFloat(e.target.value) || 0 })} />
          <Select label="Payment Method" value={payment.payment_method} onChange={(e) => setPayment({ ...payment, payment_method: e.target.value })}>
            {PAYMENT_METHODS.map((m) => (
              <option key={m} value={m}>{m.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())}</option>
            ))}
          </Select>
          <Input label="Notes" value={payment.notes} onChange={(e) => setPayment({ ...payment, notes: e.target.value })} />
          {editingPaymentIndex !== null && (
            <p className="text-xs text-[var(--color-text-muted)]">
              Editing an existing payment won&apos;t send a new confirmation email.
            </p>
          )}
        </div>
        <div className="flex justify-end gap-3 mt-6">
          <Button
            variant="outline"
            onClick={() => {
              setPaymentModalOpen(false);
              setEditingPaymentIndex(null);
            }}
          >
            Cancel
          </Button>
          <Button onClick={handleRecordPayment} loading={saving}>
            <DollarSign className="w-4 h-4" />
            {editingPaymentIndex !== null ? 'Save Changes' : 'Record Payment'}
          </Button>
        </div>
      </Modal>

      {/* Edit Event Details Modal */}
      <Modal
        open={eventDetailsModalOpen}
        onClose={() => setEventDetailsModalOpen(false)}
        title="Edit Event Details"
      >
        <div className="space-y-4">
          <Input
            label="Event Date"
            type="date"
            value={eventDetails.event_date}
            onChange={(e) => setEventDetails({ ...eventDetails, event_date: e.target.value })}
          />
          <Input
            label="Event Location"
            value={eventDetails.event_location}
            onChange={(e) => setEventDetails({ ...eventDetails, event_location: e.target.value })}
            placeholder="e.g. 95/90 Cranwell Street, Braybrook"
          />
          <p className="text-xs text-[var(--color-text-muted)]">
            Updating the event date here doesn&apos;t change the invoice due date or send a new email.
          </p>
        </div>
        <div className="flex justify-end gap-3 mt-6">
          <Button variant="outline" onClick={() => setEventDetailsModalOpen(false)}>
            Cancel
          </Button>
          <Button onClick={handleSaveEventDetails} loading={saving}>
            Save Changes
          </Button>
        </div>
      </Modal>

      {/* Send Invoice Modal */}
      <Modal open={sendModalOpen} onClose={() => setSendModalOpen(false)} title="Send Invoice">
        <div className="space-y-4">
          <p className="text-sm text-[var(--color-text-muted)]">Sending to: <strong>{customer?.email}</strong></p>
          <Input label="Subject" value={emailSubject} onChange={(e) => setEmailSubject(e.target.value)} />
        </div>
        <div className="flex justify-end gap-3 mt-6">
          <Button variant="outline" onClick={() => setSendModalOpen(false)}>Cancel</Button>
          <Button onClick={handleSendInvoice} loading={saving}>
            <Send className="w-4 h-4" /> Send Invoice
          </Button>
        </div>
      </Modal>
    </div>
  );
}
