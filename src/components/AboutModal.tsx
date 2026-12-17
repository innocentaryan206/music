import { useEffect, useRef, useState } from 'react';
import { Check, Copy, FileText, Mail, ShieldCheck, X } from 'lucide-react';

interface AboutModalProps {
  isOpen: boolean;
  onClose: () => void;
}

type SectionKey = 'contact' | 'terms' | 'privacy';

const CONTACT_EMAIL = 'yaarokayaarstream@gmail.com';

export function AboutModal({ isOpen, onClose }: AboutModalProps) {
  const [activeSection, setActiveSection] = useState<SectionKey>('contact');
  const [copiedEmail, setCopiedEmail] = useState(false);

  const contactRef = useRef<HTMLElement | null>(null);
  const termsRef = useRef<HTMLElement | null>(null);
  const privacyRef = useRef<HTMLElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setActiveSection('contact');
    setCopiedEmail(false);
    closeBtnRef.current?.focus();

    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const scrollToSection = (key: SectionKey) => {
    setActiveSection(key);
    const targetMap: Record<SectionKey, HTMLElement | null> = {
      contact: contactRef.current,
      terms: termsRef.current,
      privacy: privacyRef.current,
    };
    targetMap[key]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const handleCopyEmail = async () => {
    try {
      await navigator.clipboard.writeText(CONTACT_EMAIL);
      setCopiedEmail(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedEmail(false);
        copyTimerRef.current = null;
      }, 2200);
    } catch {
      // Clipboard API may be unavailable in restricted contexts
    }
  };

  const navItems: Array<{ key: SectionKey; label: string }> = [
    { key: 'contact', label: 'Contact Us' },
    { key: 'terms', label: 'Terms of Service' },
    { key: 'privacy', label: 'Privacy Policy' },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="about-modal-title"
      className="fixed inset-0 z-[80] bg-[#060607]/95 backdrop-blur-md flex flex-col overflow-hidden"
    >
      {/* Top Modal Bar */}
      <div className="shrink-0 h-14 sm:h-16 border-b border-white/[0.08] bg-[#0A0A0D] px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <img
            src="./assets/aistudio/logo_31cfa3bc.png"
            alt="Yaaro Ka Yaar"
            className="h-8 w-8 sm:h-9 sm:w-9 rounded-lg object-cover shrink-0"
          />
          <div className="min-w-0">
            <h2
              id="about-modal-title"
              className="font-display text-sm sm:text-base font-bold tracking-tight text-white truncate"
            >
              Yaaro Ka Yaar
            </h2>
            <p className="text-[11px] sm:text-xs text-[#A1A1AA] truncate">
              Information, Legal Terms &amp; Privacy
            </p>
          </div>
        </div>

        {/* Section Anchor Navigation + Close */}
        <div className="flex items-center gap-2 shrink-0">
          <nav
            aria-label="About sections"
            className="hidden sm:flex items-center gap-1 bg-[#111114] border border-white/[0.08] rounded-lg p-1"
          >
            {navItems.map((item) => {
              const isSelected = activeSection === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => scrollToSection(item.key)}
                  className={`px-3 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-[#EA4D2E] text-white'
                      : 'text-[#A1A1AA] hover:text-white hover:bg-white/[0.05]'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          <button
            ref={closeBtnRef}
            type="button"
            onClick={onClose}
            aria-label="Close about overlay"
            className="h-9 w-9 inline-flex items-center justify-center rounded-lg border border-white/20 bg-[#111114] text-white hover:border-[#EA4D2E] hover:bg-[#EA4D2E] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#EA4D2E]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Compact Mobile Landscape Quick-Jump Strip */}
      <div className="sm:hidden shrink-0 border-b border-white/[0.08] bg-[#0B0B0E] px-3 py-2 grid grid-cols-3 gap-1.5">
        {navItems.map((item) => {
          const isSelected = activeSection === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => scrollToSection(item.key)}
              className={`px-2 py-1.5 rounded-md text-[11px] font-semibold text-center whitespace-nowrap transition-colors cursor-pointer ${
                isSelected
                  ? 'bg-[#EA4D2E] text-white'
                  : 'bg-[#111114] text-[#A1A1AA] border border-white/[0.08] hover:text-white'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      {/* Scrollable Three-Section Body */}
      <div className="flex-1 min-h-0 overflow-y-auto yky-scroll">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-5 sm:py-7 space-y-6">
          {/* Section 1: Contact Us */}
          <section
            ref={contactRef}
            id="about-contact"
            aria-labelledby="about-contact-heading"
            className="bg-[#111114] border border-white/[0.08] rounded-xl overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-white/[0.08] bg-[#151519] flex items-center gap-2.5">
              <Mail className="w-4 h-4 text-[#EA4D2E] shrink-0" />
              <h3
                id="about-contact-heading"
                className="font-display text-base font-bold text-white tracking-tight"
              >
                Contact Us
              </h3>
            </div>

            <div className="max-h-[240px] sm:max-h-[280px] overflow-y-auto yky-scroll px-5 py-4 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
                <div className="space-y-1">
                  <p className="font-display text-xl sm:text-2xl font-bold text-white tracking-tight">
                    Yaaro Ka Yaar
                  </p>
                  <p className="text-sm text-[#A1A1AA] leading-relaxed max-w-2xl">
                    For streaming support, playback feedback, copyright inquiries, or subscriber privacy
                    requests, reach our support desk directly by email.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <a
                    href={`mailto:${CONTACT_EMAIL}`}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-[#EA4D2E] hover:bg-[#F25E40] text-white text-sm font-semibold transition-colors whitespace-nowrap"
                  >
                    <Mail className="w-4 h-4 shrink-0" />
                    <span>{CONTACT_EMAIL}</span>
                  </a>

                  <button
                    type="button"
                    onClick={handleCopyEmail}
                    aria-label="Copy email address"
                    className="inline-flex items-center gap-1.5 px-3 py-2.5 rounded-lg border border-white/15 bg-[#18181D] hover:border-white/40 text-xs font-semibold text-white transition-colors whitespace-nowrap cursor-pointer"
                  >
                    {copiedEmail ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-[#16A34A]" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5 text-[#A1A1AA]" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              <div className="pt-3 border-t border-white/[0.06] grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs text-[#A1A1AA]">
                <div>
                  <p className="font-semibold text-white mb-0.5">General &amp; Listener Support</p>
                  <p>
                    Email <span className="text-white font-mono-tabular">{CONTACT_EMAIL}</span> with your
                    device details, browser or app version, and track title for prompt assistance.
                  </p>
                </div>
                <div>
                  <p className="font-semibold text-white mb-0.5">Rights &amp; Privacy Inquiries</p>
                  <p>
                    Submit copyright notices, takedown requests, or subscriber data inquiries to{' '}
                    <span className="text-white font-mono-tabular">{CONTACT_EMAIL}</span>.
                  </p>
                </div>
              </div>
            </div>
          </section>

          {/* Section 2: Terms of Service */}
          <section
            ref={termsRef}
            id="about-terms"
            aria-labelledby="about-terms-heading"
            className="bg-[#111114] border border-white/[0.08] rounded-xl overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-white/[0.08] bg-[#151519] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <FileText className="w-4 h-4 text-[#EA4D2E] shrink-0" />
                <h3
                  id="about-terms-heading"
                  className="font-display text-base font-bold text-white tracking-tight"
                >
                  Terms of Service
                </h3>
              </div>
              <span className="text-xs text-[#A1A1AA] whitespace-nowrap">Yaaro Ka Yaar</span>
            </div>

            <div className="max-h-[260px] sm:max-h-[320px] overflow-y-auto yky-scroll px-5 py-4 space-y-4 text-sm text-[#D4D4D8] leading-relaxed">
              <p className="text-[#A1A1AA]">
                By accessing or using Yaaro Ka Yaar Music Player (&ldquo;the Service&rdquo;), whether
                playing local audio files or streaming online audio catalogs and synchronized lyrics, you
                agree to be bound by these Terms of Service.
              </p>

              <div className="space-y-1.5 pt-3 border-t border-white/[0.06]">
                <h4 className="font-display text-sm font-bold text-white">
                  1. Acceptable Use &amp; Personal Listening License
                </h4>
                <p>
                  Yaaro Ka Yaar grants you a limited, non-exclusive, non-transferable, revocable license
                  to use the player strictly for personal, non-commercial listening. You agree not to:
                </p>
                <ul className="list-disc pl-5 space-y-1 text-[#A1A1AA]">
                  <li>
                    Record, rip, redistribute, rebroadcast, or commercially exploit streamed audio
                    available through third-party discovery catalogs.
                  </li>
                  <li>
                    Use automated scrapers, bots, or bulk download utilities to harvest audio streams,
                    album artwork, or synchronized lyrics endpoints.
                  </li>
                  <li>
                    Attempt to bypass network protections, reverse-engineer proprietary streaming APIs, or
                    interfere with playback reliability for other listeners.
                  </li>
                  <li>
                    Upload, share, or transmit malicious scripts or corrupted media files designed to
                    disrupt browser or device stability.
                  </li>
                </ul>
              </div>

              <div className="space-y-1.5 pt-3 border-t border-white/[0.06]">
                <h4 className="font-display text-sm font-bold text-white">
                  2. Copyright Compliance &amp; Intellectual Property
                </h4>
                <p>
                  All trademarks, interface designs, and brand assets of Yaaro Ka Yaar remain the
                  property of their respective owners. Streamed recordings, artist names, cover artwork,
                  and synchronized lyrics remain the intellectual property of the respective artists,
                  record labels, publishers, and open-catalog providers.
                </p>
                <p className="text-[#A1A1AA]">
                  Yaaro Ka Yaar respects copyright law and complies with applicable takedown procedures
                  (including the DMCA). If you are a copyright owner or authorized agent and believe
                  content accessible through our online search results infringes your rights, please
                  contact <span className="text-white">{CONTACT_EMAIL}</span> with identification of the
                  work, the specific stream reference, and your contact information.
                </p>
              </div>

              <div className="space-y-1.5 pt-3 border-t border-white/[0.06]">
                <h4 className="font-display text-sm font-bold text-white">
                  3. User Responsibilities
                </h4>
                <p>
                  When importing MP3 files or syncing a local music folder into Yaaro Ka Yaar, you
                  represent and warrant that you lawfully own or hold valid rights to possess and play
                  those audio files on your device. You are solely responsible for maintaining backups of
                  your local media files, managing browser storage permissions, and ensuring your use of
                  external network connections complies with local laws and carrier terms.
                </p>
              </div>

              <div className="space-y-1.5 pt-3 border-t border-white/[0.06]">
                <h4 className="font-display text-sm font-bold text-white">
                  4. Service Availability &amp; Third-Party Streams
                </h4>
                <p>
                  Online trending playlists, search streams, artwork, and synced lyrics rely on external
                  upstream music providers and public catalogs. Track availability, audio bitrates, and
                  lyric coverage may change or become temporarily unavailable without prior notice. We
                  may modify, update, or discontinue features at any time to preserve stability and
                  compliance.
                </p>
              </div>

              <div className="space-y-1.5 pt-3 border-t border-white/[0.06]">
                <h4 className="font-display text-sm font-bold text-white">
                  5. Disclaimers &amp; Limitation of Liability
                </h4>
                <p>
                  The Service is provided on an &ldquo;AS IS&rdquo; and &ldquo;AS AVAILABLE&rdquo; basis
                  without warranties of any kind, whether express or implied, including merchantability,
                  fitness for a particular purpose, uninterrupted playback, or error-free lyrics
                  synchronization. To the fullest extent permitted by applicable law, Yaaro Ka Yaar and
                  its maintainers shall not be liable for any indirect, incidental, consequential, or
                  special damages, or for any loss of local files, playlists, or data arising out of your
                  use of or inability to use the Service.
                </p>
              </div>
            </div>
          </section>

          {/* Section 3: Privacy Policy */}
          <section
            ref={privacyRef}
            id="about-privacy"
            aria-labelledby="about-privacy-heading"
            className="bg-[#111114] border border-white/[0.08] rounded-xl overflow-hidden"
          >
            <div className="px-5 py-3.5 border-b border-white/[0.08] bg-[#151519] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <ShieldCheck className="w-4 h-4 text-[#EA4D2E] shrink-0" />
                <h3
                  id="about-privacy-heading"
                  className="font-display text-base font-bold text-white tracking-tight"
                >
                  Privacy Policy
                </h3>
              </div>
              <span className="text-xs text-[#A1A1AA] whitespace-nowrap">Music App Privacy</span>
            </div>

            <div className="max-h-[260px] sm:max-h-[320px] overflow-y-auto yky-scroll px-5 py-4 space-y-4 text-sm text-[#D4D4D8] leading-relaxed">
              <p className="text-[#A1A1AA]">
                Yaaro Ka Yaar is engineered with a local-first listening architecture. This Privacy
                Policy explains what data is processed when you listen to local tracks or online streams,
                how browser storage and cookies work, and what rights you have over your listener data.
              </p>

              <div className="space-y-1.5 pt-3 border-t border-white/[0.06]">
                <h4 className="font-display text-sm font-bold text-white">
                  1. Information We Collect &amp; Process
                </h4>
                <ul className="list-disc pl-5 space-y-1 text-[#A1A1AA]">
                  <li>
                    <span className="text-white font-medium">Local Media Library Metadata:</span> Audio
                    files you select or drop into the player are decoded locally inside your browser. File
                    audio bytes remain on your device and are never uploaded to external servers.
                  </li>
                  <li>
                    <span className="text-white font-medium">Playback &amp; Queue Preferences:</span>{' '}
                    Favorite tracks, saved online queue items, volume levels, repeat/shuffle modes, and
                    selected language channels are stored locally so your listening session persists.
                  </li>
                  <li>
                    <span className="text-white font-medium">Search &amp; Lyrics Queries:</span> When you
                    search online music or request synchronized lyrics and artwork, track titles and
                    artist queries are sent to music metadata and streaming endpoints to fulfill your
                    request.
                  </li>
                  <li>
                    <span className="text-white font-medium">Support Communications:</span> If you email{' '}
                    <span className="text-white">{CONTACT_EMAIL}</span>, we receive your email address
                    and message contents solely to respond to your request.
                  </li>
                </ul>
              </div>

              <div className="space-y-1.5 pt-3 border-t border-white/[0.06]">
                <h4 className="font-display text-sm font-bold text-white">
                  2. Cookies, Local Storage &amp; Device Caching
                </h4>
                <p>
                  Yaaro Ka Yaar uses browser <span className="text-white">localStorage</span> and{' '}
                  <span className="text-white">IndexedDB</span> (alongside standard session caches) to
                  store your local MP3 index, folder handle permissions, favorited tracks, and API response
                  caches for faster load times and offline resilience. We do not use invasive cross-site
                  advertising cookies or sell listener profiles to third-party ad brokers. You can clear
                  stored preferences and cached tracks at any time via your browser site-data settings.
                </p>
              </div>

              <div className="space-y-1.5 pt-3 border-t border-white/[0.06]">
                <h4 className="font-display text-sm font-bold text-white">
                  3. Third-Party Streaming &amp; Metadata Providers
                </h4>
                <p>
                  When streaming online tracks or loading album artwork and synced lyrics, your browser or
                  app proxy communicates with independent audio and metadata providers (such as Audius,
                  iTunes Search, and LRCLIB). Those providers may process standard network request headers
                  such as IP address and user-agent strings in accordance with their respective privacy
                  policies.
                </p>
              </div>

              <div className="space-y-1.5 pt-3 border-t border-white/[0.06]">
                <h4 className="font-display text-sm font-bold text-white">
                  4. Data Security &amp; Retention
                </h4>
                <p>
                  Because library indexes and listening preferences reside primarily in your device&rsquo;s
                  sandboxed browser storage, you retain direct control over retention. Cached network
                  responses expire automatically, and support emails are retained only as long as
                  reasonably necessary to resolve inquiries or comply with legal obligations.
                </p>
              </div>

              <div className="space-y-1.5 pt-3 border-t border-white/[0.06]">
                <h4 className="font-display text-sm font-bold text-white">
                  5. Subscriber &amp; Listener Privacy Rights
                </h4>
                <p>
                  Depending on your jurisdiction (including GDPR, CCPA/CPRA, and comparable privacy
                  frameworks), you have the right to:
                </p>
                <ul className="list-disc pl-5 space-y-1 text-[#A1A1AA]">
                  <li>
                    <span className="text-white font-medium">Access &amp; Portability:</span> Request a
                    copy of any personal correspondence or data associated with your support interactions.
                  </li>
                  <li>
                    <span className="text-white font-medium">Correction &amp; Deletion:</span> Remove
                    stored favorites, queues, or local media indexes immediately in-app or via browser
                    storage controls, or request deletion of email correspondence.
                  </li>
                  <li>
                    <span className="text-white font-medium">Consent Withdrawal &amp; Opt-Out:</span>{' '}
                    Revoke local folder permissions or decline online streaming lookups at any time by
                    using local-only playback.
                  </li>
                </ul>
                <p className="text-[#A1A1AA]">
                  To exercise any subscriber or listener privacy right, write to{' '}
                  <a
                    href={`mailto:${CONTACT_EMAIL}`}
                    className="text-white underline decoration-[#EA4D2E]/70 underline-offset-2 hover:text-[#EA4D2E] transition-colors"
                  >
                    {CONTACT_EMAIL}
                  </a>
                  .
                </p>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
