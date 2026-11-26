import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, ExternalLink, MoreVertical, Share, Smartphone, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

export const PWAInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, isInIframe, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);
  const [installing, setInstalling] = useState(false);

  if (isInstalled) {
    return null;
  }

  const handleClick = async () => {
    if (isInstallable) {
      setInstalling(true);
      try {
        const accepted = await install();
        if (!accepted) {
          setShowGuide(true);
        }
      } finally {
        setInstalling(false);
      }
      return;
    }
    setShowGuide(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => void handleClick()}
        disabled={installing}
        className="inline-flex items-center gap-1.5 text-[11px] font-black px-2.5 py-0.5 rounded-full bg-amber-400 hover:bg-amber-300 text-blue-950 shadow-xs transition-all active:scale-95 shrink-0"
        title="Installer DJIBOUA MARKET comme application sur votre smartphone Android ou iPhone"
      >
        <Download className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">Installer l’app Android</span>
        <span className="sm:hidden">Installer l’app</span>
      </button>

      {showGuide &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs flex items-center justify-center p-4"
            onClick={() => setShowGuide(false)}
          >
            <div
              className="bg-white rounded-3xl max-w-md w-full shadow-2xl border border-slate-200 overflow-hidden animate-in fade-in zoom-in-95 duration-200"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="px-5 py-4 bg-gradient-to-r from-blue-900 via-blue-950 to-slate-900 text-white flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <div className="w-9 h-9 rounded-xl bg-amber-400 text-blue-950 flex items-center justify-center shrink-0">
                    <Smartphone className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="font-black text-sm">Installer DJIBOUA MARKET</h3>
                    <p className="text-[11px] text-blue-200">
                      Accès rapide comme une application sur smartphone
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowGuide(false)}
                  className="p-1.5 rounded-full text-blue-200 hover:text-white hover:bg-white/10 transition"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="p-5 space-y-4 text-xs text-slate-700">
                {isInIframe && (
                  <div className="p-3 bg-blue-50 border border-blue-200 rounded-2xl space-y-2">
                    <p className="font-bold text-blue-950">
                      Ouvrez d’abord le site directement dans votre navigateur mobile pour déclencher l’installation automatique :
                    </p>
                    <a
                      href={window.location.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="w-full py-2.5 px-3 bg-blue-900 hover:bg-blue-950 text-white font-black rounded-xl flex items-center justify-center gap-1.5 transition"
                    >
                      <ExternalLink className="w-3.5 h-3.5 text-amber-300" />
                      <span>Ouvrir dans le navigateur</span>
                    </a>
                  </div>
                )}

                {!isIOS ? (
                  <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl space-y-2">
                    <div className="font-black text-emerald-950 flex items-center gap-1.5 text-sm">
                      <Smartphone className="w-4 h-4 text-emerald-600" />
                      <span>Sur Smartphone Android (Chrome / Edge)</span>
                    </div>
                    <ol className="space-y-1.5 text-emerald-900 list-decimal list-inside leading-relaxed">
                      <li>
                        Appuyez sur le menu{' '}
                        <span className="inline-flex items-center px-1.5 py-0.5 bg-white border border-emerald-200 rounded font-bold">
                          <MoreVertical className="w-3 h-3 inline mr-0.5" /> ⋮
                        </span>{' '}
                        en haut à droite de votre navigateur Chrome.
                      </li>
                      <li>
                        Sélectionnez <strong>« Installer l’application »</strong> ou{' '}
                        <strong>« Ajouter à l’écran d’accueil »</strong>.
                      </li>
                      <li>
                        Confirmez : l’icône <strong>DJIBOUA MARKET</strong> apparaîtra sur votre téléphone.
                      </li>
                    </ol>
                  </div>
                ) : (
                  <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-2xl space-y-2">
                    <div className="font-black text-slate-900 flex items-center gap-1.5 text-sm">
                      <Share className="w-4 h-4 text-blue-700" />
                      <span>Sur iPhone / iPad (Safari)</span>
                    </div>
                    <ol className="space-y-1.5 text-slate-700 list-decimal list-inside leading-relaxed">
                      <li>
                        Appuyez sur le bouton <strong>Partager</strong> dans la barre Safari.
                      </li>
                      <li>
                        Faites défiler et appuyez sur <strong>« Sur l’écran d’accueil »</strong>.
                      </li>
                      <li>
                        Appuyez sur <strong>Ajouter</strong> en haut à droite.
                      </li>
                    </ol>
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setShowGuide(false)}
                  className="w-full py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold rounded-xl transition"
                >
                  Fermer
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};
