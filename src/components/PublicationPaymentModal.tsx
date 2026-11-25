import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  CreditCard,
  ExternalLink,
  Loader2,
  RefreshCw,
  Send,
  ShieldCheck,
  Smartphone,
  Sparkles,
  X,
} from 'lucide-react';
import confetti from 'canvas-confetti';
import { Listing, PUBLICATION_PLANS } from '../types';
import { useMarket } from '../context/MarketContext';

interface PublicationPaymentModalProps {
  listing: Listing;
  initialRecordId?: string | null;
  onClose: () => void;
  onPaid?: (listing: Listing | null) => void;
}

interface NetworkOption {
  code: string;
  label: string;
  otpRequired?: boolean;
}

const DEFAULT_CI_NETWORKS: NetworkOption[] = [
  { code: 'wave_ci', label: 'Wave Côte d’Ivoire', otpRequired: false },
  { code: 'orange_ci', label: 'Orange Money CI', otpRequired: true },
  { code: 'mtn_ci', label: 'MTN MoMo CI', otpRequired: false },
  { code: 'moov_ci', label: 'Moov Money CI', otpRequired: false },
];

function extractNetworksFromRates(rates: unknown): NetworkOption[] {
  if (!rates) return DEFAULT_CI_NETWORKS;
  const list: unknown[] = Array.isArray(rates)
    ? rates
    : typeof rates === 'object' && rates !== null && 'results' in rates && Array.isArray((rates as { results: unknown[] }).results)
      ? (rates as { results: unknown[] }).results
      : [];

  const parsed: NetworkOption[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const country = String(obj.country || obj.country_code || '').toUpperCase();
    if (country && country !== 'CI') continue;
    const code = String(obj.network || obj.network_code || obj.code || '').trim();
    if (!code) continue;
    const label = String(obj.network_name || obj.name || obj.label || code);
    const otpRequired = Boolean(obj.otp_required);
    if (!parsed.some((n) => n.code === code)) {
      parsed.push({ code, label, otpRequired });
    }
  }
  return parsed.length > 0 ? parsed : DEFAULT_CI_NETWORKS;
}

function isSafeHttpsUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export const PublicationPaymentModal: React.FC<PublicationPaymentModalProps> = ({
  listing,
  initialRecordId = null,
  onClose,
  onPaid,
}) => {
  const {
    currentUser,
    getSasPayConfig,
    initiateListingPayment,
    verifyListingPayment,
    confirmListingPaymentOtp,
    retryListingPayment,
  } = useMarket();

  const [step, setStep] = useState<'select' | 'pending' | 'success'>(
    initialRecordId ? 'pending' : 'select'
  );
  const [configLoading, setConfigLoading] = useState(true);
  const [saspayConfigured, setSaspayConfigured] = useState(true);
  const [keyMode, setKeyMode] = useState<'sandbox' | 'live' | 'unconfigured'>('sandbox');
  const [networks, setNetworks] = useState<NetworkOption[]>(DEFAULT_CI_NETWORKS);

  const [selectedPlanDays, setSelectedPlanDays] = useState<number>(
    listing.publicationPlanDays || listing.durationDays || 7
  );
  const [flow, setFlow] = useState<'checkout' | 'softpay'>('checkout');
  const [selectedNetwork, setSelectedNetwork] = useState<string>(DEFAULT_CI_NETWORKS[0].code);
  const [customerPhone, setCustomerPhone] = useState<string>(
    currentUser?.phone || listing.sellerPhone || '+225 '
  );
  const [customerEmail, setCustomerEmail] = useState<string>(
    currentUser?.email && !currentUser.email.endsWith('@djibouamarket.ci')
      ? currentUser.email
      : ''
  );
  const [preOtp, setPreOtp] = useState('');

  const [recordId, setRecordId] = useState<string | null>(initialRecordId);
  const [checkoutUrl, setCheckoutUrl] = useState<string | null>(null);
  const [paymentStatus, setPaymentStatus] = useState<string>('PENDING');
  const [chargedAmount, setChargedAmount] = useState<string | null>(null);
  const [otpInput, setOtpInput] = useState('');
  const [needsPostOtp, setNeedsPostOtp] = useState(false);

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedPlan = useMemo(
    () => PUBLICATION_PLANS.find((p) => p.days === selectedPlanDays) || PUBLICATION_PLANS[0],
    [selectedPlanDays]
  );

  const selectedNetworkObj = useMemo(
    () => networks.find((n) => n.code === selectedNetwork) || networks[0],
    [networks, selectedNetwork]
  );

  const loadSasPayConfig = useCallback(async () => {
    setConfigLoading(true);
    try {
      const cfg = await getSasPayConfig();
      setSaspayConfigured(cfg.configured);
      setKeyMode(cfg.keyMode);
      const extracted = extractNetworksFromRates(cfg.rates);
      setNetworks(extracted);
      if (extracted.length > 0) {
        setSelectedNetwork((prev) =>
          extracted.some((n) => n.code === prev) ? prev : extracted[0].code
        );
      }
    } catch {
      // Fallback silently to default UI
    } finally {
      setConfigLoading(false);
    }
  }, [getSasPayConfig]);

  useEffect(() => {
    void loadSasPayConfig();
  }, [loadSasPayConfig]);

  const handleVerifyStatus = useCallback(
    async (targetRecordId?: string) => {
      const idToCheck = targetRecordId || recordId;
      if (!idToCheck) return;
      setIsVerifying(true);
      setError(null);
      try {
        const res = await verifyListingPayment(idToCheck);
        if (res.recordId) setRecordId(res.recordId);
        if (res.checkoutUrl) {
          setCheckoutUrl((prev) => prev || res.checkoutUrl || null);
        }
        if (res.flow) setFlow(res.flow);
        setPaymentStatus(res.status);
        if (res.status === 'SUCCESS' && res.delivered) {
          setChargedAmount(res.charged || `${selectedPlan.amount.toFixed(2)}`);
          setStep('success');
          try {
            confetti({ particleCount: 70, spread: 65, origin: { y: 0.6 } });
          } catch {
            // ignore
          }
          onPaid?.(res.listing);
        } else if (res.status === 'FAILED' || res.status === 'CANCELLED') {
          setError(
            "Le paiement n'a pas abouti. Vous pouvez réessayer ou choisir une autre méthode."
          );
        }
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : 'Impossible de vérifier le statut du paiement pour le moment.'
        );
      } finally {
        setIsVerifying(false);
      }
    },
    [recordId, verifyListingPayment, selectedPlan.amount, onPaid]
  );

  useEffect(() => {
    if (initialRecordId) {
      void handleVerifyStatus(initialRecordId);
    }
  }, [initialRecordId, handleVerifyStatus]);

  // Light polling while waiting for SasPay confirmation (stops automatically once resolved)
  useEffect(() => {
    if (step !== 'pending' || !recordId || paymentStatus === 'FAILED' || paymentStatus === 'CANCELLED') {
      return;
    }
    let count = 0;
    const timer = setInterval(() => {
      count += 1;
      if (count > 20) {
        clearInterval(timer);
        return;
      }
      void handleVerifyStatus(recordId);
    }, 6000);
    return () => clearInterval(timer);
  }, [step, recordId, paymentStatus, handleVerifyStatus]);

  const handleStartPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setIsSubmitting(true);

    try {
      const res = await initiateListingPayment(listing.id, {
        planDays: selectedPlan.days,
        flow,
        network: flow === 'softpay' ? selectedNetwork : undefined,
        country: 'CI',
        customerName: currentUser?.name || listing.sellerName,
        customerEmail: customerEmail.trim() || undefined,
        customerPhone: customerPhone.trim() || undefined,
        otp: flow === 'softpay' && preOtp.trim() ? preOtp.trim() : undefined,
      });

      setRecordId(res.paymentRecord.recordId);
      setCheckoutUrl(res.checkoutUrl);
      setPaymentStatus(res.saspayStatus || 'PENDING');
      setNeedsPostOtp(Boolean(res.otpRequired));
      setStep('pending');

      if (String(res.saspayStatus || '').toUpperCase() === 'SUCCESS') {
        await handleVerifyStatus(res.paymentRecord.recordId);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Impossible d'initier le paiement SasPay."
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recordId || !otpInput.trim()) return;
    setError(null);
    setIsVerifying(true);
    try {
      const res = await confirmListingPaymentOtp(recordId, otpInput.trim());
      setPaymentStatus(res.status);
      if (res.status === 'SUCCESS' && res.delivered) {
        setStep('success');
        onPaid?.(res.listing ?? null);
      } else {
        await handleVerifyStatus(recordId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Code OTP invalide ou expiré.');
    } finally {
      setIsVerifying(false);
    }
  };

  const handleRetry = async () => {
    if (!recordId) return;
    setError(null);
    setIsRetrying(true);
    try {
      const res = await retryListingPayment(recordId);
      setCheckoutUrl(res.checkoutUrl);
      setPaymentStatus(res.saspayStatus || 'PENDING');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Impossible de relancer ce paiement.');
    } finally {
      setIsRetrying(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-black/65 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4"
      onClick={onClose}
    >
      <div
        className="relative bg-white rounded-3xl max-w-xl w-full shadow-2xl overflow-hidden border border-slate-200 animate-in fade-in zoom-in-95 duration-200"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 bg-gradient-to-r from-blue-900 via-blue-950 to-slate-900 text-white">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-amber-400 text-blue-950 flex items-center justify-center">
              <CreditCard className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-black text-base">
                {step === 'success'
                  ? 'Publication payée & transmise !'
                  : 'Payer ma publication (SasPay)'}
              </h3>
              <p className="text-[11px] text-blue-200">
                Paiement sécurisé • Transmission automatique à l’administrateur
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-full text-blue-200 hover:text-white hover:bg-white/10 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 max-h-[80vh] overflow-y-auto space-y-5">
          {/* Listing summary */}
          <div className="flex items-center gap-3 p-3 bg-slate-50 border border-slate-200 rounded-2xl">
            <img
              src={listing.photos[0]}
              alt={listing.title}
              className="w-14 h-14 rounded-xl object-cover border border-slate-200 shrink-0"
            />
            <div className="min-w-0 flex-1">
              <div className="text-[10px] font-bold uppercase text-blue-700">
                Annonce #{listing.id.replace('lst_', '')} • {listing.city}
              </div>
              <h4 className="text-sm font-black text-slate-900 line-clamp-1">{listing.title}</h4>
              <p className="text-xs font-bold text-amber-600">
                Prix article : {listing.price.toLocaleString('fr-FR')} FCFA
              </p>
            </div>
          </div>

          {error && (
            <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-xl text-xs flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
              <span>{error}</span>
            </div>
          )}

          {configLoading ? (
            <div className="py-10 flex flex-col items-center justify-center gap-2 text-xs text-slate-500">
              <Loader2 className="w-6 h-6 animate-spin text-blue-700" />
              <span>Chargement des moyens de paiement SasPay...</span>
            </div>
          ) : !saspayConfigured && step === 'select' ? (
            <div className="p-4 bg-amber-50 border border-amber-200 rounded-2xl space-y-3 text-xs text-amber-950">
              <div className="font-black flex items-center gap-1.5 text-sm">
                <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
                <span>Paiement en ligne SasPay en cours d’activation</span>
              </div>
              <p className="text-amber-900 leading-relaxed">
                Le règlement automatique par Mobile Money ou carte est temporairement indisponible. Vous pouvez dès maintenant joindre votre capture de reçu et l’envoyer sur WhatsApp à l’administrateur pour valider votre publication.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-2 bg-amber-400 hover:bg-amber-500 text-blue-950 font-black rounded-xl text-xs transition"
                >
                  Joindre mon reçu / WhatsApp Admin
                </button>
                <button
                  type="button"
                  onClick={() => void loadSasPayConfig()}
                  className="px-3 py-2 bg-white hover:bg-amber-100 border border-amber-300 text-amber-950 font-bold rounded-xl text-xs flex items-center gap-1.5 transition"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Actualiser</span>
                </button>
              </div>
            </div>
          ) : null}

          {/* STEP 1: Select plan & payment method */}
          {!configLoading && step === 'select' && (
            <form onSubmit={handleStartPayment} className="space-y-5 text-xs">
              {keyMode === 'sandbox' && saspayConfigured && (
                <div className="px-3 py-2 bg-blue-50 border border-blue-200 text-blue-900 rounded-xl text-[11px] font-semibold flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-blue-700 shrink-0" />
                  <span>Mode Test SasPay (Sandbox) actif</span>
                </div>
              )}

              {/* Plan selection */}
              <div className="space-y-2">
                <label className="font-black text-slate-800 uppercase tracking-wider block">
                  1. Choisissez la durée de publication
                </label>
                <div className="grid grid-cols-2 gap-2.5">
                  {PUBLICATION_PLANS.map((plan) => {
                    const active = selectedPlanDays === plan.days;
                    return (
                      <button
                        key={plan.days}
                        type="button"
                        onClick={() => setSelectedPlanDays(plan.days)}
                        className={`p-3 rounded-2xl border text-left transition-all ${
                          active
                            ? 'bg-blue-950 text-white border-blue-950 ring-2 ring-amber-400 shadow-md'
                            : 'bg-white text-slate-800 border-slate-200 hover:border-blue-300'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-black text-sm">{plan.label}</span>
                          <span
                            className={`text-xs font-black px-2 py-0.5 rounded-lg ${
                              active ? 'bg-amber-400 text-blue-950' : 'bg-amber-100 text-amber-900'
                            }`}
                          >
                            {plan.amount.toLocaleString('fr-FR')} F
                          </span>
                        </div>
                        <p
                          className={`text-[10px] mt-1 ${
                            active ? 'text-blue-200' : 'text-slate-500'
                          }`}
                        >
                          {plan.description}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Payment flow choice */}
              <div className="space-y-2">
                <label className="font-black text-slate-800 uppercase tracking-wider block">
                  2. Mode de paiement SasPay
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setFlow('checkout')}
                    className={`p-3 rounded-2xl border text-left transition-all flex items-start gap-2.5 ${
                      flow === 'checkout'
                        ? 'bg-amber-50 border-amber-500 text-blue-950 ring-1 ring-amber-400'
                        : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <CreditCard className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                    <div>
                      <div className="font-black text-xs">Page Sécurisée SasPay</div>
                      <div className="text-[10px] text-slate-600 mt-0.5">
                        Wave, Orange Money, MTN, Moov, Djamo ou Carte
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setFlow('softpay')}
                    className={`p-3 rounded-2xl border text-left transition-all flex items-start gap-2.5 ${
                      flow === 'softpay'
                        ? 'bg-amber-50 border-amber-500 text-blue-950 ring-1 ring-amber-400'
                        : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <Smartphone className="w-4 h-4 text-blue-700 shrink-0 mt-0.5" />
                    <div>
                      <div className="font-black text-xs">Mobile Money Direct (Softpay)</div>
                      <div className="text-[10px] text-slate-600 mt-0.5">
                        Push direct sur votre téléphone Mobile Money
                      </div>
                    </div>
                  </button>
                </div>
              </div>

              {/* Softpay network + contact details */}
              {flow === 'softpay' && (
                <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-2xl space-y-3">
                  <div>
                    <label className="font-bold text-slate-700 block mb-1">
                      Opérateur Mobile Money
                    </label>
                    <select
                      value={selectedNetwork}
                      onChange={(e) => setSelectedNetwork(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl font-bold text-slate-900"
                    >
                      {networks.map((net) => (
                        <option key={net.code} value={net.code}>
                          {net.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {selectedNetworkObj?.otpRequired && (
                    <div>
                      <label className="font-bold text-slate-700 block mb-1">
                        Code OTP pré-paiement (généré sur votre téléphone)
                      </label>
                      <input
                        type="text"
                        required
                        placeholder="Ex: 1234"
                        value={preOtp}
                        onChange={(e) => setPreOtp(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-slate-300 rounded-xl font-mono font-bold text-slate-900"
                      />
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="font-bold text-slate-700 block mb-1">
                    Téléphone Mobile Money {flow === 'softpay' && <span className="text-red-500">*</span>}
                  </label>
                  <input
                    type="tel"
                    required={flow === 'softpay'}
                    placeholder="+225 07 XX XX XX XX"
                    value={customerPhone}
                    onChange={(e) => setCustomerPhone(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl font-medium"
                  />
                </div>
                <div>
                  <label className="font-bold text-slate-700 block mb-1">Email (reçu)</label>
                  <input
                    type="email"
                    placeholder="votre@email.com"
                    value={customerEmail}
                    onChange={(e) => setCustomerEmail(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl font-medium"
                  />
                </div>
              </div>

              <div className="p-3.5 bg-blue-50 border border-blue-200 rounded-2xl flex items-center justify-between gap-3">
                <div>
                  <div className="text-[11px] font-bold text-blue-900">
                    Total à régler ({selectedPlan.label})
                  </div>
                  <div className="text-[10px] text-blue-700">
                    Dès confirmation, l’annonce est transmise à l’administrateur pour validation.
                  </div>
                </div>
                <div className="text-lg font-black text-blue-950 shrink-0">
                  {selectedPlan.amount.toLocaleString('fr-FR')} FCFA
                </div>
              </div>

              <button
                type="submit"
                disabled={isSubmitting || !saspayConfigured}
                className="w-full py-3.5 bg-gradient-to-r from-amber-400 via-amber-500 to-amber-400 hover:from-amber-500 hover:to-amber-600 disabled:opacity-50 text-blue-950 font-black rounded-2xl text-sm shadow-lg transition active:scale-95 flex items-center justify-center gap-2"
              >
                {isSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Initialisation SasPay...</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-4 h-4" />
                    <span>Payer {selectedPlan.amount.toLocaleString('fr-FR')} FCFA avec SasPay</span>
                  </>
                )}
              </button>
            </form>
          )}

          {/* STEP 2: Pending / Checkout URL / OTP / Verify */}
          {step === 'pending' && (
            <div className="space-y-4 text-xs">
              <div className="p-4 bg-amber-50 border border-amber-200 rounded-2xl space-y-2">
                <div className="flex items-center gap-2 font-black text-amber-950 text-sm">
                  <Clock className="w-4 h-4 text-amber-600 animate-pulse" />
                  <span>
                    {paymentStatus === 'FAILED' || paymentStatus === 'CANCELLED'
                      ? 'Paiement non confirmé'
                      : 'Paiement en attente de confirmation'}
                  </span>
                </div>
                <p className="text-amber-900 leading-relaxed">
                  {isSafeHttpsUrl(checkoutUrl)
                    ? 'Cliquez sur le bouton ci-dessous pour finaliser le règlement sur SasPay, puis cliquez sur « Vérifier le paiement » afin de transmettre automatiquement votre annonce à l’administrateur.'
                    : 'Validez la demande Mobile Money sur votre téléphone, puis cliquez sur « Vérifier le paiement ».'}
                </p>
              </div>

              {isSafeHttpsUrl(checkoutUrl) && checkoutUrl && (
                <a
                  href={checkoutUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full py-3.5 px-4 bg-gradient-to-r from-blue-800 to-blue-950 hover:from-blue-900 hover:to-slate-900 text-white font-black rounded-2xl text-sm shadow-lg flex items-center justify-center gap-2 transition"
                >
                  <ExternalLink className="w-4 h-4 text-amber-300" />
                  <span>Ouvrir la page de paiement SasPay</span>
                </a>
              )}

              {needsPostOtp && (
                <form onSubmit={handleConfirmOtp} className="p-3.5 bg-slate-50 border border-slate-200 rounded-2xl space-y-2">
                  <label className="font-bold text-slate-800 block">
                    Saisissez le code OTP reçu pour confirmer :
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      required
                      value={otpInput}
                      onChange={(e) => setOtpInput(e.target.value)}
                      placeholder="Code OTP"
                      className="flex-1 px-3 py-2 bg-white border border-slate-300 rounded-xl font-mono font-bold"
                    />
                    <button
                      type="submit"
                      disabled={isVerifying}
                      className="px-4 py-2 bg-blue-900 hover:bg-blue-950 text-white font-bold rounded-xl"
                    >
                      Valider OTP
                    </button>
                  </div>
                </form>
              )}

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  disabled={isVerifying}
                  onClick={() => void handleVerifyStatus()}
                  className="flex-1 py-3 px-4 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white font-black rounded-xl text-xs flex items-center justify-center gap-2 shadow transition"
                >
                  {isVerifying ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Vérification SasPay...</span>
                    </>
                  ) : (
                    <>
                      <RefreshCw className="w-4 h-4" />
                      <span>Vérifier le paiement & Transmettre à l’admin</span>
                    </>
                  )}
                </button>

                {(paymentStatus === 'FAILED' || paymentStatus === 'CANCELLED') && (
                  <>
                    {flow === 'softpay' && (
                      <button
                        type="button"
                        disabled={isRetrying}
                        onClick={() => void handleRetry()}
                        className="py-3 px-4 bg-amber-400 hover:bg-amber-500 text-blue-950 font-black rounded-xl text-xs flex items-center gap-1.5"
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${isRetrying ? 'animate-spin' : ''}`} />
                        <span>Réessayer</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setError(null);
                        setStep('select');
                      }}
                      className="py-3 px-4 bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold rounded-xl text-xs"
                    >
                      Changer de méthode
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {/* STEP 3: Confirmed SUCCESS & Transmitted to Admin */}
          {step === 'success' && (
            <div className="space-y-4 text-center py-2">
              <div className="w-16 h-16 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-9 h-9" />
              </div>

              <div className="space-y-1">
                <h4 className="text-lg font-black text-slate-900">
                  Paiement confirmé et transmis !
                </h4>
                <p className="text-xs text-slate-600 max-w-md mx-auto leading-relaxed">
                  Votre règlement de{' '}
                  <strong>
                    {chargedAmount
                      ? `${Number(chargedAmount).toLocaleString('fr-FR')} FCFA`
                      : `${selectedPlan.amount.toLocaleString('fr-FR')} FCFA`}
                  </strong>{' '}
                  pour la formule <strong>{selectedPlan.label}</strong> a bien été vérifié auprès de SasPay. L’administrateur a été notifié pour valider votre publication.
                </p>
              </div>

              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-2xl text-xs text-emerald-900 flex items-center justify-center gap-2 font-bold">
                <Send className="w-4 h-4 text-emerald-600" />
                <span>Statut transmis à l’administration DJIBOUA MARKET</span>
              </div>

              <button
                type="button"
                onClick={onClose}
                className="w-full py-3 bg-blue-900 hover:bg-blue-950 text-white font-black rounded-2xl text-sm transition"
              >
                Retour à mon espace
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
