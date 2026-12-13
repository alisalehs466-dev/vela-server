'use strict';
// Vela website: header, mobile menu, scroll reveal, English/French, contact form.

(() => {
  document.documentElement.classList.add('js');
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];

  // ---- Header turns solid after scrolling --------------------------------
  const header = $('.header');
  const onScroll = () => header.classList.toggle('scrolled', window.scrollY > 24);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // ---- Mobile menu --------------------------------------------------------
  const nav = $('#nav');
  const menuBtn = $('#menu-btn');
  if (menuBtn && nav) {
    menuBtn.addEventListener('click', () => {
      const open = nav.classList.toggle('open');
      menuBtn.setAttribute('aria-expanded', String(open));
      header.classList.add('scrolled');
    });
    $$('a', nav).forEach((a) => a.addEventListener('click', () => { nav.classList.remove('open'); menuBtn.setAttribute('aria-expanded', 'false'); }));
  }

  // ---- Reveal sections as they scroll into view ---------------------------
  const items = $$('.reveal');
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); }
    }, { rootMargin: '0px 0px -8% 0px' });
    items.forEach((el) => io.observe(el));
  } else {
    items.forEach((el) => el.classList.add('in'));
  }

  const year = $('#year');
  if (year) year.textContent = String(new Date().getFullYear());

  // ---- Language (English / French) ----------------------------------------
  // English is written in the page; French replaces it. Strings are our own constants.
  const FR = {
    'nav.ride': 'Se déplacer', 'nav.drive': 'Conduire', 'nav.cities': 'Villes', 'nav.safety': 'Sécurité', 'nav.help': 'Aide', 'nav.contact': 'Contact', 'nav.get': 'Télécharger',
    'hero.eyebrow': 'Disponible à Djibouti, en Éthiopie et en Somalie',
    'hero.title': 'Votre course,<br><em>en quelques minutes.</em>',
    'hero.lead': 'Touchez, montez, arrivez. Voyez le prix avant de réserver, suivez votre chauffeur en direct sur la carte et payez comme vous voulez : espèces ou carte.',
    'store.soon': 'Bientôt sur l’', 'hero.drive': 'Conduire avec Vela →',
    'hero.p1': 'Prix connu à l’avance', 'hero.p2': 'Espèces ou carte', 'hero.p3': 'Prise en charge avec code PIN',
    'stat.countries': 'pays', 'stat.cities': 'villes et régions', 'stat.payv': 'Espèces + carte', 'stat.pay': 'payez comme vous voulez', 'stat.keep': 'de chaque course pour le chauffeur',
    'how.kicker': 'Comment ça marche', 'how.title': 'Une course en trois gestes.', 'how.lead': 'Pas de négociation, pas d’attente au bord de la route. Vela trouve le chauffeur le plus proche.',
    'how.s1t': 'Choisissez votre destination', 'how.s1': 'Cherchez un lieu ou placez un repère. Le prix de chaque type de course s’affiche avant de réserver : aucune surprise.',
    'how.s2t': 'Retrouvez votre chauffeur', 'how.s2': 'Suivez l’arrivée de la voiture en direct avec le temps restant. Vérifiez la plaque, puis donnez votre code PIN à 4 chiffres.',
    'how.s3t': 'Voyagez et arrivez', 'how.s3': 'Suivez le trajet sur la carte, partagez-le avec vos proches et payez en espèces ou par carte à l’arrivée. Notez votre chauffeur.',
    'opt.kicker': 'Types de course', 'opt.title': 'La bonne voiture pour chaque trajet.', 'opt.lead': 'Du trajet quotidien à l’aéroport avec toute la famille.',
    'opt.go': 'Des courses abordables au quotidien.', 'opt.go1': 'Jusqu’à 4 passagers', 'opt.go2': 'Le prix le plus bas', 'opt.go3': 'Espèces ou carte',
    'opt.popular': 'Populaire', 'opt.comfort': 'Des voitures récentes avec plus d’espace.', 'opt.c1': 'Voitures de 2019 ou plus récentes', 'opt.c2': 'Plus d’espace pour les jambes', 'opt.c3': 'Jusqu’à 4 passagers',
    'opt.xl': 'De la place pour tout le groupe.', 'opt.x1': 'Jusqu’à 6 passagers', 'opt.x2': 'Plus d’espace pour les bagages', 'opt.x3': 'Idéal pour l’aéroport',
    'city.kicker': 'Nos villes', 'city.title': 'Conçu pour la Corne de l’Afrique.', 'city.lead': 'Les prix s’affichent dans votre monnaie locale et s’adaptent automatiquement à l’endroit où vous êtes.',
    'city.dj': 'Balbala, Plateau du Serpent, Haramous, l’aéroport et le port.', 'city.et': 'Éthiopie', 'city.add': 'Bole, Piassa, Kazanchis et toute la ville.',
    'city.so': 'Somalie', 'city.mog': 'Hodan, Wadajir, l’aéroport et le centre-ville.', 'city.har': 'Ainsi que Berbera et Burao.', 'city.pl': 'Des courses fiables dans les deux villes.',
    'city.next': 'Prochainement', 'city.yours': 'Votre ville ?', 'city.ask': 'Dites-nous où vous voulez Vela →',
    'safe.kicker': 'Sécurité', 'safe.title': 'La sécurité à chaque course.', 'safe.lead': 'Chaque chauffeur Vela est vérifié avant sa première course, et chaque trajet inclut des outils de sécurité, de la prise en charge à l’arrivée.',
    'safe.f1t': 'Code PIN à la prise en charge', 'safe.f1': 'La course ne démarre que lorsque le chauffeur saisit votre code à 4 chiffres. Vous montez toujours dans la bonne voiture.',
    'safe.f2t': 'Chauffeurs vérifiés', 'safe.f2': 'Permis, assurance et véhicule sont contrôlés par notre équipe avant qu’un chauffeur puisse se connecter.',
    'safe.f3t': 'Partagez votre trajet', 'safe.f3': 'Envoyez un lien en direct pour que vos proches suivent la voiture jusqu’à votre arrivée.',
    'safe.f4t': 'Bouton de sécurité', 'safe.f4': 'Signalez un problème ou appelez les secours depuis l’écran de la course, avec votre position envoyée à notre équipe.',
    'pay.kicker': 'Paiement', 'pay.title': 'Payez comme vous voulez.', 'pay.lead': 'Le prix est fixé avant la course. Payez en espèces au chauffeur ou par carte dans l’application, en francs Djibouti, en birr éthiopien ou en dollars américains.',
    'pay.cash': 'Espèces', 'pay.cashd': 'Payez le chauffeur à la fin de la course', 'pay.card': 'Carte de débit ou de crédit', 'pay.mm': 'Mobile money', 'pay.soon': 'Bientôt', 'pay.up': 'Prix fixé à l’avance', 'pay.upd': 'Connaissez le tarif avant de réserver',
    'drive.kicker': 'Conduire avec Vela', 'drive.title': 'Gagnez de l’argent à votre rythme.', 'drive.lead': 'Utilisez votre voiture, choisissez vos horaires et gardez 75 % de chaque course.',
    'drive.p1': 'Les demandes de course sonnent sur votre téléphone, même application fermée', 'drive.p2': 'Navigation étape par étape avec Google Maps', 'drive.p3': 'Vos gains pour chaque course, chaque jour et chaque semaine', 'drive.p4': 'Inscription dans l’application : permis, assurance et voiture',
    'drive.cta': 'Télécharger Vela Driver', 'drive.week': 'Exemple de semaine', 'drive.trips': '62 courses · 31 heures en ligne', 'drive.keep': 'Vous gardez',
    'faq.kicker': 'Aide', 'faq.title': 'Vos questions, nos réponses.',
    'faq.q1': 'Comment le prix est-il calculé ?', 'faq.a1': 'Chaque course a un tarif de base plus un prix au kilomètre et à la minute, dans votre monnaie locale. Vous voyez le prix complet avant de réserver, et il est bloqué au moment de la demande.',
    'faq.q2': 'Puis-je payer en espèces ?', 'faq.a2': 'Oui. Choisissez Espèces avant de réserver et payez au chauffeur le montant affiché dans l’application à la fin de la course. Vous pouvez aussi payer par carte.',
    'faq.q3': 'À quoi sert le code PIN à 4 chiffres ?', 'faq.a3': 'Chaque course a un code affiché dans votre application. Donnez-le au chauffeur en montant : la course ne peut pas démarrer sans lui, vous êtes donc sûr d’être dans la bonne voiture.',
    'faq.q4': 'Comment devenir chauffeur Vela ?', 'faq.a4': 'Téléchargez Vela Driver, créez un compte et ajoutez votre permis, votre assurance et votre voiture. Notre équipe étudie votre demande ; une fois approuvé, vous pouvez vous connecter et commencer à gagner de l’argent.',
    'faq.q5': 'Puis-je annuler une course ?', 'faq.a5': 'Oui. L’annulation est gratuite pendant 2 minutes après qu’un chauffeur a accepté votre course. Ensuite, de petits frais peuvent s’appliquer pour dédommager le chauffeur ; l’application les affiche avant de confirmer.',
    'faq.q6': 'J’ai oublié un objet dans la voiture. Que faire ?', 'faq.a6': 'Ouvrez la course dans votre historique et contactez le chauffeur ou notre équipe d’assistance. Nous vous aiderons à le récupérer.',
    'dl.kicker': 'L’application', 'dl.title': 'Deux applications. Une course de confiance.', 'dl.lead': 'Vela pour les passagers et Vela Driver pour les chauffeurs, sur iPhone. Bientôt sur l’App Store.',
    'dl.rider': 'Réservez en quelques minutes', 'dl.driver': 'Conduisez et gagnez',
    'ct.kicker': 'Contact', 'ct.title': 'Parlons-en.', 'ct.lead': 'Une question sur une course, sur la conduite avec Vela ou un partenariat ? Envoyez-nous un message, notre équipe vous répondra par e-mail.',
    'ct.r': 'Passagers et chauffeurs', 'ct.rd': 'Pour une course, utilisez Aide dans l’application : c’est le moyen le plus rapide.',
    'ct.b': 'Entreprises et partenaires', 'ct.bd': 'Des courses pour vos employés et vos invités, ou des partenariats de flotte.',
    'ct.c': 'Nouvelles villes', 'ct.cd': 'Vous voulez Vela dans votre ville ? Dites-le-nous.',
    'f.name': 'Nom', 'f.email': 'E-mail', 'f.topic': 'Sujet', 'f.t1': 'Je suis passager', 'f.t2': 'Je veux conduire', 'f.t3': 'Entreprise ou partenariat', 'f.t4': 'Presse', 'f.t5': 'Autre chose', 'f.msg': 'Message', 'f.send': 'Envoyer',
    'f.ok': 'Merci ! Votre message a bien été envoyé. Nous vous répondrons par e-mail.', 'f.err': 'Le message n’a pas pu être envoyé. Réessayez dans un instant.',
    'ft.about': 'Des courses sûres et fiables à Djibouti, en Éthiopie et en Somalie.', 'ft.co': 'Entreprise', 'ft.help': 'Assistance', 'ft.legal': 'Mentions légales', 'ft.privacy': 'Politique de confidentialité', 'ft.terms': 'Conditions d’utilisation',
  };
  const EN_EXTRA = { 'f.ok': 'Thank you! Your message was sent. We’ll reply by email.', 'f.err': 'Your message couldn’t be sent. Please try again in a moment.' };

  const english = new Map();
  $$('[data-i18n]').forEach((el) => english.set(el, el.textContent));
  $$('[data-i18n-html]').forEach((el) => english.set(el, el.innerHTML));
  let lang = 'en';
  const t = (key) => (lang === 'fr' && FR[key]) || EN_EXTRA[key] || key;

  function setLang(next) {
    lang = next === 'fr' ? 'fr' : 'en';
    document.documentElement.lang = lang;
    $$('[data-i18n]').forEach((el) => { el.textContent = lang === 'fr' && FR[el.dataset.i18n] ? FR[el.dataset.i18n] : english.get(el); });
    $$('[data-i18n-html]').forEach((el) => { el.innerHTML = lang === 'fr' && FR[el.dataset.i18nHtml] ? FR[el.dataset.i18nHtml] : english.get(el); });
    $$('[data-lang]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.lang === lang)));
    try { localStorage.setItem('vela-lang', lang); } catch { /* private mode */ }
  }
  $$('[data-lang]').forEach((b) => b.addEventListener('click', () => setLang(b.dataset.lang)));
  let saved = null;
  try { saved = localStorage.getItem('vela-lang'); } catch { /* private mode */ }
  const wanted = saved || ((navigator.language || '').toLowerCase().startsWith('fr') ? 'fr' : 'en');
  if (wanted !== 'en') setLang(wanted);

  // ---- Contact form ------------------------------------------------------
  const form = $('#contact-form');
  if (form) {
    const msg = $('#form-msg');
    const show = (ok, text) => { msg.hidden = false; msg.className = `form-msg ${ok ? 'ok' : 'err'}`; msg.textContent = text; };
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(form));
      const button = $('button[type=submit]', form);
      button.disabled = true;
      try {
        const res = await fetch('/api/public/contact', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || t('f.err'));
        form.reset();
        show(true, t('f.ok'));
      } catch (err) {
        // Server messages are in English; fall back to the translated generic message in French.
        show(false, lang === 'fr' ? t('f.err') : (err.message || t('f.err')));
      } finally {
        button.disabled = false;
      }
    });
  }
})();
