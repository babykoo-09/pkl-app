import 'dotenv/config';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import nodemailer from 'nodemailer';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const MODEL_NAME = 'gemini-4-hydrogen';
const DEFAULT_ADMIN_EMAIL = 'y59855186@gmail.com';
const ADMIN_EMAILS = new Set(
  (process.env.ADMIN_EMAIL || DEFAULT_ADMIN_EMAIL)
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
);

interface FirebaseAppletConfig {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId: string;
}

let cachedFirebaseConfig: FirebaseAppletConfig | null = null;
function getFirebaseConfig(): FirebaseAppletConfig | null {
  if (cachedFirebaseConfig) return cachedFirebaseConfig;
  try {
    const raw = readFileSync(path.resolve(__dirname, 'firebase-applet-config.json'), 'utf8');
    cachedFirebaseConfig = JSON.parse(raw) as FirebaseAppletConfig;
    return cachedFirebaseConfig;
  } catch {
    return null;
  }
}

function getFirestorePaths() {
  const fbConfig = getFirebaseConfig();
  if (!fbConfig?.projectId) return null;
  const dbId = fbConfig.firestoreDatabaseId || '(default)';
  const docRoot = `projects/${fbConfig.projectId}/databases/${dbId}/documents`;
  const restBase = `https://firestore.googleapis.com/v1/${docRoot}`;
  return { docRoot, restBase, fbConfig };
}

type FirestoreValue =
  | { stringValue: string }
  | { integerValue: string }
  | { booleanValue: boolean }
  | { timestampValue: string }
  | { nullValue: null };

interface FirestoreDocument {
  name?: string;
  fields?: Record<string, FirestoreValue>;
}

function toFirestoreFields(obj: Record<string, string | number | boolean | undefined>): Record<string, FirestoreValue> {
  const fields: Record<string, FirestoreValue> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (typeof value === 'string') {
      fields[key] = { stringValue: value };
    } else if (typeof value === 'number') {
      fields[key] = { integerValue: String(Math.trunc(value)) };
    } else if (typeof value === 'boolean') {
      fields[key] = { booleanValue: value };
    }
  }
  return fields;
}

function getStr(fields: Record<string, FirestoreValue> | undefined, key: string): string | undefined {
  const val = fields?.[key];
  if (val && 'stringValue' in val) return val.stringValue;
  return undefined;
}

function getInt(fields: Record<string, FirestoreValue> | undefined, key: string): number {
  const val = fields?.[key];
  if (val && 'integerValue' in val) {
    const n = Number(val.integerValue);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

async function verifyAdminBearerToken(
  req: express.Request
): Promise<{ uid: string; email: string; idToken: string } | null> {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const idToken = match?.[1]?.trim();
  if (!idToken) return null;

  const paths = getFirestorePaths();
  if (!paths?.fbConfig.apiKey || !paths.fbConfig.projectId) return null;

  try {
    const lookupRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(paths.fbConfig.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: AbortSignal.timeout(5000),
      }
    );
    if (!lookupRes.ok) return null;
    const lookupData = (await lookupRes.json()) as {
      users?: Array<{ localId?: string; email?: string; emailVerified?: boolean }>;
    };
    const user = lookupData.users?.[0];
    if (!user?.localId || !user?.email || user.emailVerified !== true) {
      return null;
    }

    const emailLower = user.email.toLowerCase();
    if (ADMIN_EMAILS.has(emailLower)) {
      return { uid: user.localId, email: user.email, idToken };
    }

    const adminDocUrl = `${paths.restBase}/admins/${encodeURIComponent(user.localId)}`;
    const adminEmailDocUrl = `${paths.restBase}/adminEmails/${encodeURIComponent(emailLower)}`;
    const [adminRes, adminEmailRes] = await Promise.all([
      fetch(adminDocUrl, {
        headers: { Authorization: `Bearer ${idToken}` },
        signal: AbortSignal.timeout(5000),
      }),
      fetch(adminEmailDocUrl, {
        headers: { Authorization: `Bearer ${idToken}` },
        signal: AbortSignal.timeout(5000),
      }),
    ]);
    if (adminRes.ok || adminEmailRes.ok) {
      return { uid: user.localId, email: user.email, idToken };
    }
    return null;
  } catch {
    return null;
  }
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === '::1' || normalized === '::') return true;
  if (normalized.startsWith('::ffff:')) {
    return isPrivateIpv4(normalized.slice('::ffff:'.length));
  }
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (
    normalized.startsWith('fe8') ||
    normalized.startsWith('fe9') ||
    normalized.startsWith('fea') ||
    normalized.startsWith('feb')
  ) {
    return true;
  }
  return false;
}

function isBlockedIp(ip: string): boolean {
  const kind = net.isIP(ip);
  if (kind === 4) return isPrivateIpv4(ip);
  if (kind === 6) return isPrivateIpv6(ip);
  return true;
}

async function validatePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Format tautan tidak valid. Pastikan diawali http:// atau https://.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Tautan harus menggunakan protokol http:// atau https://.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Tautan tidak boleh menyertakan kredensial login.');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error('Tautan lokal atau jaringan internal tidak dapat diakses oleh analyzer.');
  }

  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      throw new Error('Alamat IP privat atau loopback tidak diizinkan.');
    }
    return parsed;
  }

  try {
    const records = await dns.lookup(host, { all: true });
    if (!records.length || records.some((r) => isBlockedIp(r.address))) {
      throw new Error('Host tautan mengarah ke alamat jaringan privat yang tidak diizinkan.');
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('jaringan privat')) {
      throw err;
    }
    throw new Error(`Domain "${host}" tidak dapat diresolusi atau tidak dapat diakses.`);
  }

  return parsed;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function extractPageSignals(html: string): {
  pageTitle: string;
  metaDescription: string;
  bodyExcerpt: string;
} {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const ogTitleMatch = html.match(
    /<meta[^>]+(?:property|name)=["']og:title["'][^>]+content=["']([^"']+)["']/i
  );
  const descMatch =
    html.match(
      /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i
    ) ||
    html.match(
      /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i
    );

  const stripped = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    pageTitle: decodeHtmlEntities((ogTitleMatch?.[1] || titleMatch?.[1] || '').trim()).slice(0, 200),
    metaDescription: decodeHtmlEntities((descMatch?.[1] || '').trim()).slice(0, 400),
    bodyExcerpt: decodeHtmlEntities(stripped).slice(0, 2600),
  };
}

async function fetchSafeUrlSummary(rawUrl: string): Promise<{
  url: string;
  reachable: boolean;
  contextText: string;
}> {
  const validated = await validatePublicUrl(rawUrl);
  let targetUrl = validated;

  for (let hop = 0; hop < 2; hop++) {
    const res = await fetch(targetUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(6000),
      headers: {
        'User-Agent': 'ClasnetPrakerinPortal/1.0 (+https://prakerin.clasnet.id)',
        Accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.8',
      },
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) break;
      const nextUrl = new URL(location, targetUrl).toString();
      targetUrl = await validatePublicUrl(nextUrl);
      continue;
    }

    if (!res.ok) {
      return {
        url: targetUrl.toString(),
        reachable: false,
        contextText: `HTTP ${res.status} saat mengakses ${targetUrl.hostname}.`,
      };
    }

    const contentType = res.headers.get('content-type') || '';
    const reader = res.body?.getReader();
    let rawText = '';
    if (reader) {
      const decoder = new TextDecoder('utf-8', { fatal: false });
      let totalBytes = 0;
      const maxBytes = 64 * 1024;
      while (totalBytes < maxBytes) {
        const { value, done } = await reader.read();
        if (done || !value) break;
        totalBytes += value.byteLength;
        rawText += decoder.decode(value, { stream: true });
      }
      await reader.cancel().catch(() => {});
    }

    const parts: string[] = [`URL: ${targetUrl.toString()}`];

    if (contentType.includes('html')) {
      const signals = extractPageSignals(rawText);
      if (signals.pageTitle) parts.push(`Judul Halaman: ${signals.pageTitle}`);
      if (signals.metaDescription) parts.push(`Meta Deskripsi: ${signals.metaDescription}`);
      if (signals.bodyExcerpt) parts.push(`Cuplikan Konten Halaman: ${signals.bodyExcerpt}`);
    } else if (contentType.includes('json') || contentType.includes('text')) {
      parts.push(`Cuplikan Konten: ${rawText.slice(0, 2600)}`);
    }

    // Bonus enrichment if public GitHub repository
    if (
      targetUrl.hostname === 'github.com' ||
      targetUrl.hostname === 'www.github.com'
    ) {
      const segments = targetUrl.pathname.split('/').filter(Boolean);
      if (segments.length >= 2) {
        const owner = encodeURIComponent(segments[0]);
        const repo = encodeURIComponent(segments[1].replace(/\.git$/, ''));
        try {
          const ghRes = await fetch(`https://api.github.com/repos/${owner}/${repo}`, {
            signal: AbortSignal.timeout(4000),
            headers: {
              'User-Agent': 'ClasnetPrakerinPortal/1.0',
              Accept: 'application/vnd.github+json',
            },
          });
          if (ghRes.ok) {
            const ghData = (await ghRes.json()) as {
              description?: string;
              language?: string;
              topics?: string[];
            };
            if (ghData.description) parts.push(`Deskripsi Repo GitHub: ${ghData.description}`);
            if (ghData.language) parts.push(`Bahasa Utama: ${ghData.language}`);
            if (Array.isArray(ghData.topics) && ghData.topics.length > 0) {
              parts.push(`Topik GitHub: ${ghData.topics.slice(0, 8).join(', ')}`);
            }
          }
        } catch {
          // Non-fatal fallback
        }
      }
    }

    return {
      url: targetUrl.toString(),
      reachable: true,
      contextText: parts.join('\n'),
    };
  }

  return {
    url: targetUrl.toString(),
    reachable: false,
    contextText: `Terlalu banyak pengalihan pada tautan ${targetUrl.hostname}.`,
  };
}

interface GenerateDescriptionBody {
  title?: string;
  url?: string;
  repoUrl?: string;
  division?: string;
  workType?: 'digital' | 'non-digital';
  technologiesHint?: string;
}

const DESCRIPTION_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    summary: {
      type: 'string',
      description: 'Ringkasan singkat karya dalam 1-2 kalimat bahasa Indonesia (maksimal 240 karakter).',
    },
    problemBackground: {
      type: 'string',
      description: 'Latar belakang masalah atau kebutuhan yang dijawab karya ini (2-3 kalimat bahasa Indonesia).',
    },
    solutionOverview: {
      type: 'string',
      description: 'Penjelasan solusi, fitur utama, dan alur implementasi atau proses pengerjaan karya (2-4 kalimat bahasa Indonesia).',
    },
    suggestedTechnologies: {
      type: 'array',
      items: { type: 'string' },
      description: 'Daftar 3 sampai 6 teknologi, perangkat lunak, atau alat/bahan utama yang relevan dengan karya.',
    },
    analysisNote: {
      type: 'string',
      description: 'Catatan singkat bahasa Indonesia mengenai sumber analisis yang digunakan (misal dari tautan karya atau judul).',
    },
  },
  required: [
    'summary',
    'problemBackground',
    'solutionOverview',
    'suggestedTechnologies',
    'analysisNote',
  ],
};

function parseJsonOutput(rawText: string | undefined) {
  if (!rawText) {
    throw new Error('Model tidak mengembalikan teks respons.');
  }
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '');
  return JSON.parse(cleaned) as {
    summary: string;
    problemBackground: string;
    solutionOverview: string;
    suggestedTechnologies: string[];
    analysisNote: string;
  };
}

async function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '64kb' }));

  app.post('/api/ai/generate-description', async (req, res) => {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return res.status(503).json({
        error:
          'GEMINI_API_KEY belum dikonfigurasi pada Secrets server. Tambahkan GEMINI_API_KEY di panel Settings > Secrets AI Studio, lalu coba lagi.',
      });
    }

    const body = (req.body || {}) as GenerateDescriptionBody;
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const rawDemoUrl = typeof body.url === 'string' ? body.url.trim() : '';
    const rawRepoUrl = typeof body.repoUrl === 'string' ? body.repoUrl.trim() : '';
    const division = typeof body.division === 'string' ? body.division.trim() : 'RPL / PPLG';
    const workType = body.workType === 'non-digital' ? 'non-digital' : 'digital';
    const technologiesHint =
      typeof body.technologiesHint === 'string' ? body.technologiesHint.trim().slice(0, 200) : '';

    if (title.length < 3 || title.length > 180) {
      return res.status(400).json({
        error: 'Judul karya wajib diisi (minimal 3 karakter, maksimal 180 karakter) sebelum menggunakan bantuan AI.',
      });
    }

    const collectedContexts: string[] = [];
    const validPublicUrls: string[] = [];

    for (const candidate of [rawDemoUrl, rawRepoUrl]) {
      if (!candidate) continue;
      try {
        const fetched = await fetchSafeUrlSummary(candidate);
        validPublicUrls.push(fetched.url);
        collectedContexts.push(fetched.contextText);
      } catch (err) {
        return res.status(400).json({
          error:
            err instanceof Error
              ? err.message
              : 'Salah satu tautan karya tidak valid atau tidak dapat diverifikasi.',
        });
      }
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });

    const systemInstruction =
      'Anda adalah mentor teknis senior di Clasnet yang membantu peserta Prakerin/PKL menulis dokumentasi karya secara akurat, jujur, dan ringkas dalam Bahasa Indonesia. ' +
      'Selalu dasarkan deskripsi secara ketat pada judul karya, kategori divisi, dan isi tautan proyek jika tersedia. ' +
      'Jangan mengarang fitur yang tidak berdasar atau klaim berlebihan; tulis profesional, jelas, dan mudah dipahami penguji sekolah maupun pembimbing industri.';

    const promptLines = [
      `Judul Karya: ${title}`,
      `Divisi / Kategori: ${division}`,
      `Jenis Karya: ${workType === 'non-digital' ? 'Karya Non-Digital / Fisik' : 'Karya Digital'}`,
    ];

    if (technologiesHint) {
      promptLines.push(`Petunjuk Teknologi/Alat Awal: ${technologiesHint}`);
    }

    if (collectedContexts.length > 0) {
      promptLines.push('', 'Hasil Analisis Tautan Karya:', ...collectedContexts);
    } else {
      promptLines.push(
        '',
        'Catatan: Tidak ada tautan eksternal yang dilampirkan. Susun deskripsi yang akurat dan realistis berdasarkan judul dan divisi karya tersebut.'
      );
    }

    const userInput = promptLines.join('\n');

    try {
      let interaction;
      if (validPublicUrls.length > 0) {
        try {
          interaction = await ai.interactions.create({
            model: MODEL_NAME,
            system_instruction: systemInstruction,
            input: `${userInput}\n\nAnalisislah tautan (${validPublicUrls.join(', ')}) bila dapat diakses untuk memvalidasi isi proyek sebelum menyusun ringkasan, latar belakang masalah, solusi & implementasi, serta daftar teknologi.`,
            tools: [{ type: 'url_context' }],
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: DESCRIPTION_RESPONSE_SCHEMA,
            },
            store: false,
          });
        } catch {
          interaction = await ai.interactions.create({
            model: MODEL_NAME,
            system_instruction: systemInstruction,
            input: userInput,
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema: DESCRIPTION_RESPONSE_SCHEMA,
            },
            store: false,
          });
        }
      } else {
        interaction = await ai.interactions.create({
          model: MODEL_NAME,
          system_instruction: systemInstruction,
          input: userInput,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: DESCRIPTION_RESPONSE_SCHEMA,
          },
          store: false,
        });
      }

      const parsed = parseJsonOutput(interaction.output_text);
      return res.json({
        summary: (parsed.summary || '').trim(),
        problemBackground: (parsed.problemBackground || '').trim(),
        solutionOverview: (parsed.solutionOverview || '').trim(),
        suggestedTechnologies: Array.isArray(parsed.suggestedTechnologies)
          ? parsed.suggestedTechnologies
              .map((item) => String(item).trim())
              .filter(Boolean)
              .slice(0, 8)
          : [],
        analysisNote:
          parsed.analysisNote ||
          (validPublicUrls.length > 0
            ? `Deskripsi disusun dari analisis judul dan tautan (${validPublicUrls.join(', ')}).`
            : 'Deskripsi disusun dari judul dan kategori karya. Anda dapat menyuntingnya secara manual.'),
      });
    } catch (err) {
      console.error('Gemini description generation error:', err);
      return res.status(502).json({
        error:
          'Gagal menghasilkan deskripsi AI saat menghubungi Gemini API. Pastikan GEMINI_API_KEY valid dan aktif di Secrets, atau isi deskripsi secara manual.',
      });
    }
  });

  interface StoredRegistrationRecord {
    registrationCode: string;
    submittedAt: string;
    fullName: string;
    nisnOrNim?: string;
    gender: 'Laki-laki' | 'Perempuan';
    whatsapp: string;
    email: string;
    address?: string;
    school: string;
    major: string;
    gradeOrSemester: string;
    division: string;
    batchPeriod: string;
    startDate: string;
    endDate: string;
    participantMode: 'Individu' | 'Kelompok';
    teamMembers?: string;
    notes?: string;
    decisionStatus?: 'Menunggu' | 'Diterima' | 'Ditolak';
    reviewedAt?: string;
    reviewedBy?: string;
    adminNotes?: string;
    emailSentAt?: string;
    emailDeliveryMethod?: 'smtp' | 'mailto' | 'recorded';
    lastEmailSubject?: string;
    lastEmailBody?: string;
  }

  function docToRegistration(doc: FirestoreDocument): StoredRegistrationRecord | null {
    const f = doc.fields;
    const registrationCode = getStr(f, 'registrationCode');
    const submittedAt = getStr(f, 'submittedAt');
    const fullName = getStr(f, 'fullName');
    const email = getStr(f, 'email');
    const whatsapp = getStr(f, 'whatsapp');
    const school = getStr(f, 'school');
    const major = getStr(f, 'major');
    const gradeOrSemester = getStr(f, 'gradeOrSemester');
    const division = getStr(f, 'division');
    const batchPeriod = getStr(f, 'batchPeriod');
    const startDate = getStr(f, 'startDate');
    const endDate = getStr(f, 'endDate');
    if (
      !registrationCode ||
      !submittedAt ||
      !fullName ||
      !email ||
      !whatsapp ||
      !school ||
      !major ||
      !gradeOrSemester ||
      !division ||
      !batchPeriod ||
      !startDate ||
      !endDate
    ) {
      return null;
    }

    const genderRaw = getStr(f, 'gender');
    const modeRaw = getStr(f, 'participantMode');
    const statusRaw = getStr(f, 'decisionStatus');
    const methodRaw = getStr(f, 'emailDeliveryMethod');
    const nisnOrNim = getStr(f, 'nisnOrNim');
    const address = getStr(f, 'address');
    const teamMembers = getStr(f, 'teamMembers');
    const notes = getStr(f, 'notes');
    const reviewedAt = getStr(f, 'reviewedAt');
    const reviewedBy = getStr(f, 'reviewedBy');
    const adminNotes = getStr(f, 'adminNotes');
    const emailSentAt = getStr(f, 'emailSentAt');
    const lastEmailSubject = getStr(f, 'lastEmailSubject');
    const lastEmailBody = getStr(f, 'lastEmailBody');

    return {
      registrationCode,
      submittedAt,
      fullName,
      ...(nisnOrNim !== undefined ? { nisnOrNim } : {}),
      gender: genderRaw === 'Perempuan' ? 'Perempuan' : 'Laki-laki',
      whatsapp,
      email,
      ...(address !== undefined ? { address } : {}),
      school,
      major,
      gradeOrSemester,
      division,
      batchPeriod,
      startDate,
      endDate,
      participantMode: modeRaw === 'Kelompok' ? 'Kelompok' : 'Individu',
      ...(teamMembers !== undefined ? { teamMembers } : {}),
      ...(notes !== undefined ? { notes } : {}),
      decisionStatus:
        statusRaw === 'Diterima' || statusRaw === 'Ditolak' ? statusRaw : 'Menunggu',
      ...(reviewedAt !== undefined ? { reviewedAt } : {}),
      ...(reviewedBy !== undefined ? { reviewedBy } : {}),
      ...(adminNotes !== undefined ? { adminNotes } : {}),
      ...(emailSentAt !== undefined ? { emailSentAt } : {}),
      ...(methodRaw === 'smtp' || methodRaw === 'mailto' || methodRaw === 'recorded'
        ? { emailDeliveryMethod: methodRaw }
        : {}),
      ...(lastEmailSubject !== undefined ? { lastEmailSubject } : {}),
      ...(lastEmailBody !== undefined ? { lastEmailBody } : {}),
    };
  }

  async function readRegistrationsFromFirestore(idToken: string): Promise<StoredRegistrationRecord[]> {
    const paths = getFirestorePaths();
    if (!paths) throw new Error('Konfigurasi Firebase belum tersedia.');
    const res = await fetch(`${paths.restBase}/prakerinRegistrations?pageSize=200`, {
      headers: { Authorization: `Bearer ${idToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Firestore list registrations failed (${res.status}): ${errText}`);
    }
    const data = (await res.json()) as { documents?: FirestoreDocument[] };
    const list: StoredRegistrationRecord[] = [];
    for (const d of data.documents || []) {
      const parsed = docToRegistration(d);
      if (parsed) list.push(parsed);
    }
    list.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt));
    return list;
  }

  async function createRegistrationInFirestore(record: StoredRegistrationRecord): Promise<void> {
    const paths = getFirestorePaths();
    if (!paths) throw new Error('Konfigurasi Firebase belum tersedia.');
    const fields = toFirestoreFields({
      registrationCode: record.registrationCode,
      submittedAt: record.submittedAt,
      fullName: record.fullName,
      nisnOrNim: record.nisnOrNim,
      gender: record.gender,
      whatsapp: record.whatsapp,
      email: record.email,
      address: record.address,
      school: record.school,
      major: record.major,
      gradeOrSemester: record.gradeOrSemester,
      division: record.division,
      batchPeriod: record.batchPeriod,
      startDate: record.startDate,
      endDate: record.endDate,
      participantMode: record.participantMode,
      teamMembers: record.teamMembers,
      notes: record.notes,
      decisionStatus: 'Menunggu',
    });

    const commitRes = await fetch(`${paths.restBase}:commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: `${paths.docRoot}/prakerinRegistrations/${record.registrationCode}`,
              fields,
            },
            currentDocument: { exists: false },
            updateTransforms: [
              { fieldPath: 'createdAt', setToServerValue: 'REQUEST_TIME' },
              { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!commitRes.ok) {
      const errText = await commitRes.text();
      throw new Error(`Firestore create registration failed (${commitRes.status}): ${errText}`);
    }
  }

  async function updateRegistrationInFirestore(
    code: string,
    idToken: string,
    patch: Partial<
      Pick<
        StoredRegistrationRecord,
        | 'decisionStatus'
        | 'adminNotes'
        | 'reviewedAt'
        | 'reviewedBy'
        | 'emailSentAt'
        | 'emailDeliveryMethod'
        | 'lastEmailSubject'
        | 'lastEmailBody'
      >
    >
  ): Promise<StoredRegistrationRecord | null> {
    const paths = getFirestorePaths();
    if (!paths) throw new Error('Konfigurasi Firebase belum tersedia.');
    const docUrl = `${paths.restBase}/prakerinRegistrations/${encodeURIComponent(code)}`;

    const existingRes = await fetch(docUrl, {
      headers: { Authorization: `Bearer ${idToken}` },
      signal: AbortSignal.timeout(8000),
    });
    if (existingRes.status === 404) return null;
    if (!existingRes.ok) {
      const errText = await existingRes.text();
      throw new Error(`Firestore get registration failed (${existingRes.status}): ${errText}`);
    }
    const existingDoc = (await existingRes.json()) as FirestoreDocument;
    const existingRecord = docToRegistration(existingDoc);
    if (!existingRecord) return null;

    const patchFields = toFirestoreFields({
      decisionStatus: patch.decisionStatus,
      adminNotes: patch.adminNotes,
      reviewedAt: patch.reviewedAt,
      reviewedBy: patch.reviewedBy,
      emailSentAt: patch.emailSentAt,
      emailDeliveryMethod: patch.emailDeliveryMethod,
      lastEmailSubject: patch.lastEmailSubject,
      lastEmailBody: patch.lastEmailBody,
    });
    const fieldPaths = Object.keys(patchFields);

    const commitRes = await fetch(`${paths.restBase}:commit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: `${paths.docRoot}/prakerinRegistrations/${code}`,
              fields: patchFields,
            },
            updateMask: { fieldPaths },
            currentDocument: { exists: true },
            updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }],
          },
        ],
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!commitRes.ok) {
      const errText = await commitRes.text();
      throw new Error(`Firestore update registration failed (${commitRes.status}): ${errText}`);
    }

    return {
      ...existingRecord,
      ...patch,
    };
  }

  const ROUTE_KEYS = [
    'home',
    'karya',
    'peserta',
    'tahun',
    'infoPrakerin',
    'submit',
    'login',
    'admin',
    'other',
  ] as const;
  type RouteKey = (typeof ROUTE_KEYS)[number];

  const ROUTE_KEY_META: Record<RouteKey, { path: string; label: string }> = {
    home: { path: '/', label: 'Beranda Portal' },
    karya: { path: '/karya', label: 'Katalog Karya' },
    peserta: { path: '/peserta', label: 'Direktori Peserta PKL' },
    tahun: { path: '/tahun', label: 'Tahun Angkatan' },
    infoPrakerin: { path: '/info-prakerin', label: 'Info & Pendaftaran Prakerin' },
    submit: { path: '/submit', label: 'Upload Karya' },
    login: { path: '/login', label: 'Akun & Profil Pengguna' },
    admin: { path: '/admin', label: 'Panel Admin' },
    other: { path: '/lainnya', label: 'Halaman Lainnya' },
  };

  function resolveRouteKey(rawPath: string): RouteKey {
    const clean = rawPath.split('?')[0].split('#')[0].trim() || '/';
    if (clean === '' || clean === '/') return 'home';
    if (clean.startsWith('/karya')) return 'karya';
    if (clean.startsWith('/peserta')) return 'peserta';
    if (clean.startsWith('/tahun') || clean.startsWith('/batch')) return 'tahun';
    if (clean.startsWith('/info-prakerin')) return 'infoPrakerin';
    if (clean.startsWith('/submit')) return 'submit';
    if (clean.startsWith('/login') || clean.startsWith('/register') || clean.startsWith('/akun')) {
      return 'login';
    }
    if (clean.startsWith('/admin')) return 'admin';
    return 'other';
  }

  const dailyVisitorCache = new Map<string, Set<string>>();
  function checkAndMarkNewDailyVisitor(dateKey: string, visitorHash: string): boolean {
    if (dailyVisitorCache.size > 3) {
      for (const key of dailyVisitorCache.keys()) {
        if (key !== dateKey) dailyVisitorCache.delete(key);
      }
    }
    let set = dailyVisitorCache.get(dateKey);
    if (!set) {
      set = new Set<string>();
      dailyVisitorCache.set(dateKey, set);
    }
    if (set.has(visitorHash)) return false;
    if (set.size < 10000) set.add(visitorHash);
    return true;
  }

  const knownVisitDays = new Set<string>();

  async function tryCreateVisitDay(dateKey: string, routeKey: RouteKey): Promise<{ ok: boolean; status: number; errText: string }> {
    const paths = getFirestorePaths();
    if (!paths) return { ok: false, status: 503, errText: 'missing config' };
    const docName = `${paths.docRoot}/visitDays/${dateKey}`;
    const initFields: Record<string, string | number> = {
      dateKey,
      total: 1,
      unique: 1,
    };
    for (const k of ROUTE_KEYS) {
      initFields[k] = k === routeKey ? 1 : 0;
    }
    const createRes = await fetch(`${paths.restBase}:commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        writes: [
          {
            update: {
              name: docName,
              fields: toFirestoreFields(initFields),
            },
            currentDocument: { exists: false },
            updateTransforms: [{ fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' }],
          },
        ],
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (createRes.ok) {
      knownVisitDays.add(dateKey);
      return { ok: true, status: createRes.status, errText: '' };
    }
    return { ok: false, status: createRes.status, errText: await createRes.text() };
  }

  async function tryIncrementVisitDay(
    dateKey: string,
    routeKey: RouteKey,
    isNewVisitor: boolean
  ): Promise<{ ok: boolean; status: number; errText: string }> {
    const paths = getFirestorePaths();
    if (!paths) return { ok: false, status: 503, errText: 'missing config' };
    const docName = `${paths.docRoot}/visitDays/${dateKey}`;
    const fieldTransforms: Array<Record<string, unknown>> = [
      { fieldPath: 'total', increment: { integerValue: '1' } },
      { fieldPath: routeKey, increment: { integerValue: '1' } },
      { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
    ];
    if (isNewVisitor) {
      fieldTransforms.push({ fieldPath: 'unique', increment: { integerValue: '1' } });
    }
    const incRes = await fetch(`${paths.restBase}:commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        writes: [
          {
            transform: {
              document: docName,
              fieldTransforms,
            },
            currentDocument: { exists: true },
          },
        ],
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (incRes.ok) {
      knownVisitDays.add(dateKey);
      return { ok: true, status: incRes.status, errText: '' };
    }
    return { ok: false, status: incRes.status, errText: await incRes.text() };
  }

  async function recordVisitInFirestore(
    dateKey: string,
    routeKey: RouteKey,
    isNewVisitor: boolean
  ): Promise<void> {
    if (knownVisitDays.size > 5) {
      for (const key of knownVisitDays) {
        if (key !== dateKey) knownVisitDays.delete(key);
      }
    }

    if (!knownVisitDays.has(dateKey)) {
      const created = await tryCreateVisitDay(dateKey, routeKey);
      if (created.ok) return;
      // Document may already exist (Firestore returns 409 ALREADY_EXISTS or 403 PERMISSION_DENIED)
      const incremented = await tryIncrementVisitDay(dateKey, routeKey, isNewVisitor);
      if (incremented.ok) return;
      throw new Error(
        `Firestore visitDay upsert failed (create=${created.status}: ${created.errText}; inc=${incremented.status}: ${incremented.errText})`
      );
    }

    const incremented = await tryIncrementVisitDay(dateKey, routeKey, isNewVisitor);
    if (incremented.ok) return;

    // In case the day document was deleted externally, try creating it once
    const created = await tryCreateVisitDay(dateKey, routeKey);
    if (created.ok) return;

    throw new Error(`Firestore increment visitDay failed (${incremented.status}): ${incremented.errText}`);
  }

  app.post('/api/analytics/visit', async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const rawPath = typeof body.path === 'string' ? body.path.trim() : '/';
    if (!rawPath.startsWith('/') || rawPath.length > 160) {
      return res.status(400).json({ error: 'Path kunjungan tidak valid.' });
    }
    const routeKey = resolveRouteKey(rawPath);
    const visitorSeed =
      typeof body.visitorId === 'string' && body.visitorId.trim()
        ? body.visitorId.trim().slice(0, 80)
        : req.ip || 'anon';
    const visitorHash = crypto.createHash('sha256').update(visitorSeed).digest('hex').slice(0, 20);
    const todayKey = new Date().toISOString().slice(0, 10);
    const clientSaysNew =
      typeof body.isNewDailyVisitor === 'boolean' ? body.isNewDailyVisitor : undefined;
    const isNewVisitor =
      clientSaysNew !== undefined
        ? clientSaysNew
        : checkAndMarkNewDailyVisitor(todayKey, visitorHash);

    try {
      await recordVisitInFirestore(todayKey, routeKey, isNewVisitor);
    } catch (err) {
      console.error('Error recording visit stats to Firestore:', err);
    }

    return res.status(201).json({ ok: true });
  });

  app.get('/api/admin/stats', async (req, res) => {
    const admin = await verifyAdminBearerToken(req);
    if (!admin) {
      return res.status(403).json({ error: 'Akses ditolak. Hanya akun Admin yang diizinkan.' });
    }

    const paths = getFirestorePaths();
    if (!paths) {
      return res.status(503).json({ error: 'Konfigurasi Firebase belum tersedia.' });
    }

    try {
      const statsRes = await fetch(`${paths.restBase}/visitDays?pageSize=90`, {
        headers: { Authorization: `Bearer ${admin.idToken}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!statsRes.ok) {
        const errText = await statsRes.text();
        console.error('Firestore read visitDays failed:', statsRes.status, errText);
        return res.status(502).json({ error: 'Gagal memuat statistika kunjungan dari database.' });
      }
      const data = (await statsRes.json()) as { documents?: FirestoreDocument[] };
      const dailyMap: Record<string, number> = {};
      const routeTotals: Record<RouteKey, number> = {
        home: 0,
        karya: 0,
        peserta: 0,
        tahun: 0,
        infoPrakerin: 0,
        submit: 0,
        login: 0,
        admin: 0,
        other: 0,
      };
      let totalVisits = 0;
      let uniqueVisitors = 0;

      for (const doc of data.documents || []) {
        const f = doc.fields;
        const dateKey = getStr(f, 'dateKey');
        if (!dateKey) continue;
        const dayTotal = getInt(f, 'total');
        dailyMap[dateKey] = dayTotal;
        totalVisits += dayTotal;
        uniqueVisitors += getInt(f, 'unique');
        for (const k of ROUTE_KEYS) {
          routeTotals[k] += getInt(f, k);
        }
      }

      const today = new Date();
      const daily: { date: string; count: number }[] = [];
      for (let i = 6; i >= 0; i--) {
        const d = new Date(today);
        d.setUTCDate(today.getUTCDate() - i);
        const key = d.toISOString().slice(0, 10);
        daily.push({ date: key, count: dailyMap[key] || 0 });
      }
      const todayKey = today.toISOString().slice(0, 10);
      const topPages = ROUTE_KEYS.map((k) => ({
        path: ROUTE_KEY_META[k].path,
        label: ROUTE_KEY_META[k].label,
        count: routeTotals[k],
      }))
        .filter((item) => item.count > 0)
        .sort((a, b) => b.count - a.count)
        .slice(0, 8);

      return res.json({
        totalVisits,
        uniqueVisitors,
        todayVisits: dailyMap[todayKey] || 0,
        daily,
        topPages,
      });
    } catch (err) {
      console.error('Error fetching admin stats from Firestore:', err);
      return res.status(500).json({ error: 'Gagal membaca statistik kunjungan dari database.' });
    }
  });

  app.post('/api/prakerin/register', async (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const str = (val: unknown, max: number) =>
      typeof val === 'string' ? val.trim().slice(0, max) : '';

    const fullName = str(body.fullName, 120);
    const nisnOrNim = str(body.nisnOrNim, 40);
    const gender = body.gender === 'Perempuan' ? 'Perempuan' : 'Laki-laki';
    const whatsapp = str(body.whatsapp, 24);
    const email = str(body.email, 160);
    const address = str(body.address, 300);
    const school = str(body.school, 140);
    const major = str(body.major, 120);
    const gradeOrSemester = str(body.gradeOrSemester, 60);
    const allowedDivisions = [
      'TKJ / TJKT',
      'RPL / PPLG',
      'Elektro / TEI / Mekatronika',
      'Multimedia / Animasi / Broadcast',
      'Teknik Informatika / Sistem Informasi',
    ];
    const division = allowedDivisions.includes(String(body.division))
      ? String(body.division)
      : 'TKJ / TJKT';
    const rawBatch = str(body.batchPeriod, 40);
    const batchMatch = rawBatch.match(/^(20\d{2})/);
    const batchPeriod = batchMatch ? batchMatch[1] : String(new Date().getFullYear());
    const startDate = str(body.startDate, 20);
    const endDate = str(body.endDate, 20);
    const participantMode = body.participantMode === 'Kelompok' ? 'Kelompok' : 'Individu';
    const teamMembers = participantMode === 'Kelompok' ? str(body.teamMembers, 400) : '';
    const notes = str(body.notes, 1000);

    if (fullName.length < 2) {
      return res.status(400).json({ error: 'Nama lengkap peserta wajib diisi.' });
    }
    if (whatsapp.replace(/[^\d+]/g, '').length < 9) {
      return res.status(400).json({ error: 'Nomor WhatsApp aktif tidak valid.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Alamat email tidak valid.' });
    }
    if (school.length < 2 || major.length < 2 || gradeOrSemester.length < 1) {
      return res.status(400).json({
        error: 'Nama sekolah/kampus, jurusan, dan kelas/semester wajib dilengkapi.',
      });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      return res.status(400).json({ error: 'Format tanggal mulai/selesai tidak valid.' });
    }
    if (endDate < startDate) {
      return res.status(400).json({
        error: 'Tanggal selesai tidak boleh lebih awal dari tanggal mulai.',
      });
    }

    const registrationCode = `REG-CLN-${new Date().getFullYear().toString().slice(-2)}${crypto
      .randomBytes(3)
      .toString('hex')
      .toUpperCase()}`;

    const registration: StoredRegistrationRecord = {
      registrationCode,
      submittedAt: new Date().toISOString(),
      fullName,
      ...(nisnOrNim ? { nisnOrNim } : {}),
      gender,
      whatsapp,
      email,
      ...(address ? { address } : {}),
      school,
      major,
      gradeOrSemester,
      division,
      batchPeriod,
      startDate,
      endDate,
      participantMode,
      ...(teamMembers ? { teamMembers } : {}),
      ...(notes ? { notes } : {}),
      decisionStatus: 'Menunggu',
    };

    try {
      await createRegistrationInFirestore(registration);
    } catch (err) {
      console.error('Error persisting prakerin registration to Firestore:', err);
      return res.status(500).json({
        error: 'Gagal menyimpan formulir pendaftaran ke database. Silakan coba lagi.',
      });
    }

    return res.status(201).json({ registration });
  });

  app.get('/api/admin/registrations', async (req, res) => {
    const admin = await verifyAdminBearerToken(req);
    if (!admin) {
      return res.status(403).json({ error: 'Akses ditolak. Hanya akun Admin yang diizinkan.' });
    }
    try {
      const registrations = await readRegistrationsFromFirestore(admin.idToken);
      return res.json({ registrations });
    } catch (err) {
      console.error('Error listing registrations from Firestore:', err);
      return res.status(502).json({ error: 'Gagal memuat daftar pendaftar dari database.' });
    }
  });

  app.patch('/api/admin/registrations/:code', async (req, res) => {
    const admin = await verifyAdminBearerToken(req);
    if (!admin) {
      return res.status(403).json({ error: 'Akses ditolak. Hanya akun Admin yang diizinkan.' });
    }
    const code = String(req.params.code || '').trim();
    if (!/^[A-Za-z0-9_-]{3,40}$/.test(code)) {
      return res.status(400).json({ error: 'Kode registrasi tidak valid.' });
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const decisionStatus = body.decisionStatus;
    if (
      decisionStatus !== 'Menunggu' &&
      decisionStatus !== 'Diterima' &&
      decisionStatus !== 'Ditolak'
    ) {
      return res.status(400).json({ error: 'Status keputusan tidak valid.' });
    }
    const adminNotes =
      typeof body.adminNotes === 'string' ? body.adminNotes.trim().slice(0, 1000) : undefined;

    try {
      const updated = await updateRegistrationInFirestore(code, admin.idToken, {
        decisionStatus,
        ...(adminNotes !== undefined ? { adminNotes } : {}),
        reviewedAt: new Date().toISOString(),
        reviewedBy: admin.email,
      });

      if (!updated) {
        return res.status(404).json({ error: 'Data pendaftar tidak ditemukan.' });
      }

      return res.json({ registration: updated });
    } catch (err) {
      console.error('Error updating registration in Firestore:', err);
      return res.status(502).json({ error: 'Gagal memperbarui status pendaftar di database.' });
    }
  });

  app.post('/api/admin/send-decision-email', async (req, res) => {
    const admin = await verifyAdminBearerToken(req);
    if (!admin) {
      return res.status(403).json({ error: 'Akses ditolak. Hanya akun Admin yang diizinkan.' });
    }

    const body = (req.body || {}) as Record<string, unknown>;
    const registrationCode =
      typeof body.registrationCode === 'string' ? body.registrationCode.trim() : '';
    const decisionStatus = body.decisionStatus;
    const recipientEmail =
      typeof body.recipientEmail === 'string' ? body.recipientEmail.trim().slice(0, 160) : '';
    const subject = typeof body.subject === 'string' ? body.subject.trim().slice(0, 240) : '';
    const emailBody = typeof body.body === 'string' ? body.body.trim().slice(0, 10000) : '';
    const adminNotes =
      typeof body.adminNotes === 'string' ? body.adminNotes.trim().slice(0, 1000) : undefined;

    if (!/^[A-Za-z0-9_-]{3,40}$/.test(registrationCode)) {
      return res.status(400).json({ error: 'Kode registrasi tidak valid.' });
    }
    if (decisionStatus !== 'Diterima' && decisionStatus !== 'Ditolak') {
      return res.status(400).json({ error: 'Keputusan harus Diterima atau Ditolak.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipientEmail)) {
      return res.status(400).json({ error: 'Alamat email pendaftar tidak valid.' });
    }
    if (subject.length < 3 || emailBody.length < 10) {
      return res.status(400).json({ error: 'Subjek dan isi surat tidak boleh kosong.' });
    }

    const smtpHost = process.env.SMTP_HOST?.trim();
    const smtpUser = process.env.SMTP_USER?.trim();
    const smtpPass = process.env.SMTP_PASS?.trim();
    const smtpPort = Number(process.env.SMTP_PORT || 587);
    const smtpFrom = process.env.SMTP_FROM?.trim() || smtpUser || 'cv.clasnet@gmail.com';
    const smtpConfigured = Boolean(smtpHost && smtpUser && smtpPass);

    let emailDeliveryMethod: 'smtp' | 'mailto' = 'mailto';
    if (smtpConfigured) {
      try {
        const transporter = nodemailer.createTransport({
          host: smtpHost,
          port: Number.isFinite(smtpPort) ? smtpPort : 587,
          secure: smtpPort === 465,
          auth: {
            user: smtpUser,
            pass: smtpPass,
          },
        });
        await transporter.sendMail({
          from: smtpFrom,
          to: recipientEmail,
          subject,
          text: emailBody,
        });
        emailDeliveryMethod = 'smtp';
      } catch (err) {
        console.error('SMTP email send failed:', err);
        return res.status(502).json({
          error:
            'Gagal mengirim email melalui server SMTP. Periksa konfigurasi SMTP pada Secrets atau gunakan pengiriman via aplikasi email (mailto).',
        });
      }
    }

    try {
      const nowIso = new Date().toISOString();
      const updatedRegistration = await updateRegistrationInFirestore(
        registrationCode,
        admin.idToken,
        {
          decisionStatus,
          ...(adminNotes !== undefined ? { adminNotes } : {}),
          reviewedAt: nowIso,
          reviewedBy: admin.email,
          emailSentAt: nowIso,
          emailDeliveryMethod,
          lastEmailSubject: subject,
          lastEmailBody: emailBody,
        }
      );

      return res.json({
        registration: updatedRegistration,
        emailDeliveryMethod,
        smtpConfigured,
      });
    } catch (err) {
      console.error('Error updating registration email metadata in Firestore:', err);
      return res.status(502).json({
        error: 'Surat diproses tetapi gagal menyimpan riwayat ke database.',
      });
    }
  });

  app.all('/api/*', (_req, res) => {
    return res.status(404).json({ error: 'Endpoint API tidak ditemukan.' });
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Portal Prakerin Clasnet server listening on http://0.0.0.0:${PORT}`);
  });
}

createApp();
