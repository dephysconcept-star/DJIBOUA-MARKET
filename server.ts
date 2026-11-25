import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import {
  BOOTSTRAPPED_ADMIN_EMAIL,
  isDecodedAdmin,
  optionalAuth,
  requireAdmin,
  requireAuth,
  type AuthRequest,
} from './src/middleware/auth.ts';
import { createSessionToken } from './src/lib/session-token.ts';
import {
  SasPayApiError,
  confirmSasPayOtp,
  createSasPayCheckoutSession,
  createSasPaySoftpay,
  formatSasPayAmount,
  getSasPayCountries,
  getSasPayKeyMode,
  getSasPayMyRates,
  isSasPayConfigured,
  isSasPayWebhookConfigured,
  retrySasPayPayment,
  verifySasPayPayment,
  verifySasPayWebhookSignature,
  getSasPayCheckoutSessionStatus,
} from './src/lib/saspay.ts';
import {
  deliverPublicationPaymentOnce,
  findSasPayRecordByExternalId,
  getSasPayRecordById,
  upsertSasPayRecord,
} from './src/db/publication-payments.ts';
import { PUBLICATION_PLANS } from './src/types/index.ts';
import {
  addNeighborhoodRecord,
  clearNotificationsRecord,
  createAdminLogRecord,
  createListingRecord,
  createNotificationRecord,
  createReportRecord,
  createTransactionRecord,
  deleteListingRecord,
  ensureUserRecord,
  getBootstrapData,
  getListingById,
  getUserByUid,
  incrementListingMetric,
  loginWithCredentialsRecord,
  markNotificationReadRecord,
  registerWithCredentialsRecord,
  seedInitialDatabase,
  toggleFavoriteRecord,
  updateAdminPasswordRecord,
  updateListingMetaEntry,
  updateListingRecord,
  updateReportStatusRecord,
  updateSettingsRecord,
  updateTransactionStatusRecord,
  updateUserProfileRecord,
  updateUserStatusRecord,
  upsertCityRecord,
  upsertRegisteredUser,
  verifyAdminCredentialsRecord,
} from './src/db/repository.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const clampStr = (val: unknown, max: number): string => {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, max);
};

const safeId = (raw: string): string => {
  const cleaned = raw.replace(/[^a-zA-Z0-9_\-]/g, '_');
  return cleaned.slice(0, 128) || `id_${Date.now()}`;
};

let cachedSasPayRates: { fetchedAt: number; data: unknown } | null = null;

function resolveAppUrl(req: express.Request): string {
  const envUrl = process.env.APP_URL?.trim();
  if (envUrl && /^https?:\/\//i.test(envUrl) && !envUrl.includes('MY_APP_URL')) {
    return envUrl.replace(/\/+$/, '');
  }
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (host) {
    return `${String(proto).split(',')[0].trim()}://${String(host).split(',')[0].trim()}`;
  }
  return '';
}

function splitFullName(fullName: string): { firstName: string; lastName: string } {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: 'Client', lastName: 'DJIBOUA' };
  if (parts.length === 1) return { firstName: parts[0], lastName: 'DJIBOUA' };
  return {
    firstName: parts[0],
    lastName: parts.slice(1).join(' '),
  };
}

async function processSasPayWebhookEvent(event: string, data: Record<string, unknown>) {
  if (event === 'webhook.test') {
    console.info('SasPay webhook.test verified successfully.');
    return;
  }

  const metadata =
    data.metadata && typeof data.metadata === 'object'
      ? (data.metadata as Record<string, unknown>)
      : {};
  const metaRecordId = metadata.recordId ? String(metadata.recordId) : '';
  const externalPaymentId = data.id ? String(data.id) : '';
  const externalSessionId = data.checkout_session_id ? String(data.checkout_session_id) : '';

  let record = metaRecordId ? await getSasPayRecordById(metaRecordId) : null;
  if (!record && externalPaymentId) {
    record = await findSasPayRecordByExternalId(externalPaymentId);
  }
  if (!record && externalSessionId) {
    record = await findSasPayRecordByExternalId(externalSessionId);
  }
  if (!record) return;

  if (event === 'transaction.success') {
    const paymentIdToVerify = externalPaymentId || record.saspayPaymentId || '';
    let charged = data.charged ? String(data.charged) : record.charged || record.amountDecimal;
    let netAmount = data.net_amount
      ? String(data.net_amount)
      : record.netAmount || record.amountDecimal;
    let currency = data.currency ? String(data.currency) : record.currency;
    let verifiedStatus = 'SUCCESS';

    if (paymentIdToVerify && isSasPayConfigured()) {
      try {
        const verified = await verifySasPayPayment(paymentIdToVerify);
        verifiedStatus = String(verified.status || '').toUpperCase();
        if (verified.charged) charged = String(verified.charged);
        if (verified.net_amount) netAmount = String(verified.net_amount);
        if (verified.currency) currency = String(verified.currency);
      } catch (err) {
        console.error('Webhook fallback verify error:', err);
      }
    }

    if (verifiedStatus === 'SUCCESS') {
      await deliverPublicationPaymentOnce({
        recordId: record.recordId,
        saspayPaymentId: paymentIdToVerify || record.saspayPaymentId,
        charged,
        netAmount,
        currency,
      });
    }
    return;
  }

  if (event === 'transaction.failed' || event === 'transaction.cancelled') {
    if (!record.delivered) {
      record.status = event === 'transaction.cancelled' ? 'CANCELLED' : 'FAILED';
      record.updatedAt = new Date().toISOString();
      await upsertSasPayRecord(record);
      await updateListingMetaEntry(record.listingId, {
        publicationPaymentStatus: 'failed',
      });
    }
  }
}

async function startServer() {
  const app = express();

  // =========================================================================
  // SasPay Webhook (MUST receive exact raw Buffer BEFORE express.json())
  // =========================================================================
  app.post(
    '/api/webhooks/saspay',
    express.raw({ type: 'application/json', limit: '1mb' }),
    (req, res) => {
      const signature = req.header('X-Webhook-Signature');
      const timestamp = req.header('X-Webhook-Timestamp');
      const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');

      if (!verifySasPayWebhookSignature(rawBody, signature, timestamp)) {
        return res.status(401).json({ error: 'Invalid SasPay webhook signature or timestamp' });
      }

      let payload: { event?: string; data?: Record<string, unknown> } = {};
      try {
        payload = JSON.parse(rawBody.toString('utf8')) as {
          event?: string;
          data?: Record<string, unknown>;
        };
      } catch {
        return res.status(400).json({ error: 'Invalid JSON payload' });
      }

      const eventName = String(payload.event || req.header('X-Webhook-Event') || '');
      const eventData =
        payload.data && typeof payload.data === 'object' ? payload.data : {};

      // Respond quickly with 2xx and handle delivery idempotently in background
      res.status(200).json({ ok: true });

      void processSasPayWebhookEvent(eventName, eventData).catch((err) => {
        console.error('Error processing SasPay webhook event:', err);
      });
    }
  );

  app.use(express.json({ limit: '5mb' }));

  // =========================================================================
  // Bootstrap (Public catalog + Authenticated user/admin hydration)
  // =========================================================================
  app.get('/api/bootstrap', optionalAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user?.uid;
      const isAdmin = isDecodedAdmin(req.user, req.adminAuthorized);
      const data = await getBootstrapData(uid, isAdmin);
      res.json(data);
    } catch (error) {
      const err = error as Error;
      console.error('Failed to load bootstrap data:', err);
      res.status(500).json({ error: err.message || 'Database query failed' });
    }
  });

  // =========================================================================
  // Credential Authentication (Identifier + Password) & Admin Portal Auth
  // =========================================================================
  app.post('/api/auth/register', async (req, res) => {
    try {
      const body = req.body || {};
      const identifier = clampStr(body.identifier || body.email || body.phone, 120);
      const password = typeof body.password === 'string' ? body.password : '';
      const cleanName = clampStr(body.name, 120);
      const cleanPhone = clampStr(body.phone, 40);
      const cleanCity = clampStr(body.city || 'Divo', 80);
      const cleanNeighborhood = clampStr(body.neighborhood || 'Plateau', 120);

      if (identifier.length < 3) {
        return res.status(400).json({
          error: "Veuillez choisir un identifiant valide (email, téléphone ou pseudo d'au moins 3 caractères).",
        });
      }
      if (password.length < 6 || password.length > 128) {
        return res.status(400).json({
          error: 'Le mot de passe doit contenir au moins 6 caractères.',
        });
      }
      if (cleanName.length < 2) {
        return res.status(400).json({ error: 'Veuillez saisir votre nom complet.' });
      }
      if (cleanPhone.replace(/\D/g, '').length < 8) {
        return res.status(400).json({ error: 'Veuillez saisir un numéro de téléphone valide.' });
      }

      const role = body.role === 'buyer' ? 'buyer' : 'seller';
      const avatarUrl = clampStr(
        body.avatarUrl ||
          'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=300&q=80',
        60000
      );

      const user = await registerWithCredentialsRecord({
        identifier,
        password,
        name: cleanName,
        businessName: clampStr(body.businessName, 140) || undefined,
        email: clampStr(body.email, 160) || undefined,
        phone: cleanPhone,
        whatsapp: clampStr(body.whatsapp || cleanPhone, 40),
        role,
        city: cleanCity,
        neighborhood: cleanNeighborhood,
        avatarUrl,
      });

      await createNotificationRecord({
        id: safeId(`notif_${Date.now()}_${Math.floor(Math.random() * 1000)}`),
        userId: user.id,
        title: 'Compte activé sur DJIBOUA MARKET',
        message: `Bienvenue ${cleanName} ! Votre compte a été créé avec votre identifiant.`,
        type: 'system',
        read: false,
      });

      const token = createSessionToken({
        uid: user.id,
        email: user.email,
        name: user.name,
        isAdmin: false,
      });

      res.status(201).json({ token, user });
    } catch (error) {
      const err = error as Error;
      const msg = err.message || 'Erreur lors de la création du compte';
      const status = msg.includes('existe déjà') ? 409 : 400;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      const body = req.body || {};
      const identifier = clampStr(body.identifier, 120);
      const password = typeof body.password === 'string' ? body.password : '';
      if (!identifier || !password) {
        return res.status(400).json({ error: 'Veuillez saisir votre identifiant et votre mot de passe.' });
      }

      const user = await loginWithCredentialsRecord(identifier, password);
      const token = createSessionToken({
        uid: user.id,
        email: user.email,
        name: user.name,
        isAdmin: user.role === 'admin',
      });
      res.json({ token, user });
    } catch (error) {
      const err = error as Error;
      const msg = err.message || 'Identifiant ou mot de passe incorrect.';
      const status = msg.includes('suspendu') ? 403 : 401;
      res.status(status).json({ error: msg });
    }
  });

  app.post('/api/admin/login', async (req, res) => {
    try {
      const body = req.body || {};
      const login = clampStr(body.login, 120);
      const password = typeof body.password === 'string' ? body.password : '';
      if (!login || !password) {
        return res.status(400).json({ error: 'Identifiant et mot de passe requis.' });
      }
      const valid = await verifyAdminCredentialsRecord(login, password);
      if (!valid) {
        return res.status(401).json({ error: 'Identifiant ou mot de passe administrateur incorrect.' });
      }

      const token = createSessionToken({
        uid: 'admin_lokoda',
        email: BOOTSTRAPPED_ADMIN_EMAIL,
        name: 'Administrateur DJIBOUA',
        isAdmin: true,
      });
      res.json({ ok: true, token });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Admin authentication failed' });
    }
  });

  app.post('/api/admin/password', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const oldPassword = typeof req.body?.oldPassword === 'string' ? req.body.oldPassword : '';
      const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
      if (newPassword.length < 8) {
        return res
          .status(400)
          .json({ error: 'Le nouveau mot de passe doit comporter au moins 8 caractères.' });
      }
      const ok = await updateAdminPasswordRecord(oldPassword, newPassword);
      if (!ok) {
        return res.status(400).json({ error: "L'ancien mot de passe fourni est incorrect." });
      }
      await createAdminLogRecord({
        action: 'Mot de passe administrateur mis à jour',
        targetType: 'setting',
        targetId: 'admin_lokoda',
        adminId: req.user?.uid,
      });
      res.json({ ok: true });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to update admin password' });
    }
  });

  // =========================================================================
  // Users & Auth Profile
  // =========================================================================
  app.get('/api/users/me', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const profile = await getUserByUid(uid);
      res.json({ profile });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to fetch profile' });
    }
  });

  app.post('/api/users/register', requireAuth, async (req: AuthRequest, res) => {
    try {
      const fbUser = req.user!;
      const body = req.body || {};
      const role = body.role === 'buyer' ? 'buyer' : 'seller';
      const cleanName = clampStr(body.name || fbUser.name || 'Membre DJIBOUA MARKET', 120);
      const cleanBusiness = clampStr(body.businessName, 140);
      const cleanCity = clampStr(body.city || 'Divo', 80);
      const cleanNeighborhood = clampStr(body.neighborhood || 'Plateau', 120);
      const cleanPhone = clampStr(body.phone, 40);
      const cleanWhatsapp = clampStr(body.whatsapp || body.phone, 40);
      const avatarUrl = clampStr(
        body.avatarUrl ||
          fbUser.picture ||
          'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=300&q=80',
        60000
      );

      const user = await upsertRegisteredUser({
        uid: fbUser.uid,
        name: cleanName,
        businessName: cleanBusiness || undefined,
        email: clampStr(fbUser.email || `${fbUser.uid}@djibouamarket.ci`, 160),
        phone: cleanPhone,
        whatsapp: cleanWhatsapp,
        role,
        city: cleanCity,
        neighborhood: cleanNeighborhood,
        avatarUrl,
      });

      await createNotificationRecord({
        id: safeId(`notif_${Date.now()}_${Math.floor(Math.random() * 1000)}`),
        userId: fbUser.uid,
        title: 'Compte activé sur DJIBOUA MARKET',
        message: `Bienvenue ${cleanName} ! Votre espace personnel est prêt.`,
        type: 'system',
        read: false,
      });

      res.json({ user });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to register user' });
    }
  });

  app.patch('/api/users/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const targetId = req.params.id;
      const requester = req.user!;
      if (requester.uid !== targetId && !isDecodedAdmin(requester, req.adminAuthorized)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const body = req.body || {};
      const updated = await updateUserProfileRecord(targetId, {
        name: body.name !== undefined ? clampStr(body.name, 120) : undefined,
        businessName:
          body.businessName !== undefined ? clampStr(body.businessName, 140) : undefined,
        city: body.city !== undefined ? clampStr(body.city, 80) : undefined,
        neighborhood:
          body.neighborhood !== undefined ? clampStr(body.neighborhood, 120) : undefined,
        avatarUrl: body.avatarUrl !== undefined ? clampStr(body.avatarUrl, 60000) : undefined,
        bio: body.bio !== undefined ? clampStr(body.bio, 500) : undefined,
        phone: body.phone !== undefined ? clampStr(body.phone, 40) : undefined,
        whatsapp: body.whatsapp !== undefined ? clampStr(body.whatsapp, 40) : undefined,
        email: body.email !== undefined ? clampStr(body.email, 160) : undefined,
      });
      res.json({ user: updated });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to update profile' });
    }
  });

  app.patch('/api/admin/users/:id/status', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const targetId = req.params.id;
      const status = req.body?.status;
      if (!['active', 'suspended', 'blocked'].includes(status)) {
        return res.status(400).json({ error: 'Statut utilisateur invalide' });
      }
      await updateUserStatusRecord(targetId, status);
      await createAdminLogRecord({
        action: 'Statut utilisateur modifié',
        targetType: 'user',
        targetId,
        adminId: req.user?.uid,
        details: `Nouveau statut: ${status}`,
      });
      res.json({ ok: true });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to update user status' });
    }
  });

  // =========================================================================
  // Listings CRUD & Moderation
  // =========================================================================
  app.post('/api/listings', requireAuth, async (req: AuthRequest, res) => {
    try {
      const fbUser = req.user!;
      const body = req.body || {};
      await ensureUserRecord(
        fbUser.uid,
        fbUser.email || `${fbUser.uid}@djibouamarket.ci`,
        clampStr(body.sellerName || fbUser.name || 'Vendeur', 120)
      );

      const bootstrap = await getBootstrapData(undefined, false);
      const autoApprove = bootstrap.settings.autoApproveListings;
      const initialStatus = autoApprove ? 'approved' : 'pending';
      const listingId = safeId(`lst_${Date.now()}_${Math.floor(Math.random() * 1000)}`);
      const photos = Array.isArray(body.photos)
        ? body.photos.slice(0, 5).map((p: unknown) => String(p).slice(0, 150000))
        : [];

      const created = await createListingRecord({
        id: listingId,
        title: clampStr(body.title, 180),
        price: Math.max(0, Number(body.price || 0)),
        description: clampStr(body.description, 4000),
        categoryId: safeId(String(body.categoryId || '1')),
        condition: body.condition === 'occasion' ? 'occasion' : 'neuf',
        status: initialStatus,
        photos,
        sellerId: fbUser.uid,
        sellerName: clampStr(body.sellerName || fbUser.name || 'Vendeur', 120),
        sellerBusinessName: body.sellerBusinessName
          ? clampStr(body.sellerBusinessName, 140)
          : null,
        sellerPhone: clampStr(body.sellerPhone, 40),
        sellerWhatsApp: clampStr(body.sellerWhatsApp || body.sellerPhone, 40),
        sellerAvatar: body.sellerAvatar ? clampStr(body.sellerAvatar, 60000) : null,
        sellerRating: typeof body.sellerRating === 'number' ? body.sellerRating : 5.0,
        sellerVerified: typeof body.sellerVerified === 'boolean' ? body.sellerVerified : true,
        city: clampStr(body.city, 80),
        neighborhood: clampStr(body.neighborhood, 120),
        addressDetails: body.addressDetails ? clampStr(body.addressDetails, 300) : null,
        viewsCount: 0,
        callClicksCount: 0,
        whatsappClicksCount: 0,
      });

      await createNotificationRecord({
        id: safeId(`notif_${Date.now()}_${Math.floor(Math.random() * 1000)}`),
        userId: fbUser.uid,
        title: autoApprove ? 'Annonce publiée avec succès !' : 'Annonce soumise pour vérification',
        message: autoApprove
          ? `Votre annonce "${created.title}" est maintenant en ligne.`
          : `Votre annonce "${created.title}" est en cours d'examen par l'administrateur.`,
        type: autoApprove ? 'approval' : 'system',
        read: false,
      });

      res.status(201).json({ listing: created });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to create listing' });
    }
  });

  app.patch('/api/listings/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = req.params.id;
      const existing = await getListingById(id);
      if (!existing) {
        return res.status(404).json({ error: 'Annonce introuvable' });
      }
      const isAdmin = isDecodedAdmin(req.user, req.adminAuthorized);
      if (existing.sellerId !== req.user!.uid && !isAdmin) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const body = req.body || {};
      const updates: Record<string, unknown> = {};
      if (body.title !== undefined) updates.title = clampStr(body.title, 180);
      if (body.price !== undefined) updates.price = Math.max(0, Number(body.price));
      if (body.description !== undefined) updates.description = clampStr(body.description, 4000);
      if (body.categoryId !== undefined) updates.categoryId = safeId(String(body.categoryId));
      if (body.condition !== undefined) updates.condition = body.condition;
      if (Array.isArray(body.photos)) {
        updates.photos = body.photos.slice(0, 5).map((p: unknown) => String(p).slice(0, 150000));
      }
      if (body.city !== undefined) updates.city = clampStr(body.city, 80);
      if (body.neighborhood !== undefined) updates.neighborhood = clampStr(body.neighborhood, 120);
      if (body.addressDetails !== undefined)
        updates.addressDetails = clampStr(body.addressDetails, 300);
      if (body.sellerName !== undefined) updates.sellerName = clampStr(body.sellerName, 120);
      if (body.sellerBusinessName !== undefined)
        updates.sellerBusinessName = clampStr(body.sellerBusinessName, 140);
      if (body.sellerPhone !== undefined) updates.sellerPhone = clampStr(body.sellerPhone, 40);
      if (body.sellerWhatsApp !== undefined)
        updates.sellerWhatsApp = clampStr(body.sellerWhatsApp, 40);

      if (isAdmin) {
        if (body.isPriority !== undefined) {
          updates.isPriority = Boolean(body.isPriority);
        }
        if (body.durationDays !== undefined) {
          if (body.durationDays === null || body.durationDays === '' || body.durationDays === 0) {
            updates.durationDays = null;
            updates.expiresAt = null;
          } else {
            const days = Number(body.durationDays);
            if (![7, 14, 21, 30].includes(days)) {
              return res.status(400).json({
                error: 'Durée invalide. Choisissez 7, 14, 21 ou 30 jours (ou illimitée).',
              });
            }
            updates.durationDays = days;
            updates.expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
          }
        }
      }

      if (body.paymentReceiptUrl !== undefined) {
        const rawUrl = typeof body.paymentReceiptUrl === 'string' ? body.paymentReceiptUrl.trim() : '';
        if (
          rawUrl &&
          !rawUrl.startsWith('data:') &&
          !rawUrl.startsWith('https://') &&
          !rawUrl.startsWith('http://')
        ) {
          return res.status(400).json({ error: 'Format de reçu de paiement invalide.' });
        }
        updates.paymentReceiptUrl = rawUrl ? rawUrl.slice(0, 350000) : null;
        updates.paymentReceiptName = body.paymentReceiptName
          ? clampStr(body.paymentReceiptName, 160)
          : null;
        updates.paymentReceiptSentAt = rawUrl ? new Date() : null;
      }

      const updated = await updateListingRecord(id, updates);
      if (isAdmin) {
        await createAdminLogRecord({
          action: "Mise à jour d'annonce",
          targetType: 'listing',
          targetId: id,
          adminId: req.user?.uid,
          details: `Champs: ${Object.keys(updates).join(', ')}`,
        });
      }
      res.json({ listing: updated });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to update listing' });
    }
  });

  app.delete('/api/listings/:id', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = req.params.id;
      const existing = await getListingById(id);
      if (!existing) {
        return res.status(404).json({ error: 'Annonce introuvable' });
      }
      const isAdmin = isDecodedAdmin(req.user, req.adminAuthorized);
      if (existing.sellerId !== req.user!.uid && !isAdmin) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      await deleteListingRecord(id);
      if (isAdmin) {
        await createAdminLogRecord({
          action: "Suppression d'annonce",
          targetType: 'listing',
          targetId: id,
          adminId: req.user?.uid,
          details: `Titre supprimé: ${existing.title}`,
        });
      }
      res.json({ ok: true });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to delete listing' });
    }
  });

  app.post('/api/listings/:id/receipt', requireAuth, async (req: AuthRequest, res) => {
    try {
      const id = req.params.id;
      const existing = await getListingById(id);
      if (!existing) {
        return res.status(404).json({ error: 'Annonce introuvable' });
      }
      const isAdmin = isDecodedAdmin(req.user, req.adminAuthorized);
      if (existing.sellerId !== req.user!.uid && !isAdmin) {
        return res.status(403).json({ error: 'Forbidden' });
      }

      const body = req.body || {};
      const rawUrl = typeof body.receiptUrl === 'string' ? body.receiptUrl.trim() : '';
      if (
        !rawUrl ||
        (!rawUrl.startsWith('data:') &&
          !rawUrl.startsWith('https://') &&
          !rawUrl.startsWith('http://'))
      ) {
        return res.status(400).json({
          error: 'Veuillez joindre une capture photo ou un fichier valide du reçu de paiement.',
        });
      }
      if (rawUrl.length > 350000) {
        return res.status(400).json({
          error: 'Le fichier est trop volumineux. Veuillez choisir une image ou un PDF plus léger (max 250 Ko).',
        });
      }

      const receiptName = clampStr(body.receiptName || 'recu_paiement', 160);
      const updated = await updateListingRecord(id, {
        paymentReceiptUrl: rawUrl,
        paymentReceiptName: receiptName,
        paymentReceiptSentAt: new Date(),
      });

      await createAdminLogRecord({
        action: 'Reçu de paiement vendeur envoyé',
        targetType: 'listing',
        targetId: id,
        adminId: req.user?.uid,
        details: `Annonce "${existing.title}" • Fichier: ${receiptName}`,
      });

      res.json({ listing: updated });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to upload payment receipt' });
    }
  });

  app.post('/api/listings/:id/approve', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = req.params.id;
      const existing = await getListingById(id);
      if (!existing) {
        return res.status(404).json({ error: 'Annonce introuvable' });
      }

      const body = req.body || {};
      const approveUpdates: Record<string, unknown> = {
        status: 'approved',
        rejectionReason: null,
      };

      if (body.durationDays !== undefined) {
        if (body.durationDays === null || body.durationDays === '' || body.durationDays === 0) {
          approveUpdates.durationDays = null;
          approveUpdates.expiresAt = null;
        } else {
          const days = Number(body.durationDays);
          if (![7, 14, 21, 30].includes(days)) {
            return res.status(400).json({ error: 'Durée invalide.' });
          }
          approveUpdates.durationDays = days;
          approveUpdates.expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
        }
      } else if (existing.durationDays && [7, 14, 21, 30].includes(existing.durationDays)) {
        approveUpdates.durationDays = existing.durationDays;
        approveUpdates.expiresAt = new Date(
          Date.now() + existing.durationDays * 24 * 60 * 60 * 1000
        );
      } else if (
        existing.publicationPlanDays &&
        [7, 14, 21, 30].includes(existing.publicationPlanDays)
      ) {
        approveUpdates.durationDays = existing.publicationPlanDays;
        approveUpdates.expiresAt = new Date(
          Date.now() + existing.publicationPlanDays * 24 * 60 * 60 * 1000
        );
      }

      if (body.isPriority !== undefined) {
        approveUpdates.isPriority = Boolean(body.isPriority);
      }

      const updated = await updateListingRecord(id, approveUpdates);
      if (!updated) {
        return res.status(404).json({ error: 'Annonce introuvable' });
      }
      await createNotificationRecord({
        id: safeId(`notif_${Date.now()}_${Math.floor(Math.random() * 1000)}`),
        userId: updated.sellerId,
        title: 'Annonce Approuvée !',
        message: `Félicitations, votre annonce "${updated.title}" a été validée et est visible à ${updated.city}.`,
        type: 'approval',
        read: false,
      });
      await createAdminLogRecord({
        action: "Approbation d'annonce",
        targetType: 'listing',
        targetId: id,
        adminId: req.user?.uid,
        details: `Annonce approuvée: ${updated.title}`,
      });
      res.json({ listing: updated });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to approve listing' });
    }
  });

  app.post('/api/listings/:id/reject', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = req.params.id;
      const reason = clampStr(req.body?.reason || 'Non conforme', 500);
      const updated = await updateListingRecord(id, {
        status: 'rejected',
        rejectionReason: reason,
      });
      if (!updated) {
        return res.status(404).json({ error: 'Annonce introuvable' });
      }
      await createNotificationRecord({
        id: safeId(`notif_${Date.now()}_${Math.floor(Math.random() * 1000)}`),
        userId: updated.sellerId,
        title: 'Annonce Non Approuvée',
        message: `Votre annonce "${updated.title}" n'a pas été validée. Motif : ${reason}`,
        type: 'rejection',
        read: false,
      });
      await createAdminLogRecord({
        action: "Refus d'annonce",
        targetType: 'listing',
        targetId: id,
        adminId: req.user?.uid,
        details: `Motif: ${reason}`,
      });
      res.json({ listing: updated });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to reject listing' });
    }
  });

  app.post('/api/listings/:id/suspend', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = req.params.id;
      const reason = clampStr(req.body?.reason || 'Suspendue par administration', 500);
      const updated = await updateListingRecord(id, {
        status: 'suspended',
        rejectionReason: reason,
      });
      await createAdminLogRecord({
        action: "Suspension d'annonce",
        targetType: 'listing',
        targetId: id,
        adminId: req.user?.uid,
        details: `Motif: ${reason}`,
      });
      res.json({ listing: updated });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to suspend listing' });
    }
  });

  app.post('/api/listings/:id/metrics', async (req, res) => {
    try {
      const metric = req.body?.metric;
      if (!['view', 'call', 'whatsapp'].includes(metric)) {
        return res.status(400).json({ error: 'Métrique invalide' });
      }
      await incrementListingMetric(req.params.id, metric);
      res.json({ ok: true });
    } catch {
      res.status(200).json({ ok: false });
    }
  });

  // =========================================================================
  // Favorites
  // =========================================================================
  app.post('/api/favorites/toggle', requireAuth, async (req: AuthRequest, res) => {
    try {
      const fbUser = req.user!;
      const listingId = safeId(String(req.body?.listingId || ''));
      await ensureUserRecord(
        fbUser.uid,
        fbUser.email || `${fbUser.uid}@djibouamarket.ci`,
        clampStr(fbUser.name || 'Client', 120)
      );
      const added = await toggleFavoriteRecord(fbUser.uid, listingId);
      res.json({ added });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to toggle favorite' });
    }
  });

  // =========================================================================
  // SasPay Publication Payments (Client Pay -> Verify -> Admin Validation)
  // =========================================================================
  app.get('/api/saspay/config', requireAuth, async (req, res) => {
    const configured = isSasPayConfigured();
    let rates: unknown = null;
    if (configured) {
      const now = Date.now();
      if (cachedSasPayRates && now - cachedSasPayRates.fetchedAt < 60000) {
        rates = cachedSasPayRates.data;
      } else {
        try {
          rates = await getSasPayMyRates();
          cachedSasPayRates = { fetchedAt: now, data: rates };
        } catch {
          rates = cachedSasPayRates?.data ?? null;
        }
      }
    }

    res.json({
      configured,
      keyMode: getSasPayKeyMode(),
      webhookConfigured: isSasPayWebhookConfigured(),
      appUrlConfigured: Boolean(resolveAppUrl(req)),
      plans: PUBLICATION_PLANS,
      rates,
    });
  });

  app.get('/api/admin/saspay/health', requireAdmin, async (req, res) => {
    const configured = isSasPayConfigured();
    const webhookConfigured = isSasPayWebhookConfigured();
    const appUrl = resolveAppUrl(req);
    let countriesOk = false;
    let ratesOk = false;
    let ratesError: string | null = null;
    let countriesCount = 0;

    try {
      const countries = await getSasPayCountries();
      countriesOk = true;
      if (Array.isArray(countries)) {
        countriesCount = countries.length;
      } else if (countries && typeof countries === 'object' && 'results' in countries) {
        const results = (countries as { results?: unknown }).results;
        if (Array.isArray(results)) countriesCount = results.length;
      }
    } catch (err) {
      ratesError = err instanceof Error ? err.message : 'Erreur /countries/';
    }

    if (configured) {
      try {
        await getSasPayMyRates();
        ratesOk = true;
      } catch (err) {
        ratesError = err instanceof Error ? err.message : 'Erreur /pricing/my-rates/';
      }
    }

    res.json({
      configured,
      keyMode: getSasPayKeyMode(),
      webhookConfigured,
      appUrl,
      countriesOk,
      countriesCount,
      ratesOk,
      ratesError,
    });
  });

  app.post('/api/listings/:id/pay', requireAuth, async (req: AuthRequest, res) => {
    try {
      const listingId = req.params.id;
      const existing = await getListingById(listingId);
      if (!existing) {
        return res.status(404).json({ error: 'Annonce introuvable.' });
      }
      const isAdmin = isDecodedAdmin(req.user, req.adminAuthorized);
      if (existing.sellerId !== req.user!.uid && !isAdmin) {
        return res.status(403).json({ error: 'Vous ne pouvez payer que vos propres annonces.' });
      }
      if (existing.publicationPaymentStatus === 'paid') {
        return res.status(409).json({
          error: "Cette publication est déjà payée et transmise à l'administrateur.",
        });
      }

      if (!isSasPayConfigured()) {
        return res.status(503).json({
          error:
            "Le paiement en ligne SasPay n'est pas encore configuré (variable SASPAY_API_KEY manquante sur le serveur). Vous pouvez utiliser le dépôt de reçu ou contacter l'administrateur.",
        });
      }

      const body = req.body || {};
      const planDays = Number(body.planDays || 7);
      const selectedPlan = PUBLICATION_PLANS.find((p) => p.days === planDays);
      if (!selectedPlan) {
        return res.status(400).json({ error: 'Formule de publication invalide.' });
      }

      const flow: 'checkout' | 'softpay' = body.flow === 'softpay' ? 'softpay' : 'checkout';
      const amountDecimal = formatSasPayAmount(selectedPlan.amount);
      const currency = 'XOF';
      const country = clampStr(body.country || 'CI', 4).toUpperCase() || 'CI';
      const recordId = safeId(
        `pubpay_${Date.now()}_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`
      );
      const idempotencyKey = crypto.randomUUID();
      const nowIso = new Date().toISOString();

      const customerName = clampStr(
        body.customerName || existing.sellerName || req.user?.name || 'Client DJIBOUA',
        120
      );
      const customerEmail = clampStr(
        body.customerEmail ||
          (req.user?.email && !req.user.email.endsWith('@djibouamarket.ci')
            ? req.user.email
            : '') ||
          'client@djibouamarket.ci',
        160
      );
      const rawPhone = clampStr(body.customerPhone || existing.sellerPhone || '', 40);
      const normalizedDigits = rawPhone.replace(/[^\d]/g, '');
      const customerPhone = normalizedDigits.startsWith('225')
        ? `+${normalizedDigits}`
        : normalizedDigits
          ? `+225${normalizedDigits}`
          : '';

      const description = `Publication DJIBOUA MARKET (${selectedPlan.label}) - ${existing.title}`.slice(
        0,
        140
      );

      if (flow === 'softpay') {
        const network = clampStr(body.network, 40);
        if (!network) {
          return res.status(400).json({ error: 'Veuillez sélectionner un réseau Mobile Money.' });
        }
        if (!customerPhone || customerPhone.replace(/\D/g, '').length < 10) {
          return res.status(400).json({
            error: 'Veuillez saisir un numéro de téléphone Mobile Money valide (ex: +22507...).',
          });
        }

        const { firstName, lastName } = splitFullName(customerName);
        const otp = clampStr(body.otp, 20);
        const softpayRes = await createSasPaySoftpay(
          {
            amount: amountDecimal,
            currency,
            country,
            network,
            description,
            customer: {
              email: customerEmail,
              first_name: firstName,
              last_name: lastName,
              phone: customerPhone,
            },
            ...(otp ? { otp } : {}),
            metadata: {
              recordId,
              listingId: existing.id,
              sellerId: existing.sellerId,
              planDays: selectedPlan.days,
            },
          },
          idempotencyKey
        );

        const record = await upsertSasPayRecord({
          recordId,
          listingId: existing.id,
          sellerId: existing.sellerId,
          flow: 'softpay',
          planDays: selectedPlan.days,
          amountInt: selectedPlan.amount,
          amountDecimal,
          currency,
          network,
          saspayPaymentId: softpayRes.id,
          saspaySessionId: null,
          idempotencyKey,
          checkoutUrl: softpayRes.checkout_url || null,
          status:
            String(softpayRes.status || 'PENDING').toUpperCase() === 'SUCCESS'
              ? 'SUCCESS'
              : 'PENDING',
          charged: softpayRes.charged || null,
          netAmount: softpayRes.net_amount || null,
          delivered: false,
          createdAt: nowIso,
          updatedAt: nowIso,
          paidAt: null,
        });

        await updateListingMetaEntry(existing.id, {
          publicationPaymentStatus: 'pending',
          publicationPaymentProvider: 'saspay',
          publicationPaymentMethod: network,
          publicationPlanDays: selectedPlan.days,
          publicationAmount: selectedPlan.amount,
          publicationPaymentId: softpayRes.id,
        });

        return res.status(201).json({
          paymentRecord: record,
          checkoutUrl: softpayRes.checkout_url || null,
          saspayStatus: softpayRes.status || 'PENDING',
          otpRequired: Boolean(softpayRes.otp_required),
        });
      }

      // Hosted Checkout Session flow
      const baseUrl = resolveAppUrl(req);
      const returnUrl = baseUrl
        ? `${baseUrl}/?saspay_payment=${encodeURIComponent(recordId)}&listing=${encodeURIComponent(existing.id)}`
        : undefined;

      const sessionRes = await createSasPayCheckoutSession({
        amount: amountDecimal,
        currency,
        description,
        country,
        customer_email: customerEmail,
        customer_name: customerName,
        ...(customerPhone ? { customer_phone: customerPhone } : {}),
        ...(returnUrl ? { return_url: returnUrl } : {}),
        metadata: {
          recordId,
          listingId: existing.id,
          sellerId: existing.sellerId,
          planDays: selectedPlan.days,
        },
      });

      const record = await upsertSasPayRecord({
        recordId,
        listingId: existing.id,
        sellerId: existing.sellerId,
        flow: 'checkout',
        planDays: selectedPlan.days,
        amountInt: selectedPlan.amount,
        amountDecimal,
        currency,
        network: 'saspay_checkout',
        saspayPaymentId: null,
        saspaySessionId: sessionRes.id,
        idempotencyKey,
        checkoutUrl: sessionRes.checkout_url,
        status: 'PENDING',
        charged: sessionRes.charged || null,
        netAmount: sessionRes.net_amount || null,
        delivered: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        paidAt: null,
      });

      await updateListingMetaEntry(existing.id, {
        publicationPaymentStatus: 'pending',
        publicationPaymentProvider: 'saspay',
        publicationPaymentMethod: 'saspay_checkout',
        publicationPlanDays: selectedPlan.days,
        publicationAmount: selectedPlan.amount,
        publicationPaymentId: sessionRes.id,
      });

      return res.status(201).json({
        paymentRecord: record,
        checkoutUrl: sessionRes.checkout_url,
        saspayStatus: sessionRes.status || 'PENDING',
        otpRequired: false,
      });
    } catch (error) {
      if (error instanceof SasPayApiError) {
        return res.status(error.status).json({ error: error.message, code: error.code });
      }
      const err = error as Error;
      return res.status(500).json({ error: err.message || 'Erreur lors de l’initialisation SasPay.' });
    }
  });

  app.post(
    '/api/saspay/payments/:recordId/confirm-otp',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const record = await getSasPayRecordById(req.params.recordId);
        if (!record) {
          return res.status(404).json({ error: 'Paiement introuvable.' });
        }
        const isAdmin = isDecodedAdmin(req.user, req.adminAuthorized);
        if (record.sellerId !== req.user!.uid && !isAdmin) {
          return res.status(403).json({ error: 'Forbidden' });
        }
        if (!record.saspayPaymentId) {
          return res.status(400).json({ error: 'Identifiant de paiement SasPay absent.' });
        }
        const otp = clampStr(req.body?.otp, 20);
        if (!otp) {
          return res.status(400).json({ error: 'Veuillez saisir le code OTP.' });
        }

        const otpRes = await confirmSasPayOtp(record.saspayPaymentId, otp);
        const normalized = String(otpRes.status || 'PENDING').toUpperCase();
        if (normalized === 'SUCCESS') {
          const delivered = await deliverPublicationPaymentOnce({
            recordId: record.recordId,
            saspayPaymentId: record.saspayPaymentId,
            charged: otpRes.charged || record.charged,
            netAmount: otpRes.net_amount || record.netAmount,
            currency: otpRes.currency || record.currency,
          });
          return res.json({
            status: 'SUCCESS',
            delivered: true,
            listing: delivered.listing,
          });
        }

        return res.json({ status: normalized, delivered: false });
      } catch (error) {
        if (error instanceof SasPayApiError) {
          return res.status(error.status).json({ error: error.message, code: error.code });
        }
        const err = error as Error;
        return res.status(500).json({ error: err.message || 'Erreur confirmation OTP SasPay.' });
      }
    }
  );

  app.post(
    '/api/saspay/payments/:recordId/retry',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        const record = await getSasPayRecordById(req.params.recordId);
        if (!record) {
          return res.status(404).json({ error: 'Paiement introuvable.' });
        }
        const isAdmin = isDecodedAdmin(req.user, req.adminAuthorized);
        if (record.sellerId !== req.user!.uid && !isAdmin) {
          return res.status(403).json({ error: 'Forbidden' });
        }
        if (record.delivered || record.status === 'SUCCESS') {
          return res.status(409).json({ error: 'Ce paiement a déjà été validé.' });
        }
        if (!record.saspayPaymentId) {
          return res.status(400).json({
            error: 'La relance directe est réservée aux paiements Softpay. Veuillez démarrer une nouvelle session.',
          });
        }

        const retryRes = await retrySasPayPayment(record.saspayPaymentId, record.idempotencyKey);
        record.status = 'PENDING';
        record.checkoutUrl = retryRes.checkout_url || record.checkoutUrl;
        record.updatedAt = new Date().toISOString();
        await upsertSasPayRecord(record);
        await updateListingMetaEntry(record.listingId, {
          publicationPaymentStatus: 'pending',
        });

        return res.json({
          paymentRecord: record,
          checkoutUrl: retryRes.checkout_url || null,
          saspayStatus: retryRes.status || 'PENDING',
        });
      } catch (error) {
        if (error instanceof SasPayApiError) {
          return res.status(error.status).json({ error: error.message, code: error.code });
        }
        const err = error as Error;
        return res.status(500).json({ error: err.message || 'Erreur lors du nouvel essai SasPay.' });
      }
    }
  );

  app.get(
    '/api/saspay/payments/:recordId/verify',
    requireAuth,
    async (req: AuthRequest, res) => {
      try {
        let record = await getSasPayRecordById(req.params.recordId);
        if (!record) {
          record = await findSasPayRecordByExternalId(req.params.recordId);
        }
        if (!record) {
          return res.status(404).json({ error: 'Paiement introuvable.' });
        }
        const isAdmin = isDecodedAdmin(req.user, req.adminAuthorized);
        if (record.sellerId !== req.user!.uid && !isAdmin) {
          return res.status(403).json({ error: 'Forbidden' });
        }

        if (record.delivered && record.status === 'SUCCESS') {
          const listing = await getListingById(record.listingId);
          return res.json({
            recordId: record.recordId,
            checkoutUrl: record.checkoutUrl || null,
            flow: record.flow,
            status: 'SUCCESS',
            delivered: true,
            listing,
            charged: record.charged || record.amountDecimal,
            netAmount: record.netAmount || record.amountDecimal,
            currency: record.currency,
          });
        }

        if (!isSasPayConfigured()) {
          return res.status(503).json({ error: 'SasPay non configuré côté serveur.' });
        }

        let normalizedStatus = 'PENDING';
        let paymentId = record.saspayPaymentId || null;
        let charged = record.charged || null;
        let netAmount = record.netAmount || null;
        let currency = record.currency;

        if (record.flow === 'checkout' && record.saspaySessionId) {
          const sessionStatus = await getSasPayCheckoutSessionStatus(record.saspaySessionId);
          normalizedStatus = String(sessionStatus.status || 'PENDING').toUpperCase();
          if (sessionStatus.payment_id) {
            paymentId = String(sessionStatus.payment_id);
          }
          if (sessionStatus.charged) charged = String(sessionStatus.charged);
          if (sessionStatus.net_amount) netAmount = String(sessionStatus.net_amount);
          if (sessionStatus.currency) currency = String(sessionStatus.currency);

          if (paymentId) {
            const verified = await verifySasPayPayment(paymentId);
            normalizedStatus = String(verified.status || normalizedStatus).toUpperCase();
            if (verified.charged) charged = String(verified.charged);
            if (verified.net_amount) netAmount = String(verified.net_amount);
            if (verified.currency) currency = String(verified.currency);
          }
        } else if (record.saspayPaymentId) {
          const verified = await verifySasPayPayment(record.saspayPaymentId);
          normalizedStatus = String(verified.status || 'PENDING').toUpperCase();
          if (verified.charged) charged = String(verified.charged);
          if (verified.net_amount) netAmount = String(verified.net_amount);
          if (verified.currency) currency = String(verified.currency);
        }

        if (normalizedStatus === 'SUCCESS') {
          const delivered = await deliverPublicationPaymentOnce({
            recordId: record.recordId,
            saspayPaymentId: paymentId,
            charged,
            netAmount,
            currency,
          });
          return res.json({
            recordId: record.recordId,
            checkoutUrl: record.checkoutUrl || null,
            flow: record.flow,
            status: 'SUCCESS',
            delivered: true,
            listing: delivered.listing,
            charged: charged || record.amountDecimal,
            netAmount: netAmount || record.amountDecimal,
            currency,
          });
        }

        if (normalizedStatus === 'FAILED' || normalizedStatus === 'CANCELLED') {
          record.status = normalizedStatus === 'CANCELLED' ? 'CANCELLED' : 'FAILED';
          record.saspayPaymentId = paymentId;
          record.updatedAt = new Date().toISOString();
          await upsertSasPayRecord(record);
          await updateListingMetaEntry(record.listingId, {
            publicationPaymentStatus: 'failed',
          });
          const listing = await getListingById(record.listingId);
          return res.json({
            recordId: record.recordId,
            checkoutUrl: record.checkoutUrl || null,
            flow: record.flow,
            status: record.status,
            delivered: false,
            listing,
          });
        }

        if (paymentId && paymentId !== record.saspayPaymentId) {
          record.saspayPaymentId = paymentId;
          record.updatedAt = new Date().toISOString();
          await upsertSasPayRecord(record);
        }

        const listing = await getListingById(record.listingId);
        return res.json({
          recordId: record.recordId,
          checkoutUrl: record.checkoutUrl || null,
          flow: record.flow,
          status: 'PENDING',
          delivered: false,
          listing,
        });
      } catch (error) {
        if (error instanceof SasPayApiError) {
          return res.status(error.status).json({ error: error.message, code: error.code });
        }
        const err = error as Error;
        return res.status(500).json({ error: err.message || 'Erreur lors de la vérification du paiement.' });
      }
    }
  );

  // =========================================================================
  // Transactions & Reports
  // =========================================================================
  app.post('/api/transactions', requireAuth, async (req: AuthRequest, res) => {
    try {
      const fbUser = req.user!;
      const body = req.body || {};
      const randomNum = Math.floor(1000 + Math.random() * 9000);
      const ref = `LOK-${new Date().getFullYear()}-${randomNum}`;
      const trxId = safeId(`trx_${Date.now()}_${randomNum}`);

      await ensureUserRecord(
        fbUser.uid,
        fbUser.email || `${fbUser.uid}@djibouamarket.ci`,
        clampStr(body.buyerName || fbUser.name || 'Client', 120)
      );

      const created = await createTransactionRecord({
        id: trxId,
        reference: ref,
        listingId: safeId(String(body.listingId || '')),
        listingTitle: clampStr(body.listingTitle, 180),
        listingPhoto: clampStr(body.listingPhoto, 150000),
        amount: Math.max(0, Number(body.amount || 0)),
        deliveryFee: Math.max(0, Number(body.deliveryFee || 0)),
        totalAmount: Math.max(0, Number(body.totalAmount || 0)),
        buyerId: fbUser.uid,
        buyerName: clampStr(body.buyerName, 120),
        buyerPhone: clampStr(body.buyerPhone, 40),
        buyerWhatsApp: clampStr(body.buyerWhatsApp || body.buyerPhone, 40) || null,
        buyerEmail: clampStr(body.buyerEmail || fbUser.email || '', 160) || null,
        buyerCity: clampStr(body.buyerCity, 80),
        buyerNeighborhood: clampStr(body.buyerNeighborhood, 120),
        sellerId: safeId(String(body.sellerId || '')),
        sellerName: clampStr(body.sellerName, 120),
        sellerPhone: clampStr(body.sellerPhone, 40),
        sellerCity: clampStr(body.sellerCity, 80),
        method: clampStr(body.method || 'wave', 40),
        status: 'paid',
        deliveryOption: body.deliveryOption === 'lokoda_express' ? 'lokoda_express' : 'direct',
        paidAt: new Date(),
      });

      await createNotificationRecord({
        id: safeId(`notif_${Date.now()}_${Math.floor(Math.random() * 1000)}`),
        userId: fbUser.uid,
        title: 'Paiement Confirmé !',
        message: `Votre commande #${ref} pour "${created.listingTitle}" a été enregistrée avec succès.`,
        type: 'transaction',
        read: false,
      });

      res.status(201).json({ transaction: created });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to create transaction' });
    }
  });

  app.patch('/api/admin/transactions/:id/status', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = req.params.id;
      const status = req.body?.status;
      if (!['initiated', 'pending', 'paid', 'failed', 'refunded'].includes(status)) {
        return res.status(400).json({ error: 'Statut de transaction invalide' });
      }
      await updateTransactionStatusRecord(id, status);
      await createAdminLogRecord({
        action: 'Statut de transaction modifié',
        targetType: 'payment',
        targetId: id,
        adminId: req.user?.uid,
        details: `Nouveau statut: ${status}`,
      });
      res.json({ ok: true });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to update transaction status' });
    }
  });

  app.post('/api/reports', requireAuth, async (req: AuthRequest, res) => {
    try {
      const fbUser = req.user!;
      const body = req.body || {};
      const reportId = safeId(`rep_${Date.now()}_${Math.floor(Math.random() * 1000)}`);
      const created = await createReportRecord({
        id: reportId,
        listingId: safeId(String(body.listingId || '')),
        listingTitle: clampStr(body.listingTitle, 180),
        sellerName: clampStr(body.sellerName, 120),
        reporterId: fbUser.uid,
        reason: clampStr(body.reason || 'arnaque', 60),
        comment: clampStr(body.comment, 1500),
        reporterContact: body.reporterContact ? clampStr(body.reporterContact, 120) : null,
        status: 'pending',
      });
      res.status(201).json({ report: created });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to create report' });
    }
  });

  app.patch('/api/admin/reports/:id/status', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const id = req.params.id;
      const status = req.body?.status;
      if (!['pending', 'reviewed', 'action_taken', 'dismissed'].includes(status)) {
        return res.status(400).json({ error: 'Statut de signalement invalide' });
      }
      await updateReportStatusRecord(id, status);
      await createAdminLogRecord({
        action: 'Signalement traité',
        targetType: 'listing',
        targetId: id,
        adminId: req.user?.uid,
        details: `Statut: ${status}`,
      });
      res.json({ ok: true });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to update report status' });
    }
  });

  // =========================================================================
  // Notifications
  // =========================================================================
  app.post('/api/notifications', requireAuth, async (req: AuthRequest, res) => {
    try {
      const fbUser = req.user!;
      const body = req.body || {};
      const targetUserId = body.userId || fbUser.uid;
      if (targetUserId !== fbUser.uid && !isDecodedAdmin(fbUser, req.adminAuthorized)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      const created = await createNotificationRecord({
        id: safeId(`notif_${Date.now()}_${Math.floor(Math.random() * 1000)}`),
        userId: safeId(String(targetUserId)),
        title: clampStr(body.title, 150),
        message: clampStr(body.message, 600),
        type: clampStr(body.type || 'system', 40),
        read: false,
      });
      res.status(201).json({ notification: created });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to create notification' });
    }
  });

  app.patch('/api/notifications/:id/read', requireAuth, async (req: AuthRequest, res) => {
    try {
      await markNotificationReadRecord(
        req.params.id,
        req.user!.uid,
        isDecodedAdmin(req.user, req.adminAuthorized)
      );
      res.json({ ok: true });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to mark notification read' });
    }
  });

  app.delete('/api/notifications', requireAuth, async (req: AuthRequest, res) => {
    try {
      await clearNotificationsRecord(req.user!.uid);
      res.json({ ok: true });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to clear notifications' });
    }
  });

  // =========================================================================
  // Settings, Cities & Seed (Admin)
  // =========================================================================
  app.put('/api/admin/settings', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const body = req.body || {};
      const validThemes = new Set(['royal', 'gold', 'emerald', 'crimson']);
      const promoBanners = Array.isArray(body.promoBanners)
        ? body.promoBanners
            .slice(0, 12)
            .map((raw: Record<string, unknown>, idx: number) => ({
              id: safeId(String(raw?.id || `pub_${Date.now()}_${idx}`)),
              badge: clampStr(raw?.badge, 40) || undefined,
              title: clampStr(raw?.title, 180),
              subtitle: clampStr(raw?.subtitle, 260) || undefined,
              ctaLabel: clampStr(raw?.ctaLabel, 40) || undefined,
              ctaUrl: clampStr(raw?.ctaUrl, 400) || undefined,
              imageUrl: clampStr(raw?.imageUrl, 150000) || undefined,
              theme: (validThemes.has(String(raw?.theme)) ? String(raw?.theme) : 'royal') as
                | 'royal'
                | 'gold'
                | 'emerald'
                | 'crimson',
              active: Boolean(raw?.active ?? true),
            }))
            .filter((slide: { title: string }) => slide.title.length > 0)
        : undefined;

      const updated = await updateSettingsRecord({
        siteName: body.siteName !== undefined ? clampStr(body.siteName, 100) : undefined,
        tagline: body.tagline !== undefined ? clampStr(body.tagline, 250) : undefined,
        symbol: body.symbol !== undefined ? clampStr(body.symbol, 50) : undefined,
        contactPhone:
          body.contactPhone !== undefined ? clampStr(body.contactPhone, 40) : undefined,
        contactWhatsApp:
          body.contactWhatsApp !== undefined ? clampStr(body.contactWhatsApp, 40) : undefined,
        contactEmail:
          body.contactEmail !== undefined ? clampStr(body.contactEmail, 120) : undefined,
        autoApproveListings:
          body.autoApproveListings !== undefined ? Boolean(body.autoApproveListings) : undefined,
        deliveryMode: body.deliveryMode,
        commissionRate:
          body.commissionRate !== undefined ? Number(body.commissionRate) : undefined,
        minListingPrice:
          body.minListingPrice !== undefined ? Number(body.minListingPrice) : undefined,
        maxPhotosPerListing:
          body.maxPhotosPerListing !== undefined ? Number(body.maxPhotosPerListing) : undefined,
        promoBanners,
      });
      await createAdminLogRecord({
        action: 'Paramètres modifiés',
        targetType: 'setting',
        targetId: 'general',
        adminId: req.user?.uid,
        details: `Mise à jour: ${Object.keys(body).join(', ')}`,
      });
      res.json({ settings: updated });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to update settings' });
    }
  });

  app.post('/api/admin/cities', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const body = req.body || {};
      const cid = safeId(String(body.id || ''));
      const saved = await upsertCityRecord({
        id: cid,
        name: clampStr(body.name, 80),
        region: clampStr(body.region, 100),
        neighborhoods: Array.isArray(body.neighborhoods)
          ? body.neighborhoods.slice(0, 100).map((n: unknown) => clampStr(n, 120))
          : [],
        active: Boolean(body.active ?? true),
      });
      await createAdminLogRecord({
        action: 'Nouvelle ville ajoutée',
        targetType: 'city',
        targetId: cid,
        adminId: req.user?.uid,
        details: `Nom: ${saved.name} (${saved.region})`,
      });
      res.status(201).json({ city: saved });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to add city' });
    }
  });

  app.post(
    '/api/admin/cities/:cityId/neighborhoods',
    requireAdmin,
    async (req: AuthRequest, res) => {
      try {
        const cleanNeighborhood = clampStr(req.body?.neighborhood, 120);
        if (!cleanNeighborhood) {
          return res.status(400).json({ error: 'Quartier requis' });
        }
        const updated = await addNeighborhoodRecord(req.params.cityId, cleanNeighborhood);
        if (!updated) {
          return res.status(404).json({ error: 'Ville introuvable' });
        }
        await createAdminLogRecord({
          action: 'Quartier/Village ajouté',
          targetType: 'city',
          targetId: updated.id,
          adminId: req.user?.uid,
          details: `Quartier: ${cleanNeighborhood}`,
        });
        res.json({ city: updated });
      } catch (error) {
        const err = error as Error;
        res.status(500).json({ error: err.message || 'Failed to add neighborhood' });
      }
    }
  );

  app.post('/api/admin/seed', requireAdmin, async (req: AuthRequest, res) => {
    try {
      const force = Boolean(req.body?.force);
      await seedInitialDatabase(force, req.user?.uid);
      res.json({ ok: true });
    } catch (error) {
      const err = error as Error;
      res.status(500).json({ error: err.message || 'Failed to seed database' });
    }
  });

  const httpServer = http.createServer(app);

  // =========================================================================
  // Vite Dev Middleware or Static Production Build
  // =========================================================================
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: { server: httpServer },
        watch: null,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const PORT = 3000;
  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
