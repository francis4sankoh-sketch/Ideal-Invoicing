'use client';

import { useState, useEffect } from 'react';
import { createClient } from '@/lib/supabase/client';
import { Button } from '@/components/ui/button';
import { Input, Textarea, Select } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { EmptyState } from '@/components/ui/empty-state';
import { Product, ColorVariant } from '@/types';
import { formatCurrency } from '@/lib/utils/format';
import { uploadProductPhoto, ACCEPT_ATTR } from '@/lib/utils/photo-upload';
import { cached, invalidate, TTL } from '@/lib/utils/cache';
import { Package, Plus, Search, Trash2, Image as ImageIcon, ClipboardList } from 'lucide-react';

export default function ProductsPage() {
  const [products, setProducts] = useState<Product[]>([]);
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [saving, setSaving] = useState(false);
  const [stockOpen, setStockOpen] = useState(false);
  const [stockDraft, setStockDraft] = useState<Record<string, string>>({});
  const [stockSearch, setStockSearch] = useState('');
  const [stockOnlyMissing, setStockOnlyMissing] = useState(false);
  const [stockSaving, setStockSaving] = useState(false);
  const supabase = createClient();

  const [form, setForm] = useState({
    name: '',
    description: '',
    category: '',
    default_price: 0,
    quantity_owned: '' as number | '',
    cost_price: '' as number | '',
    gst_inclusive: false,
    is_active: true,
    has_color_variants: false,
    color_variants: [] as ColorVariant[],
    photos: [] as string[],
  });

  useEffect(() => { loadProducts(); }, []);

  const loadProducts = async (force = false) => {
    if (force) invalidate('products_all');
    const data = await cached('products_all', TTL.medium, async () => {
      const res = await supabase.from('products').select('*').order('name');
      return res.data || [];
    });
    setProducts(data);
    setLoading(false);
  };

  const openNew = () => {
    setEditingProduct(null);
    setForm({ name: '', description: '', category: '', default_price: 0, quantity_owned: '', cost_price: '', gst_inclusive: false, is_active: true, has_color_variants: false, color_variants: [], photos: [] });
    setModalOpen(true);
  };

  const openEdit = (p: Product) => {
    setEditingProduct(p);
    setForm({
      name: p.name,
      description: p.description || '',
      category: p.category || '',
      default_price: p.default_price,
      quantity_owned: p.quantity_owned ?? '',
      cost_price: p.cost_price ?? '',
      gst_inclusive: p.gst_inclusive,
      is_active: p.is_active,
      has_color_variants: p.has_color_variants,
      color_variants: p.color_variants || [],
      photos: p.photos || [],
    });
    setModalOpen(true);
  };

  const handleSave = async () => {
    if (!form.name?.trim()) {
      alert('Please enter a product name.');
      return;
    }
    if (form.default_price === null || form.default_price === undefined || isNaN(Number(form.default_price))) {
      alert('Please enter a default price (use 0 if the price varies).');
      return;
    }
    setSaving(true);

    const payload = {
      name: form.name.trim(),
      description: form.description || null,
      category: form.category || null,
      default_price: Number(form.default_price),
      quantity_owned: form.quantity_owned === '' ? null : Number(form.quantity_owned),
      cost_price: form.cost_price === '' ? null : Number(form.cost_price),
      gst_inclusive: form.gst_inclusive,
      is_active: form.is_active,
      has_color_variants: form.has_color_variants,
      color_variants: form.color_variants,
      photos: form.photos,
    };

    const { error } = editingProduct
      ? await supabase.from('products').update(payload).eq('id', editingProduct.id)
      : await supabase.from('products').insert(payload);

    setSaving(false);

    if (error) {
      // Most likely cause: the cost_price (007) or quantity_owned (005)
      // column hasn't been added in Supabase yet.
      const missingCol = /column .* does not exist/i.test(error.message);
      alert(
        missingCol
          ? `Couldn't save: ${error.message}\n\nRun the pending database migrations (005 quantity_owned, 007 cost_price) in the Supabase SQL editor, then try again.`
          : `Failed to save product: ${error.message}`
      );
      return;
    }

    // A product changed — clear the quote builder's active-products cache too
    invalidate('products_active');
    setModalOpen(false);
    loadProducts(true);
  };

  const openStock = () => {
    const draft: Record<string, string> = {};
    for (const p of products) draft[p.id] = p.quantity_owned == null ? '' : String(p.quantity_owned);
    setStockDraft(draft);
    setStockSearch('');
    setStockOnlyMissing(products.some((p) => p.is_active && p.quantity_owned == null));
    setStockOpen(true);
  };

  const stockValue = (raw: string): number | null => {
    const t = raw.trim();
    if (t === '') return null;
    const n = Number(t);
    return Number.isInteger(n) && n >= 0 ? n : NaN;
  };

  const stockChanges = products.filter((p) => {
    const raw = stockDraft[p.id];
    if (raw === undefined) return false;
    return stockValue(raw) !== (p.quantity_owned ?? null);
  });

  const saveStock = async () => {
    const bad = stockChanges.filter((p) => Number.isNaN(stockValue(stockDraft[p.id])));
    if (bad.length) {
      alert(`Use whole numbers of 0 or more. Check: ${bad.map((p) => p.name).join(', ')}`);
      return;
    }
    setStockSaving(true);
    const results = await Promise.all(
      stockChanges.map((p) =>
        supabase.from('products').update({ quantity_owned: stockValue(stockDraft[p.id]) }).eq('id', p.id)
      )
    );
    setStockSaving(false);
    const failed = results.filter((r) => r.error);
    invalidate('products_active');
    await loadProducts(true);
    if (failed.length) {
      alert(`${failed.length} of ${results.length} counts didn't save: ${failed[0].error!.message}`);
      return;
    }
    setStockOpen(false);
  };

  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files) return;

    const urls: string[] = [];
    const errors: string[] = [];
    for (const file of Array.from(files)) {
      try {
        // Resizes to max 1200px + converts HEIC before upload — keeps the
        // Products page fast instead of loading multi-MB phone photos.
        urls.push(await uploadProductPhoto(file, supabase));
      } catch (err) {
        errors.push(`${file.name}: ${err instanceof Error ? err.message : 'upload failed'}`);
      }
    }
    if (urls.length) setForm((f) => ({ ...f, photos: [...f.photos, ...urls] }));
    if (errors.length) alert(`Some photos didn't upload:\n${errors.join('\n')}`);
    if (e.target) e.target.value = '';
  };

  const addVariant = () => {
    setForm({
      ...form,
      color_variants: [...form.color_variants, { color_name: '', hex_code: '#000000', photos: [] }],
    });
  };

  const updateVariant = (idx: number, field: keyof ColorVariant, value: string | string[]) => {
    const variants = [...form.color_variants];
    variants[idx] = { ...variants[idx], [field]: value };
    setForm({ ...form, color_variants: variants });
  };

  const removeVariant = (idx: number) => {
    setForm({ ...form, color_variants: form.color_variants.filter((_, i) => i !== idx) });
  };

  const missingCount = products.filter((p) => p.is_active && p.quantity_owned == null).length;

  const stockRows = products.filter((p) => {
    if (!p.is_active) return false;
    if (stockOnlyMissing && p.quantity_owned != null) return false;
    return p.name.toLowerCase().includes(stockSearch.toLowerCase());
  });

  const categories = [...new Set(products.map((p) => p.category).filter(Boolean))] as string[];

  const filtered = products.filter((p) => {
    if (!showInactive && !p.is_active) return false;
    if (categoryFilter && p.category !== categoryFilter) return false;
    return p.name.toLowerCase().includes(search.toLowerCase());
  });

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--color-primary)]" />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-center gap-3 flex-1">
          <div className="relative w-full sm:max-w-sm">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[var(--color-text-muted)]" />
            <input
              type="text"
              placeholder="Search products..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full pl-9 pr-3 py-2 border border-[var(--color-border)] rounded-md text-sm bg-white dark:bg-[#1a1a1a] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]"
            />
          </div>
          {categories.length > 0 && (
            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              className="px-3 py-2 border border-[var(--color-border)] rounded-md text-sm bg-white dark:bg-[#1a1a1a]"
            >
              <option value="">All categories</option>
              {categories.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          )}
          <label className="flex items-center gap-2 text-sm text-[var(--color-text-muted)]">
            <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
            Show inactive
          </label>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={openStock}>
            <ClipboardList className="w-4 h-4" /> Stock counts
          </Button>
          <Button onClick={openNew}>
            <Plus className="w-4 h-4" /> New Product
          </Button>
        </div>
      </div>

      {missingCount > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-3 rounded-md border border-amber-300 bg-amber-50 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200 dark:border-amber-800 text-sm">
          <span>
            {missingCount} {missingCount === 1 ? 'product has' : 'products have'} no stock count, so the app can&apos;t warn you when
            bookings on the same day need more than you own.
          </span>
          <Button size="sm" variant="outline" onClick={openStock}>Enter counts</Button>
        </div>
      )}

      {/* Grid */}
      {filtered.length === 0 ? (
        <EmptyState
          icon={Package}
          title="No products yet"
          description="Add products and services to quickly build quotes."
          action={<Button onClick={openNew}><Plus className="w-4 h-4" /> Add Product</Button>}
        />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {filtered.map((p) => (
            <div
              key={p.id}
              onClick={() => openEdit(p)}
              className={`bg-white dark:bg-[#1a1a1a] border border-[var(--color-border)] rounded-lg overflow-hidden cursor-pointer hover:shadow-md transition-shadow ${
                !p.is_active ? 'opacity-60' : ''
              }`}
            >
              {/* Photos come in every shape (square, portrait, wide), so show the whole image rather than cropping it. */}
              <div className="aspect-[4/3] bg-[var(--color-bg-light)] border-b border-[var(--color-border)] flex items-center justify-center">
                {p.photos && p.photos.length > 0 ? (
                  <img src={p.photos[0]} alt={p.name} loading="lazy" className="h-full w-full object-contain" />
                ) : (
                  <ImageIcon className="w-8 h-8 text-[var(--color-text-muted)]" />
                )}
              </div>
              <div className="p-4">
                <h4 className="text-sm font-medium text-[var(--color-text)] truncate">{p.name}</h4>
                {p.category && (
                  <span className="inline-block mt-1 px-2 py-0.5 rounded text-xs bg-[var(--color-accent-light)] text-[var(--color-primary)]">
                    {p.category}
                  </span>
                )}
                <p className="mt-2 text-lg font-bold text-[var(--color-text)]">
                  {formatCurrency(p.default_price)}
                  {p.gst_inclusive && <span className="text-xs font-normal text-[var(--color-text-muted)] ml-1">inc GST</span>}
                </p>
                <p className="mt-1 text-xs text-[var(--color-text-muted)]">
                  {p.quantity_owned != null ? `You own ${p.quantity_owned}` : 'No stock count'}
                </p>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Stock counts */}
      <Modal open={stockOpen} onClose={() => setStockOpen(false)} title="Stock counts" size="lg">
        <div className="space-y-3">
          <p className="text-sm text-[var(--color-text-muted)]">
            Type how many of each item you own. Leave it blank for things you don&apos;t count, like delivery or styling packages.
          </p>
          <div className="flex flex-col sm:flex-row sm:items-center gap-3">
            <input
              type="text"
              placeholder="Search..."
              value={stockSearch}
              onChange={(e) => setStockSearch(e.target.value)}
              className="w-full sm:max-w-xs px-3 py-2 border border-[var(--color-border)] rounded-md text-sm bg-white dark:bg-[#1a1a1a] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]"
            />
            <label className="flex items-center gap-2 text-sm text-[var(--color-text-muted)]">
              <input type="checkbox" checked={stockOnlyMissing} onChange={(e) => setStockOnlyMissing(e.target.checked)} />
              Only show items with no count
            </label>
          </div>
          <div className="max-h-[55vh] overflow-y-auto border border-[var(--color-border)] rounded-md divide-y divide-[var(--color-border)]">
            {stockRows.length === 0 ? (
              <p className="p-4 text-sm text-center text-[var(--color-text-muted)]">Nothing to show.</p>
            ) : (
              stockRows.map((p) => (
                <div key={p.id} className="flex items-center gap-3 px-3 py-2">
                  <div className="w-10 h-10 shrink-0 rounded bg-[var(--color-bg-light)] flex items-center justify-center overflow-hidden">
                    {p.photos?.[0] ? (
                      <img src={p.photos[0]} alt="" loading="lazy" className="w-full h-full object-contain" />
                    ) : (
                      <ImageIcon className="w-4 h-4 text-[var(--color-text-muted)]" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-[var(--color-text)] truncate">{p.name}</p>
                    {p.category && <p className="text-xs text-[var(--color-text-muted)] truncate">{p.category}</p>}
                  </div>
                  <input
                    type="number"
                    inputMode="numeric"
                    min="0"
                    step="1"
                    aria-label={`How many ${p.name} you own`}
                    placeholder="Not counted"
                    value={stockDraft[p.id] ?? ''}
                    onChange={(e) => setStockDraft((d) => ({ ...d, [p.id]: e.target.value }))}
                    className="w-28 px-2 py-1.5 border border-[var(--color-border)] rounded-md text-sm text-right bg-white dark:bg-[#1a1a1a] focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]"
                  />
                </div>
              ))
            )}
          </div>
        </div>
        <div className="flex items-center justify-between gap-3 mt-6">
          <span className="text-sm text-[var(--color-text-muted)]">
            {stockChanges.length === 0 ? 'No changes yet' : `${stockChanges.length} to save`}
          </span>
          <div className="flex gap-3">
            <Button variant="outline" onClick={() => setStockOpen(false)}>Cancel</Button>
            <Button onClick={saveStock} loading={stockSaving} disabled={stockChanges.length === 0}>Save counts</Button>
          </div>
        </div>
      </Modal>

      {/* Product Modal */}
      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title={editingProduct ? 'Edit Product' : 'New Product'} size="lg">
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Input label="Name *" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <Input label="Category" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} placeholder="e.g. chairs, backdrops, lighting" />
            <Input label="Default Price *" type="number" step="0.01" value={form.default_price || ''} onChange={(e) => setForm({ ...form, default_price: parseFloat(e.target.value) || 0 })} />
            <Input
              label="Quantity Owned"
              type="number"
              step="1"
              min="0"
              value={form.quantity_owned}
              onChange={(e) => setForm({ ...form, quantity_owned: e.target.value === '' ? '' : parseInt(e.target.value) || 0 })}
              placeholder="e.g. 200 (leave blank if not tracked)"
            />
            <Input
              label="Cost Per Hire"
              type="number"
              step="0.01"
              min="0"
              value={form.cost_price}
              onChange={(e) => setForm({ ...form, cost_price: e.target.value === '' ? '' : parseFloat(e.target.value) || 0 })}
              placeholder="Your cost — for margin report (optional)"
            />
            <div className="flex items-center gap-4 pt-6">
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={form.gst_inclusive} onChange={(e) => setForm({ ...form, gst_inclusive: e.target.checked })} />
                GST Inclusive
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={form.is_active} onChange={(e) => setForm({ ...form, is_active: e.target.checked })} />
                Active
              </label>
            </div>
          </div>

          <Textarea label="Description" rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />

          {/* Photos */}
          <div>
            <label className="block text-sm font-medium text-[var(--color-text)] mb-2">Photos</label>
            <div className="flex flex-wrap gap-2">
              {form.photos.map((url, i) => (
                <div key={i} className="relative w-24 h-24 rounded overflow-hidden group border border-[var(--color-border)] bg-[var(--color-bg-light)]">
                  <img src={url} alt="" className="w-full h-full object-contain" />
                  <button
                    onClick={() => setForm({ ...form, photos: form.photos.filter((_, idx) => idx !== i) })}
                    className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity"
                  >
                    <Trash2 className="w-4 h-4 text-white" />
                  </button>
                </div>
              ))}
              <label className="w-24 h-24 border-2 border-dashed border-[var(--color-border)] rounded flex items-center justify-center cursor-pointer hover:border-[var(--color-primary)] transition-colors">
                <Plus className="w-5 h-5 text-[var(--color-text-muted)]" />
                <input type="file" accept={ACCEPT_ATTR} multiple className="hidden" onChange={handlePhotoUpload} />
              </label>
            </div>
          </div>

          {/* Color Variants */}
          <div>
            <label className="flex items-center gap-2 text-sm font-medium text-[var(--color-text)] mb-2">
              <input
                type="checkbox"
                checked={form.has_color_variants}
                onChange={(e) => setForm({ ...form, has_color_variants: e.target.checked })}
              />
              Has colour variants
            </label>
            {form.has_color_variants && (
              <div className="space-y-3 mt-2">
                {form.color_variants.map((v, i) => (
                  <div key={i} className="flex items-center gap-3 p-3 border border-[var(--color-border)] rounded-md">
                    <input
                      type="color"
                      value={v.hex_code}
                      onChange={(e) => updateVariant(i, 'hex_code', e.target.value)}
                      className="w-8 h-8 rounded cursor-pointer"
                    />
                    <Input
                      placeholder="Colour name"
                      value={v.color_name}
                      onChange={(e) => updateVariant(i, 'color_name', e.target.value)}
                      className="flex-1"
                    />
                    <button onClick={() => removeVariant(i)} className="text-red-500 hover:text-red-700">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
                <Button variant="outline" size="sm" onClick={addVariant}>
                  <Plus className="w-3 h-3" /> Add Variant
                </Button>
              </div>
            )}
          </div>
        </div>

        <div className="flex justify-end gap-3 mt-6">
          <Button variant="outline" onClick={() => setModalOpen(false)}>Cancel</Button>
          <Button onClick={handleSave} loading={saving}>{editingProduct ? 'Update' : 'Create'} Product</Button>
        </div>
      </Modal>
    </div>
  );
}
