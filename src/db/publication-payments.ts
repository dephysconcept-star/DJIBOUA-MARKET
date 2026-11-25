import {
  createAdminLogRecord,
  createNotificationRecord,
  createTransactionRecord,
  findTransactionByReference,
  getListingById,
  getSasPayPaymentsVault,
  saveSasPayPaymentsVault,
  updateListingMetaEntry,
  updateListingRecord,
  type SasPayPaymentRecord,
} from './repository.ts';
import type { Listing } from '../types/index.ts';

const deliveryLocks = new Map<string, Promise<{ listing: Listing | null; alreadyDelivered: boolean }>>();

export async function getSasPayRecordById(
  recordId: string
): Promise<SasPayPaymentRecord | null> {
  const vault = await getSasPayPaymentsVault();
  return vault[recordId] || null;
}

export async function findSasPayRecordByExternalId(
  externalId: string
): Promise<SasPayPaymentRecord | null> {
  if (!externalId) return null;
  const vault = await getSasPayPaymentsVault();
  for (const rec of Object.values(vault)) {
    if (rec.saspayPaymentId === externalId || rec.saspaySessionId === externalId) {
      return rec;
    }
  }
  return null;
}

export async function upsertSasPayRecord(record: SasPayPaymentRecord): Promise<SasPayPaymentRecord> {
  const vault = await getSasPayPaymentsVault();
  vault[record.recordId] = record;
  await saveSasPayPaymentsVault(vault);
  return record;
}

/**
 * Idempotent delivery executed ONLY when SasPay confirms status === 'SUCCESS'.
 * Uses both an in-process lock, vault `delivered` flag, and unique `transactions.reference`
 * check in DB so concurrent webhook + polling calls can never deliver twice.
 */
export async function deliverPublicationPaymentOnce(params: {
  recordId: string;
  saspayPaymentId?: string | null;
  charged?: string | null;
  netAmount?: string | null;
  currency?: string | null;
}): Promise<{ listing: Listing | null; alreadyDelivered: boolean }> {
  const existingLock = deliveryLocks.get(params.recordId);
  if (existingLock) {
    return existingLock;
  }

  const run = (async () => {
    const vault = await getSasPayPaymentsVault();
    const record = vault[params.recordId];
    if (!record) {
      return { listing: null, alreadyDelivered: false };
    }

    if (record.delivered) {
      const listing = await getListingById(record.listingId);
      return { listing, alreadyDelivered: true };
    }

    const effectiveSasPayId = params.saspayPaymentId || record.saspayPaymentId || record.saspaySessionId || record.recordId;
    const reference = `SASPAY-${String(effectiveSasPayId).slice(0, 48)}`;

    // Database-level idempotency check by unique transaction reference
    const existingTrx = await findTransactionByReference(reference);
    if (existingTrx) {
      record.status = 'SUCCESS';
      record.delivered = true;
      record.saspayPaymentId = effectiveSasPayId;
      record.charged = params.charged ?? record.charged ?? record.amountDecimal;
      record.netAmount = params.netAmount ?? record.netAmount ?? record.amountDecimal;
      record.paidAt = record.paidAt || new Date().toISOString();
      record.updatedAt = new Date().toISOString();
      vault[record.recordId] = record;
      await saveSasPayPaymentsVault(vault);

      const listing = await getListingById(record.listingId);
      return { listing, alreadyDelivered: true };
    }

    const listing = await getListingById(record.listingId);
    if (!listing) {
      return { listing: null, alreadyDelivered: false };
    }

    const nowIso = new Date().toISOString();
    const chargedStr = params.charged || record.charged || record.amountDecimal;
    const netStr = params.netAmount || record.netAmount || record.amountDecimal;
    const chargedNumeric = Math.max(0, Math.round(Number(chargedStr) || record.amountInt));

    record.status = 'SUCCESS';
    record.delivered = true;
    record.saspayPaymentId = effectiveSasPayId;
    record.charged = chargedStr;
    record.netAmount = netStr;
    record.paidAt = nowIso;
    record.updatedAt = nowIso;
    vault[record.recordId] = record;
    await saveSasPayPaymentsVault(vault);

    // Update listing metadata so seller & admin see confirmed SasPay payment
    await updateListingMetaEntry(listing.id, {
      publicationPaymentStatus: 'paid',
      publicationPaymentRef: reference,
      publicationPaymentId: effectiveSasPayId,
      publicationPaymentProvider: 'saspay',
      publicationPaymentMethod: record.network || record.flow,
      publicationPlanDays: record.planDays,
      publicationAmount: record.amountInt,
      publicationChargedAmount: chargedStr,
      publicationNetAmount: netStr,
      publicationPaidAt: nowIso,
      durationDays: listing.durationDays ?? record.planDays,
    });

    // If listing was rejected before payment, move back to 'pending' for admin validation
    if (listing.status === 'rejected' || listing.status === 'suspended') {
      await updateListingRecord(listing.id, {
        status: 'pending',
        rejectionReason: null,
      });
    }

    // Record financial transaction once (reference is unique in DB)
    try {
      await createTransactionRecord({
        id: `trx_pub_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
        reference,
        listingId: listing.id,
        listingTitle: `[Publication ${record.planDays}j] ${listing.title}`.slice(0, 180),
        listingPhoto: listing.photos[0] || '',
        amount: record.amountInt,
        deliveryFee: Math.max(0, chargedNumeric - record.amountInt),
        totalAmount: chargedNumeric,
        buyerId: listing.sellerId,
        buyerName: listing.sellerName,
        buyerPhone: listing.sellerPhone,
        buyerWhatsApp: listing.sellerWhatsApp,
        buyerEmail: null,
        buyerCity: listing.city,
        buyerNeighborhood: listing.neighborhood,
        sellerId: 'admin_lokoda',
        sellerName: 'DJIBOUA MARKET (Validation Publication)',
        sellerPhone: '+225 0777733284',
        sellerCity: 'Divo',
        method: 'saspay',
        status: 'paid',
        deliveryOption: 'direct',
        paidAt: new Date(nowIso),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (!msg.includes('duplicate') && !msg.includes('unique')) {
        throw err;
      }
    }

    // Notify seller and administrator
    await Promise.all([
      createNotificationRecord({
        id: `notif_pub_seller_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
        userId: listing.sellerId,
        title: 'Paiement publication confirmé !',
        message: `Votre paiement SasPay (${chargedStr} ${record.currency}) pour "${listing.title}" est confirmé. Votre annonce a été transmise à l'administrateur pour validation.`,
        type: 'transaction',
        read: false,
      }),
      createNotificationRecord({
        id: `notif_pub_admin_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
        userId: 'admin_lokoda',
        title: 'Publication payée à valider',
        message: `${listing.sellerName} a payé ${chargedStr} ${record.currency} (Net: ${netStr} ${record.currency}) via SasPay pour "${listing.title}" (Formule ${record.planDays} jours).`,
        type: 'system',
        read: false,
      }),
      createAdminLogRecord({
        action: 'Paiement publication SasPay confirmé',
        targetType: 'payment',
        targetId: listing.id,
        adminId: undefined,
        details: `Réf: ${reference} • Annonce: "${listing.title}" • Formule: ${record.planDays}j • Payé (charged): ${chargedStr} ${record.currency} • Net marchand (net_amount): ${netStr} ${record.currency}`,
      }),
    ]);

    const refreshed = await getListingById(listing.id);
    return { listing: refreshed, alreadyDelivered: false };
  })();

  deliveryLocks.set(params.recordId, run);
  try {
    return await run;
  } finally {
    deliveryLocks.delete(params.recordId);
  }
}
