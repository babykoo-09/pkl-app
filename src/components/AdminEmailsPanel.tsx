import React, { useCallback, useEffect, useState } from 'react';
import { User } from 'firebase/auth';
import {
  ArrowRight,
  Check,
  Mail,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useToast } from './Toast';
import {
  addAdminEmailCloud,
  AdminEmailRecord,
  fetchAdminEmailsCloud,
  isValidAdminEmailFormat,
  PRIMARY_ADMIN_EMAIL,
  removeAdminEmailCloud,
  replaceAdminEmailCloud,
} from '../lib/firebaseAdmin';
import { Link } from '../lib/router';

const DEMO_ADMIN_EMAILS_KEY = 'clasnet_demo_admin_emails_v1';

function loadDemoAdminEmails(): AdminEmailRecord[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(DEMO_ADMIN_EMAILS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as AdminEmailRecord[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveDemoAdminEmails(items: AdminEmailRecord[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DEMO_ADMIN_EMAILS_KEY, JSON.stringify(items));
  } catch {
    // ignore storage errors
  }
}

interface AdminEmailsPanelProps {
  firebaseUser: User | null;
  isDemoAdmin: boolean;
  contactEmail: string;
}

export function AdminEmailsPanel({
  firebaseUser,
  isDemoAdmin,
  contactEmail,
}: AdminEmailsPanelProps) {
  const { showToast } = useToast();
  const [items, setItems] = useState<AdminEmailRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');

  const [newEmail, setNewEmail] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [adding, setAdding] = useState(false);

  const [editingEmail, setEditingEmail] = useState<string | null>(null);
  const [replaceEmail, setReplaceEmail] = useState('');
  const [replaceLabel, setReplaceLabel] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  const [confirmDeleteEmail, setConfirmDeleteEmail] = useState<string | null>(null);
  const [deletingEmail, setDeletingEmail] = useState<string | null>(null);

  const currentSignedInEmail = (firebaseUser?.email || '').trim().toLowerCase();

  const loadList = useCallback(async () => {
    setLoadError('');
    if (isDemoAdmin || !firebaseUser?.emailVerified) {
      setItems(loadDemoAdminEmails());
      return;
    }
    setLoading(true);
    try {
      const list = await fetchAdminEmailsCloud();
      setItems(list);
    } catch {
      setLoadError('Gagal memuat daftar email admin dari Firestore.');
    } finally {
      setLoading(false);
    }
  }, [firebaseUser, isDemoAdmin]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const email = newEmail.trim().toLowerCase();
    const label = newLabel.trim().slice(0, 100);

    if (!isValidAdminEmailFormat(email)) {
      showToast('Masukkan alamat email Google yang valid (contoh: admin@clasnet.co.id).', 'error');
      return;
    }
    if (email === PRIMARY_ADMIN_EMAIL.toLowerCase()) {
      showToast('Email tersebut sudah terdaftar sebagai Pemilik Awal.', 'info');
      return;
    }
    if (items.some((item) => item.email === email)) {
      showToast('Alamat email tersebut sudah ada di daftar admin.', 'info');
      return;
    }

    setAdding(true);
    try {
      if (firebaseUser && firebaseUser.emailVerified && !isDemoAdmin) {
        const created = await addAdminEmailCloud(firebaseUser, email, label);
        setItems((prev) =>
          [...prev, created].sort((a, b) => a.email.localeCompare(b.email))
        );
      } else {
        const created: AdminEmailRecord = {
          email,
          ...(label ? { label } : {}),
          grantedBy: 'Admin Demo',
          createdAt: new Date().toISOString(),
        };
        const next = [...items, created].sort((a, b) => a.email.localeCompare(b.email));
        saveDemoAdminEmails(next);
        setItems(next);
      }
      setNewEmail('');
      setNewLabel('');
      showToast(`Email admin ${email} berhasil ditambahkan!`, 'success');
    } catch (err) {
      showToast(
        err instanceof Error && err.message.includes('Format')
          ? err.message
          : 'Gagal menambahkan email admin ke Firestore.',
        'error'
      );
    } finally {
      setAdding(false);
    }
  };

  const startEdit = (record: AdminEmailRecord) => {
    setEditingEmail(record.email);
    setReplaceEmail(record.email);
    setReplaceLabel(record.label || '');
    setConfirmDeleteEmail(null);
  };

  const cancelEdit = () => {
    setEditingEmail(null);
    setReplaceEmail('');
    setReplaceLabel('');
  };

  const handleSaveReplace = async (oldEmail: string) => {
    const nextEmail = replaceEmail.trim().toLowerCase();
    const nextLabel = replaceLabel.trim().slice(0, 100);

    if (!isValidAdminEmailFormat(nextEmail)) {
      showToast('Format email baru tidak valid.', 'error');
      return;
    }
    if (oldEmail === nextEmail) {
      showToast('Ubah alamat email terlebih dahulu sebelum menyimpan.', 'info');
      return;
    }
    if (nextEmail === PRIMARY_ADMIN_EMAIL.toLowerCase()) {
      showToast('Email tersebut sudah aktif sebagai Pemilik Awal.', 'info');
      return;
    }
    if (items.some((item) => item.email === nextEmail)) {
      showToast('Email baru sudah ada di daftar admin.', 'error');
      return;
    }
    if (oldEmail === currentSignedInEmail) {
      showToast(
        'Anda sedang login dengan email ini. Tambahkan email baru terlebih dahulu agar tidak terkunci.',
        'error'
      );
      return;
    }

    setSavingEdit(true);
    try {
      if (firebaseUser && firebaseUser.emailVerified && !isDemoAdmin) {
        const replaced = await replaceAdminEmailCloud(firebaseUser, oldEmail, nextEmail, nextLabel);
        setItems((prev) =>
          [...prev.filter((i) => i.email !== oldEmail), replaced].sort((a, b) =>
            a.email.localeCompare(b.email)
          )
        );
      } else {
        const replaced: AdminEmailRecord = {
          email: nextEmail,
          ...(nextLabel ? { label: nextLabel } : {}),
          grantedBy: 'Admin Demo',
          createdAt: new Date().toISOString(),
        };
        const next = [...items.filter((i) => i.email !== oldEmail), replaced].sort((a, b) =>
          a.email.localeCompare(b.email)
        );
        saveDemoAdminEmails(next);
        setItems(next);
      }
      cancelEdit();
      showToast(`Email admin diganti menjadi ${nextEmail}!`, 'success');
    } catch {
      showToast('Gagal mengganti email admin di Firestore.', 'error');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDelete = async (email: string) => {
    if (email === PRIMARY_ADMIN_EMAIL.toLowerCase()) {
      showToast('Email Pemilik Awal tidak dapat dihapus dari panel ini.', 'error');
      return;
    }
    if (email === currentSignedInEmail) {
      showToast('Tidak dapat menghapus email yang sedang Anda gunakan untuk login.', 'error');
      return;
    }

    setDeletingEmail(email);
    try {
      if (firebaseUser && firebaseUser.emailVerified && !isDemoAdmin) {
        await removeAdminEmailCloud(email);
      }
      const next = items.filter((item) => item.email !== email);
      if (isDemoAdmin || !firebaseUser?.emailVerified) {
        saveDemoAdminEmails(next);
      }
      setItems(next);
      setConfirmDeleteEmail(null);
      showToast(`Akses admin untuk ${email} telah dicabut.`, 'success');
    } catch {
      showToast('Gagal menghapus email admin dari Firestore.', 'error');
    } finally {
      setDeletingEmail(null);
    }
  };

  return (
    <div className="space-y-6">
      {isDemoAdmin && (
        <div className="rounded-lg border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-950/30 p-4 text-xs text-amber-900 dark:text-amber-200">
          Anda sedang berada di <strong>Mode Demo Admin</strong>. Perubahan di halaman ini hanya tersimpan di browser lokal. Untuk menyimpan akses admin permanen ke Firestore, masuk dengan Google menggunakan akun admin resmi.
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Form Tambah Admin Baru */}
        <section className="lg:col-span-5 rounded-lg bg-[#FFFFFF] dark:bg-[#121826] border border-[#E2E8F0] dark:border-[#243047] p-5 sm:p-6 sp-shadow-card space-y-5">
          <div>
            <div className="inline-flex items-center gap-2 text-xs font-mono font-semibold text-[#C81E17] dark:text-[#F87171]">
              <Plus className="h-3.5 w-3.5" />
              <span>Tambah Akses Admin</span>
            </div>
            <h2 className="mt-1.5 font-display text-lg font-bold text-[#0F172A] dark:text-[#F8FAFC]">
              Daftarkan Email Admin Baru
            </h2>
            <p className="mt-1 text-xs text-[#475569] dark:text-[#CBD5E1] leading-relaxed">
              Pemilik email Google di bawah ini dapat langsung masuk ke panel Admin melalui halaman <strong>Login → Masuk dengan Google</strong> tanpa perlu mengubah kode.
            </p>
          </div>

          <form onSubmit={handleAdd} className="space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="new-admin-email"
                className="block text-xs font-semibold text-[#0F172A] dark:text-[#F8FAFC]"
              >
                Alamat Email Google Admin
              </label>
              <input
                id="new-admin-email"
                type="email"
                required
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                placeholder="contoh: hrd.clasnet@gmail.com"
                className="w-full rounded-md border border-[#CBD5E1] dark:border-[#334155] bg-[#FFFFFF] dark:bg-[#0B0F1A] px-3.5 py-2.5 text-sm text-[#0F172A] dark:text-[#F8FAFC] placeholder:text-[#94A3B8] focus:border-[#252E78] dark:focus:border-[#4C64E8] focus:outline-none focus:ring-2 focus:ring-[#252E78]/20"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="new-admin-label"
                className="block text-xs font-semibold text-[#0F172A] dark:text-[#F8FAFC]"
              >
                Label / Jabatan <span className="font-normal text-[#64748B]">(Opsional)</span>
              </label>
              <input
                id="new-admin-label"
                type="text"
                maxLength={100}
                value={newLabel}
                onChange={(e) => setNewLabel(e.target.value)}
                placeholder="contoh: Admin HRD Clasnet"
                className="w-full rounded-md border border-[#CBD5E1] dark:border-[#334155] bg-[#FFFFFF] dark:bg-[#0B0F1A] px-3.5 py-2.5 text-sm text-[#0F172A] dark:text-[#F8FAFC] placeholder:text-[#94A3B8] focus:border-[#252E78] dark:focus:border-[#4C64E8] focus:outline-none focus:ring-2 focus:ring-[#252E78]/20"
              />
            </div>

            <button
              type="submit"
              disabled={adding}
              className="w-full inline-flex items-center justify-center gap-2 rounded-full bg-[#D9231B] px-5 py-2.5 text-xs font-bold uppercase tracking-[1.2px] text-[#FFFFFF] hover:bg-[#BE1E17] disabled:opacity-60 transition-colors"
            >
              <Plus className="h-4 w-4" />
              <span>{adding ? 'Menyimpan...' : 'Tambahkan Email Admin'}</span>
            </button>
          </form>

          <div className="border-t border-[#E2E8F0] dark:border-[#243047] pt-4">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <p className="text-xs font-semibold text-[#0F172A] dark:text-[#F8FAFC] flex items-center gap-1.5">
                  <Mail className="h-3.5 w-3.5 text-[#252E78] dark:text-[#8CA4FF]" />
                  <span>Ingin ubah Email Kontak Publik?</span>
                </p>
                <p className="text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                  Email kontak yang tampil di halaman Info & kop surat saat ini: <strong className="text-[#0F172A] dark:text-[#F8FAFC]">{contactEmail}</strong>
                </p>
              </div>
              <Link
                to="/admin?tab=info"
                className="shrink-0 inline-flex items-center gap-1 text-[11px] font-bold text-[#252E78] dark:text-[#8CA4FF] hover:underline"
              >
                <span>Edit</span>
                <ArrowRight className="h-3 w-3" />
              </Link>
            </div>
          </div>
        </section>

        {/* Daftar Email Admin Aktif */}
        <section className="lg:col-span-7 rounded-lg bg-[#FFFFFF] dark:bg-[#121826] border border-[#E2E8F0] dark:border-[#243047] p-5 sm:p-6 sp-shadow-card space-y-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-lg font-bold text-[#0F172A] dark:text-[#F8FAFC]">
                Daftar Email Admin Aktif
              </h2>
              <p className="mt-1 text-xs text-[#475569] dark:text-[#CBD5E1]">
                Semua email terverifikasi di bawah ini memiliki akses penuh untuk mengelola statistika, pendaftar, Info Prakerin, dan daftar admin.
              </p>
            </div>
            <button
              type="button"
              onClick={() => void loadList()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-full border border-[#CBD5E1] dark:border-[#334155] px-3 py-1.5 text-[11px] font-semibold text-[#475569] dark:text-[#CBD5E1] hover:border-[#252E78] transition-colors shrink-0"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
              <span>Segarkan</span>
            </button>
          </div>

          {loadError && (
            <div className="rounded-md bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800/60 p-3 text-xs text-red-700 dark:text-red-200">
              {loadError}
            </div>
          )}

          {/* Pemilik Awal (Anti-Lockout) */}
          <div className="rounded-md border border-[#252E78]/25 dark:border-[#4C64E8]/40 bg-[#EEF2F9]/70 dark:bg-[#1A2235]/80 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div className="space-y-0.5 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <ShieldCheck className="h-4 w-4 text-[#252E78] dark:text-[#8CA4FF] shrink-0" />
                <span className="font-mono text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC] break-all">
                  {PRIMARY_ADMIN_EMAIL}
                </span>
                <span className="rounded-full bg-[#252E78] text-[#FFFFFF] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider">
                  Pemilik Awal
                </span>
              </div>
              <p className="text-[11px] text-[#475569] dark:text-[#CBD5E1] pl-6">
                Akun pemulihan utama agar panel Admin tidak pernah terkunci secara permanen.
              </p>
            </div>
          </div>

          {/* Daftar Admin Tambahan dari Firestore */}
          <div className="space-y-3">
            {loading && items.length === 0 ? (
              <p className="text-xs text-[#64748B] dark:text-[#94A3B8] py-4 text-center">
                Memuat daftar email admin...
              </p>
            ) : items.length === 0 ? (
              <div className="rounded-md border border-dashed border-[#CBD5E1] dark:border-[#334155] p-6 text-center text-xs text-[#64748B] dark:text-[#94A3B8]">
                Belum ada email admin tambahan. Gunakan formulir di sebelah kiri untuk menambahkan atau menyiapkan email pengganti admin.
              </div>
            ) : (
              items.map((record) => {
                const isEditing = editingEmail === record.email;
                const isSelf = record.email === currentSignedInEmail;
                const isConfirmingDelete = confirmDeleteEmail === record.email;

                return (
                  <div
                    key={record.email}
                    className="rounded-md border border-[#E2E8F0] dark:border-[#243047] bg-[#F8FAFC] dark:bg-[#0B0F1A] p-4 space-y-3"
                  >
                    {isEditing ? (
                      <div className="space-y-3">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div className="space-y-1">
                            <label className="text-[11px] font-semibold text-[#475569] dark:text-[#CBD5E1]">
                              Email Admin Baru
                            </label>
                            <input
                              type="email"
                              value={replaceEmail}
                              onChange={(e) => setReplaceEmail(e.target.value)}
                              className="w-full rounded-md border border-[#CBD5E1] dark:border-[#334155] bg-[#FFFFFF] dark:bg-[#121826] px-3 py-2 text-xs text-[#0F172A] dark:text-[#F8FAFC] focus:border-[#252E78] focus:outline-none"
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="text-[11px] font-semibold text-[#475569] dark:text-[#CBD5E1]">
                              Label / Jabatan
                            </label>
                            <input
                              type="text"
                              maxLength={100}
                              value={replaceLabel}
                              onChange={(e) => setReplaceLabel(e.target.value)}
                              className="w-full rounded-md border border-[#CBD5E1] dark:border-[#334155] bg-[#FFFFFF] dark:bg-[#121826] px-3 py-2 text-xs text-[#0F172A] dark:text-[#F8FAFC] focus:border-[#252E78] focus:outline-none"
                            />
                          </div>
                        </div>
                        <div className="flex items-center gap-2 justify-end">
                          <button
                            type="button"
                            onClick={cancelEdit}
                            disabled={savingEdit}
                            className="inline-flex items-center gap-1 rounded-full border border-[#CBD5E1] dark:border-[#334155] px-3 py-1.5 text-[11px] font-semibold text-[#475569] dark:text-[#CBD5E1]"
                          >
                            <X className="h-3 w-3" />
                            <span>Batal</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleSaveReplace(record.email)}
                            disabled={savingEdit}
                            className="inline-flex items-center gap-1 rounded-full bg-[#252E78] px-3.5 py-1.5 text-[11px] font-bold text-[#FFFFFF] hover:bg-[#1D2460] disabled:opacity-60"
                          >
                            <Check className="h-3 w-3" />
                            <span>{savingEdit ? 'Menyimpan...' : 'Simpan Pengganti'}</span>
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono text-sm font-semibold text-[#0F172A] dark:text-[#F8FAFC] break-all">
                              {record.email}
                            </span>
                            {isSelf && (
                              <span className="rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-800 dark:text-emerald-200 px-2 py-0.5 text-[10px] font-bold">
                                Akun Anda
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-[#64748B] dark:text-[#94A3B8]">
                            {record.label ? `${record.label} · ` : ''}
                            Ditambahkan oleh {record.grantedBy}
                          </p>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {isConfirmingDelete ? (
                            <>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteEmail(null)}
                                disabled={deletingEmail === record.email}
                                className="rounded-full border border-[#CBD5E1] dark:border-[#334155] px-2.5 py-1 text-[11px] font-semibold text-[#475569] dark:text-[#CBD5E1]"
                              >
                                Batal
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDelete(record.email)}
                                disabled={deletingEmail === record.email}
                                className="rounded-full bg-[#D9231B] px-3 py-1 text-[11px] font-bold text-[#FFFFFF] hover:bg-[#BE1E17] disabled:opacity-60"
                              >
                                {deletingEmail === record.email ? 'Menghapus...' : 'Ya, Hapus'}
                              </button>
                            </>
                          ) : (
                            <>
                              <button
                                type="button"
                                onClick={() => startEdit(record)}
                                disabled={isSelf}
                                title={
                                  isSelf
                                    ? 'Tidak dapat mengganti email yang sedang Anda gunakan login'
                                    : 'Ganti email admin ini'
                                }
                                className="inline-flex items-center gap-1 rounded-full border border-[#CBD5E1] dark:border-[#334155] px-3 py-1 text-[11px] font-semibold text-[#252E78] dark:text-[#8CA4FF] hover:border-[#252E78] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                              >
                                <Pencil className="h-3 w-3" />
                                <span>Ganti</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteEmail(record.email)}
                                disabled={isSelf}
                                title={
                                  isSelf
                                    ? 'Tidak dapat menghapus email yang sedang Anda gunakan login'
                                    : 'Hapus akses admin'
                                }
                                className="inline-flex items-center gap-1 rounded-full border border-red-200 dark:border-red-800/60 px-3 py-1 text-[11px] font-semibold text-[#C81E17] dark:text-[#F87171] hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                              >
                                <Trash2 className="h-3 w-3" />
                                <span>Hapus</span>
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
