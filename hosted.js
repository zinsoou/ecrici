/* Ecrici hosted layer: accounts, owner approval, subscription check, cloud sync.
   Does nothing until config.js is filled in (then the app stays a plain offline notebook). */
(function () {
"use strict";
const hideStyle = document.getElementById("lg-hide");
const CFG = window.ECRICI || {};
if (!CFG.url || !CFG.key || /PASTE|COLLEZ/i.test(CFG.url + CFG.key)) { if (hideStyle) hideStyle.remove(); return; }
const BASE = CFG.url.replace(/\/+$/, "");
const K = { sess: "ecrici-session", acct: "ecrici-acct", owner: "ecrici-owner", sync: "ecrici-synced", base: "ecrici-baseqty" };

/* ---------- tiny helpers ---------- */
const lsGet = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };
const lsDel = k => { try { localStorage.removeItem(k); } catch (e) {} };
const jget = k => { try { return JSON.parse(lsGet(k)); } catch (e) { return null; } };
const todayUTC = () => new Date().toISOString().slice(0, 10);
const daysFrom = iso => Math.round((new Date(iso + "T12:00:00Z") - new Date(todayUTC() + "T12:00:00Z")) / 86400000);
let langTouched = false;
const cLang = c => { try { return (COUNTRIES[c] && COUNTRIES[c].lang) === "en" ? "en" : "fr"; } catch (e) { return "fr"; } };
const PW_COMMON = ["password","passw0rd","motdepasse","azerty","azertyui","qwerty","qwertyui","admin","welcome","iloveyou","ecrici","bienvenue","abc123","letmein"];
function pwProblem(pw, phone) {
  const p = String(pw || ""), low = p.toLowerCase(), digits = String(phone || "").replace(/\D/g, "");
  if (p.length < 8) return true;
  if (new Set(p).size < 4) return true;
  if (!/[a-z]/i.test(p) || !/\d/.test(p)) return true;
  const seq = "0123456789012345678901234567890 abcdefghijklmnopqrstuvwxyz";
  for (let i = 0; i + 6 <= low.length; i++) { const w = low.slice(i, i + 6); if (seq.includes(w) || seq.includes([...w].reverse().join(""))) return true; }
  if (PW_COMMON.some(w => low.includes(w) && low.length <= w.length + 4)) return true;
  if (digits.length >= 6 && p.replace(/\D/g, "").includes(digits.slice(-6))) return true;
  return false;
}
const langInit = () => { try { if (!localStorage.getItem("ecrici-lang-init")) { localStorage.setItem("ecrici-lang-init", "1"); if (/^en/i.test(navigator.language || "") && S && S.shop && S.shop.lang === "fr" && S.shop.name === "Ma Boutique") S.shop.lang = "en"; } } catch (e) {} };
const lang = () => ((S && S.shop && S.shop.lang) === "en" ? "en" : "fr");

/* ---------- network ---------- */
async function http(path, o) {
  o = o || {};
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 15000);
  const h = { apikey: CFG.key, "Content-Type": "application/json" };
  if (o.token) h.Authorization = "Bearer " + o.token;
  Object.assign(h, o.headers || {});
  let r;
  try { r = await fetch(BASE + path, { method: o.method || "GET", headers: h, body: o.body ? JSON.stringify(o.body) : undefined, signal: ctl.signal, cache: "no-store" }); }
  catch (e) { clearTimeout(to); const x = new Error("offline"); x.offline = true; throw x; }
  clearTimeout(to);
  let j = null; try { j = await r.json(); } catch (e) {}
  return { ok: r.ok, status: r.status, json: j };
}
const httpErr = r => { const e = new Error("http " + r.status); e.status = r.status; e.json = r.json; return e; };
const authErr = () => { const e = new Error("auth"); e.auth = true; return e; };

let sess = jget(K.sess), refreshing = null;
let shopId = null, member = null, teamOk = true; window.__member = null;
let lid = null, branches = [], multiOk = false, ledgerName = null, branchBlocked = false;
const ledShop = x => ledgerName ? Object.assign({}, x, { name: ledgerName }) : x;
const setMember = info => { member = info && info.role === "employee" ? { id: "member", name: info.name || "", role: "staff" } : null; window.__member = member; };
function setSess(j) {
  sess = { access: j.access_token, refresh: j.refresh_token, exp: Date.now() + (j.expires_in || 3600) * 1000, uid: (j.user && j.user.id) || (sess && sess.uid) };
  lsSet(K.sess, JSON.stringify(sess));
}
function clearSession() { sess = null; lsDel(K.sess); }
async function token() {
  if (!sess) throw authErr();
  if (sess.exp - Date.now() > 60000) return sess.access;
  if (!refreshing) {
    refreshing = (async () => {
      const r = await http("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: sess.refresh } });
      if (r.ok) { setSess(r.json); return; }
      if (r.status >= 400 && r.status < 500) { clearSession(); throw authErr(); }
      throw httpErr(r);
    })().finally(() => { refreshing = null; });
  }
  await refreshing;
  return sess.access;
}
async function api(path, o) {
  for (let i = 0; i < 2; i++) {
    const tk = await token();
    const r = await http(path, Object.assign({}, o, { token: tk }));
    if (r.status === 401) { if (i === 0) { sess.exp = 0; continue; } clearSession(); throw authErr(); }
    return r;
  }
}

/* ---------- phone number = login ---------- */
function canon(country, raw) {
  const cc = COUNTRIES[country].cc; raw = String(raw || ""); let d = raw.replace(/\D/g, "");
  if (/^\s*(\+|00)/.test(raw)) { d = d.replace(/^00/, ""); if (country === "BJ" && d.startsWith("229") && d.length === 13 && d.slice(3, 5) === "01") d = "229" + d.slice(5); return d; }
  if (d.startsWith(cc) && d.length >= cc.length + 8) return d;
  if (country === "BJ") { if (d.length === 10 && d.startsWith("01")) d = d.slice(2); return cc + d; }
  return cc + (COUNTRIES[country].keep0 ? d : d.replace(/^0+/, ""));
}
const emailOf = id => id + "@" + (CFG.emailDomain || "ecrici.app");

/* ---------- words ---------- */
const PRICES = { BJ:["FCFA",1000,700], TG:["FCFA",1000,700], CI:["FCFA",1000,700], SN:["FCFA",1000,700], BF:["FCFA",1000,700], ML:["FCFA",1000,700], NE:["FCFA",1000,700], CM:["FCFA",1000,700],
  NG:["\u20a6",2500,2000,1], GH:["GH\u20b5",20,15,1], KE:["KSh",250,150,1], ZA:["R",30,20,1], RW:["RWF",2500,1500], TZ:["TZS",4500,3000], UG:["UGX",6500,4500], GA:["FCFA",1000,700], CG:["FCFA",1000,700], CD:["FC",3800,2600], GN:["GNF",14500,10000], TD:["FCFA",1000,700], CF:["FCFA",1000,700], GQ:["FCFA",1000,700], MR:["MRU",60,40], MA:["MAD",17,12], DZ:["DA",230,160], TN:["TND",5,4], EG:["EGP",90,60], MG:["Ar",7500,5200], ET:["ETB",270,190], ZM:["ZMW",35,25], ZW:["US$",2,1.5,1], SL:["Le",35,25,1], LR:["L$",260,180,1], GM:["D",120,85,1], BI:["FBu",5000,3500], DJ:["Fdj",290,200] };
const priceOf = cc => { const o = (CFG.prices && CFG.prices[cc]) || {}, d = PRICES[cc] || PRICES.BJ; return { cur: o.cur || d[0], base: Number(o.base) || d[1], extra: Number(o.extra) || d[2], pre: o.pre != null ? !!o.pre : !!d[3] }; };
const fmtMoney = (n, cc, l) => { const p = priceOf(cc), s = String(n).replace(/\B(?=(\d{3})+(?!\d))/g, l === "fr" ? "\u202f" : ","); return p.pre ? p.cur + s : s + " " + p.cur; };
const curCountry = () => { try { if (typeof S !== "undefined" && S && S.shop && S.shop.country && PRICES[S.shop.country] && gateKind !== "auth" && gateKind !== "loading") return S.shop.country; } catch (e) {} return form.country; };
const G = {
  fr: {
    tag: "Le cahier de votre activité : ventes, crédits et reçus, même sans internet.",
    login: "Se connecter", signup: "Créer mon compte", have: "J'ai déjà un compte", nohave: "Nouveau ? Créer un compte",
    shop: "Nom de votre activité", shopn: "Votre nom ou nom de votre activité", e_name2: "Écrivez votre nom ou le nom de votre activité.", country: "Pays", phone: "Numéro de téléphone", pw: "Mot de passe (8 caractères ou plus, lettres et chiffres)", pw_login: "Mot de passe", show: "Afficher le mot de passe",
    wait: "Un instant…", offline: "Pas de connexion internet. Connectez-vous une première fois avec internet.",
    e_creds: "Numéro ou mot de passe incorrect.", e_exists: "Ce numéro a déjà un compte. Connectez-vous.", e_weak: "Choisissez un mot de passe plus fort : 8 caractères minimum avec des lettres et des chiffres, sans suite comme 12345678 ni votre numéro.",
    e_rate: "Trop d'essais. Réessayez dans quelques minutes.", e_phone: "Numéro de téléphone invalide.", e_name: "Écrivez le nom de votre activité.",
    e_email: "Le serveur refuse ce numéro (voir le guide de lancement).", e_other: "Erreur. Réessayez.", e_confirm: "Compte créé, mais le serveur demande une confirmation. Voir le guide.",
    pend_t: "Compte créé", pend_p: n => `Votre compte « ${n} » attend l'approbation. Écrivez-nous sur WhatsApp pour l'activer.`,
    blk_t: "Votre abonnement est terminé", blk_p: "Vos données sont en sécurité sur ce téléphone. Réactivez pour tout rouvrir.", blk_off: "En pause tant que l'abonnement est terminé :", blk_it: [["🌐", "Site web", "Hors ligne pour vos clients"], ["📒", "Cahier", "Verrouillé jusqu'au renouvellement"], ["🧾", "Reçus", "En pause"], ["🛍️", "Ecrici Market", "Votre boutique est masquée"]], blk_btn: p => p ? "Réactiver ma boutique · " + p : "Réactiver ma boutique", blk_note: "Payez par Mobile Money. Aucun prélèvement automatique.", blk_chk: "J'ai payé : vérifier",
    del_btn: "Supprimer mon compte", del_t: "Supprimer mon compte", del_p: "Cette action est définitive. Votre compte, toutes vos boutiques, vos clients, produits, ventes et les connexions de vos employés seront effacés de nos serveurs et de ce téléphone. L'abonnement déjà payé n'est pas remboursé.", del_bk: "Sauvegarder mes données d'abord", del_pw: "Votre mot de passe", del_word: "Écrivez SUPPRIMER pour confirmer", del_key: "SUPPRIMER", del_go: "Supprimer définitivement", del_no: "Annuler", del_bad: "Mot de passe incorrect.", del_miss: "Écrivez SUPPRIMER et votre mot de passe.", del_fail: "Impossible de supprimer pour le moment. Vérifiez internet et réessayez.", del_ok: "Compte supprimé.",
    wa: "Écrire sur WhatsApp", check: "Vérifier maintenant", out: "Se déconnecter", backup: "Sauvegarder mes données",
    off_t: "Pas de connexion", off_p: "Impossible de vérifier votre abonnement pour l'instant. Réessayez avec internet.", retry: "Réessayer",
    err_t: "Compte introuvable", err_p: "Votre compte n'est pas encore prêt. Réessayez dans un instant.",
    chpw: "Changer le mot de passe", npw: "Nouveau mot de passe", npw2: "Répétez le mot de passe", chpw_go: "Enregistrer le mot de passe", chpw_ok: "Mot de passe changé", chpw_mismatch: "Les deux mots de passe sont différents.", chpw_weak: "Mot de passe trop faible : 8 caractères minimum avec des lettres et des chiffres, sans suite comme 12345678.", chpw_fail: "Impossible pour le moment. Réessayez avec internet.", chpw_login: "Pour votre sécurité, déconnectez-vous puis reconnectez-vous avant de changer le mot de passe.",
    join_t: "Rejoindre une équipe", code: "Code d'invitation", join_go: "Rejoindre", have_join: "J'ai un code d'invitation", join_hint: "Le propriétaire vous a invité. Créez votre connexion.", e_invite: "Invitation invalide ou expirée. Demandez un nouveau lien au propriétaire.", e_hasshop: "Ce numéro a déjà sa propre boutique. Utilisez un autre numéro.", nolink_t: "Connexion non liée à une boutique", nolink_p: "Cet accès n'est lié à aucune boutique, ou le propriétaire l'a retiré. Demandez un nouveau lien d'invitation.", emp_blk_t: "Abonnement terminé", emp_blk_p: "L'abonnement de la boutique est terminé. Demandez au propriétaire de le renouveler.",
    tl_t: "Employés avec leur propre connexion", tl_p: "Invitez un employé : il crée sa propre connexion sur son téléphone, sans votre mot de passe. Vous pouvez le retirer à tout moment.", tl_name: "Nom de l'employé", tl_go: "Créer l'invitation", tl_pend: "Invitations en attente (valables 48 h)", tl_team: "Employés", tl_none: "Aucun employé pour l'instant.", tl_wa: "Envoyer par WhatsApp", tl_copy: "Copier le lien", tl_cancel: "Annuler", tl_remove: "Retirer", tl_rm_q: "Retirer cet employé ? Sa connexion sera supprimée.", tl_err: "Impossible pour le moment. Réessayez.", tl_full: "Maximum 10 employés et invitations.", tl_plan: "L'abonnement doit être actif pour inviter.", tl_msg: (shop, name, link) => `Bonjour ${name}, je vous invite à rejoindre ${shop} sur Ecrici. Ouvrez ce lien et créez votre connexion : ${link}`, copied: "Lien copié",
    sh_t: "Mes activités", sh_chip: "Activités", sh_p: "Gérez plusieurs activités ou adresses avec un seul compte. Chacune a ses propres clients, produits et cahier.", sh_price: p => `Chaque activité en plus : ${p} par mois.`, sh_manage: "Voir mes boutiques", sh_add: "Ajouter une boutique", sh_name: "Nom de la nouvelle boutique", sh_go: "Demander l'ajout", sh_close: "Fermer", sh_back: "Retour", sh_open: "Ouvrir", sh_cur: "Boutique ouverte", sh_pend: "En attente d'activation", sh_susp: "Suspendue", sh_all: "Vue d'ensemble de toutes les boutiques", sh_sent: "Demande envoyée. Écrivez-nous sur WhatsApp pour activer la boutique.", sh_wa: (n, s, p) => `Bonjour, je souhaite ajouter la boutique « ${n} » à mon compte Ecrici (${s}, +${p}).`, sh_err: "Impossible pour le moment. Réessayez.", sh_plan: "L'abonnement doit être actif pour ajouter une boutique.", sh_max: "Nombre maximum de boutiques atteint.", sh_pending_max: "Deux demandes sont déjà en attente. Attendez leur activation.", ov_t: "Toutes les boutiques", ov_today: "Ventes du jour", ov_month: "Ventes du mois", ov_owed: "À recevoir (crédits)", ov_all_today: "Total ventes du jour", ov_skip: n => `${n} boutique(s) pas encore synchronisée(s).`, tl_branch: "Boutique de l'employé",
    hero_h: "Votre cahier de ventes et votre boutique en ligne, dans une seule application.", hero_p: "Suivez vos ventes, vos crédits et vos reçus, et recevez des commandes sur votre propre page. Même sans internet.", hero_b: ["Ventes, dépenses et bénéfice en un coup d'œil", "Reçus PDF envoyés sur WhatsApp", "Votre boutique en ligne avec commandes directes", "Abonnement mensuel simple : renouvelez quand vous voulez, sans prélèvement automatique"], ab_h: "Ecrici, le cahier de votre activité", ab_p: "Ecrici est une application simple pour les petites entreprises (commerces, services, hôtels, locations…) : notez vos ventes ou paiements, suivez les crédits de vos clients, gérez votre stock si besoin et envoyez des reçus PDF sur WhatsApp. Elle fonctionne même sans internet.",
    ab_li: ["Ventes et reçus PDF au nom du client", "Crédits et dettes des clients avec rappels WhatsApp", "Stock de produits et services", "Bilan du jour et du mois : ventes, dépenses, bénéfice", "Plusieurs boutiques et employés avec leur propre accès", "Marche sur téléphone, tablette et ordinateur"],
    faq_h: "Questions fréquentes",
    faq: [["Ecrici marche-t-il sans internet ?", "Oui. Vous continuez à vendre sans réseau. Tout est enregistré sur le téléphone puis synchronisé avec votre compte dès que vous avez internet."], ["Puis-je envoyer les reçus sur WhatsApp ?", "Oui, chaque vente produit un reçu ou une facture PDF que vous envoyez en un geste."], ["Combien coûte Ecrici ?", "À partir de 1 000 FCFA par mois. Vous préparez votre boutique gratuitement ; selon votre pays, vous avez un essai gratuit ou vous payez pour la mettre en ligne. Chaque boutique en plus coûte un peu plus."], ["Puis-je gérer plusieurs boutiques et des employés ?", "Oui. Chaque boutique a ses propres livres et chaque employé a sa propre connexion."], ["Puis-je supprimer mon compte ?", "Oui, à tout moment. Dans l'application : Réglages, Compte, « Supprimer mon compte ». Votre compte et toutes vos données sont effacés de nos serveurs. Faites une sauvegarde avant."]],
    biz_l: "Choisissez votre type d'activité", biz_h: "Choisissez la catégorie qui décrit le mieux votre activité. Toute l'application s'adapte.", e_biz: "Touchez votre activité ci-dessus pour continuer.", biz_shop: "Boutique / supermarché / commerce", biz_electronics: "Électronique (téléphones, ordinateurs, TV, groupes électrogènes)", biz_pharmacy: "Pharmacie", biz_food: "Restaurant / bar / alimentation", biz_beauty: "Salon / coiffure / beauté", biz_health: "Clinique / hôpital / laboratoire", biz_school: "École / formation", biz_repair: "Artisans et réparations (plombier, électricien, garage, couture…)", biz_travel: "Voyages & tourisme", biz_services: "Autres services", biz_rent: "Location (propriétaire)", biz_hotel: "Hôtel / auberge",
    pd_t: "Soyez payé directement", pd_p: "Ajoutez votre Mobile Money ou votre compte bancaire pour que vos clients puissent vous payer.", pd_b: "Le faire maintenant",
    ad_t: "🎉 Votre boutique est en ligne", ad_p: "Votre adresse web :", ad_cp: "Copier", ad_cpd: "Copié ✓", ad_wa: "Partager sur WhatsApp", ad_cu: "Personnaliser mon adresse", ad_cuh: "Si vous la modifiez, partagez ensuite la nouvelle adresse.", ad_qr: "Enregistrer le QR code", ad_qrh: "Imprimez-le pour votre comptoir : vos clients le scannent et ouvrent votre boutique.", ad_msg: (n, u) => "Notre boutique " + n + " est en ligne 👉 " + u + "\nCommandez directement sur WhatsApp !",
    inst: "Installer l'application", f_plan: "Abonnement :", f_help: "Besoin d'aide ? WhatsApp", f_priv: "Confidentialité", f_terms: "Conditions d'utilisation", f_mkt: "Vous cherchez à acheter ? Parcourir Ecrici Market", ios_t: "Sur iPhone : ouvrez ce site dans Safari, touchez ••• (en bas à droite) ou le bouton Partager (carré avec flèche), touchez Partager, puis faites défiler et touchez « Sur l'écran d'accueil ».",  rf_t: "Parrainez un ami", rf_p: g => `Présentez Ecrici à un commerçant. Quand il fait son premier paiement, vous gagnez 2 semaines gratuites et lui 1 semaine gratuite. Il écrit votre numéro dans « Recommandé par » ou ouvre votre lien.`, rf_copy: "Copier mon lien", rf_wa: "Envoyer sur WhatsApp", rf_msg: (l) => `Bonjour 😊 J'utilise Ecrici pour gérer mes ventes, mes crédits et mon stock. Essayez-le : ${l}`, pay_btn: "Abonnement : payer ou renouveler", pay_t: "Abonnement Ecrici", pay_len: "Choisissez la durée", pay_m1: "1 mois", pay_m3: "3 mois", pay_m12: "12 mois", pay_to: a => `Envoyez ${a} à :`, pay_nodet: "Écrivez-nous sur WhatsApp pour recevoir les détails de paiement.", pay_ref: "Référence du paiement ou nom de l'expéditeur", pay_go: "J'ai payé", pay_cp: "Copier les détails", pay_cpd: "Copié", pay_wa: "Écrire sur WhatsApp", pay_fp: a => "Payer " + a + " par Mobile Money", pay_oth: "Payer manuellement", pay_more: "Plus de moyens de payer", ex_pay_b: a => "Payer " + a + " et activer", ex_t_branch: "Activer la boutique en plus", ex_p_branch: "Une boutique en plus, pour 1 mois.", ex_t_promo: "Promouvoir ma boutique", ex_p_promo: "Apparaissez en haut du Marché et recevez plus de visites.", ex_feat: "Page en vedette", ex_feat_p: "Votre page passe en premier dans votre ville, marquée Sponsorisé.", ex_boost: "Mettre des produits en avant", ex_boost_p: "Choisissez jusqu'à 3 articles à montrer en premier dans les produits populaires.", ex_days: n => n + " jours", ex_need: "La page en vedette demande le badge Vérifié et un logo.", ex_pick: "Touchez jusqu'à 3 articles :", ex_ok_branch: "Votre boutique en plus est active pour 1 mois.", ex_ok_ai: "Merci ! Vos messages supplémentaires pour l'assistant sont actifs.", ai_t: "Assistant IA : plus de messages", ai_p: "Votre assistant répond à vos clients 24h/24. Choisissez le nombre de messages par mois.", ai_msgs: n => n + " messages / mois", ai_30: "Valable 30 jours, renouvelable.", ex_ok_feat: "Votre page est en vedette.", ex_ok_boost: "Vos articles sont mis en avant.", su_h: "Préparons votre boutique !", su_d: "Nous ajoutons vos produits et leurs photos, organisons votre catalogue et ajoutons votre logo. Votre boutique en ligne sera prête à partager avec vos clients.", su_btn: "Préparer ma boutique", su_later: "Plus tard", su_back: a => "← Retour", su_pick: "Préparez ma boutique pour moi", su_ok_h: "Voulez-vous que nous remplissions votre boutique ?", su_ok_p: p => "Nous ajoutons vos produits, vos photos et votre logo. " + p + ", avec 1 mois d'Ecrici en plus.", su_ok_no: "Non merci, je m'en occupe", su_inc: "Ce qui est inclus", su_l1: n => "Une boutique en ligne à votre image", su_l2: n => "Nous ajoutons jusqu'à " + n + " de vos produits avec leurs photos et leurs prix", su_l3: "Catalogue organisé", su_l4: "Votre logo ajouté (pas de logo ? nous créons un logo et une bannière simples)", su_l5: "Boutique prête à partager avec vos clients", su_l6: "1 mois d'abonnement Ecrici avec accès complet", su_ex: (n, p) => "Plus de " + n + " produits ? " + p + " par produit en plus.", su_extra: "Produits en plus", su_each: p => p + " chacun", su_total: "Total", su_ord: "Votre commande de mise en place", su_s1: "Paiement confirmé", su_s2: "Produits reçus", su_s3: "Préparation de la boutique en cours", su_s4: "Boutique prête", su_m_paid: "Merci ! Écrivez-nous sur WhatsApp pour envoyer vos produits, vos photos et votre logo.", su_m_sub: "Nous avons reçu vos produits. Nous commençons très bientôt.", su_work: "Nous préparons votre boutique. Nous vous écrivons sur WhatsApp dès qu'elle est prête.", su_ready: "Votre boutique est prête ✓", su_wa: "Nous écrire sur WhatsApp", su_wa_msg: (n, p, e) => "Bonjour, j'ai commandé la mise en place de ma boutique Ecrici" + (e ? " (+" + e + " produits)" : "") + ". Boutique : " + n + (p ? " (" + p + ")" : "") + ". Je vous envoie mes produits, photos et logo ici.", pay_save: "2 mois offerts", ex_t_setup: "Mise en place de ma boutique", ex_p_setup: "Nous créons votre boutique pour vous : vos produits avec photos et prix, votre logo et votre première affiche. Paiement unique.", ex_p_setup2: "Après le paiement, nous vous écrivons sur WhatsApp pour récupérer vos photos et prix.", ex_ok_setup: "Paiement confirmé. Votre boutique est active pour 1 mois. Dernière étape : écrivez-nous sur WhatsApp pour envoyer vos produits.", ex_e_setup: "Vous avez déjà une demande en cours. Nous vous écrivons sur WhatsApp.", st_t: "Mise en place par nous", st_p: "Pas le temps ? Nous ajoutons vos produits, photos et votre logo pour vous.", st_btn: "Faire ma boutique pour moi", st_new: "Demande reçue. Nous vous écrivons sur WhatsApp.", st_prog: "En cours : nous préparons votre boutique.", st_done: "Terminé ✓ Votre boutique est prête.", st_again: "Refaire une demande", ex_e_city: "Cette ville a déjà 5 pages en vedette. Réessayez plus tard.", ex_e_plan: "Renouvelez d'abord votre abonnement Ecrici.", ex_e_el: "La page en vedette demande le badge Vérifié et un logo.", ex_e_items: "Choisissez au moins un article.", ex_renew: "Renouveler", ex_until: d => "jusqu'au " + d, ex_active: d => "En vedette jusqu'au " + d, ex_boosted: "Articles en avant", ex_open: "Promouvoir", bx_h1: "1. Choisissez un produit", bx_h2: "2. Choisissez un forfait", bx_h3: "Aperçu sur Ecrici Market", bx_none: "Aucun produit éligible. Ajoutez un produit avec une photo.", bx_nophoto: "Ajoutez d'abord une photo", bx_on: d => "En avant jusqu'au " + d, bx_spn: "Sponsorisé", bx_live: "Mettez d'abord votre page en ligne (Ma page).", bx_note: "Un produit par paiement. Vous pouvez en promouvoir plusieurs : chacun a ses dates et ses statistiques.", bx_e_pkg: "Ce forfait n'est plus disponible. Fermez et réessayez.", bx_e_limit: "5 produits en avant au maximum en même temps.", mp_t: "Mes promotions de produits", mp_past: "Terminées", st_active: "En cours", st_pending: "En attente", st_paused: "En pause", st_suspended: "Suspendue", st_expired: "Terminée", st_refunded: "Remboursée", st_cancelled: "Annulée", mp_left: n => n + " j restants", mp_dates: (a, b) => "Du " + a + " au " + b, mp_imp: "Affichages", mp_vw: "Vues", mp_clk: "Clics", mp_wa: "WhatsApp", mp_view: "Voir", mp_renew: "Renouveler", mp_note: "Chaque visiteur est compté une seule fois par jour.", mp_pend: "Paiement en attente de confirmation.", pay_oth2: "Autres moyens de payer (carte, Wave, Orange)", pay_dp: a => "Payer " + a, op_l: "Votre opérateur", ph_l: "Numéro Mobile Money", ph_h: "La demande de paiement sera envoyée à ce numéro.", ph_bad: "Entrez un numéro Mobile Money valide.", op_bad: "Choisissez votre opérateur.", w_t: "Confirmez sur votre téléphone", w_p: "Une demande de paiement vient d'être envoyée à votre téléphone. Saisissez votre code secret Mobile Money pour confirmer.", w_cancel: "Annuler", push_fail: "Impossible d'envoyer la demande à ce numéro. Vérifiez le numéro et l'opérateur, ou utilisez « Autres moyens de payer ».", fp_ok_t: "Paiement reçu ✓", fp_ok_p: d => "Votre Ecrici est actif jusqu'au " + d + ". Merci !", fp_wait_t: "Paiement pas encore confirmé", fp_wait_p: "Si vous avez payé, votre compte s'active automatiquement en quelques minutes. Rouvrez Ecrici dans un instant.", fp_no_t: "Paiement non terminé", fp_no_p: "Aucun argent n'a été prélevé. Vous pouvez réessayer quand vous voulez.", pay_ok_t: "Merci !", pay_ok_p: "Nous vérifions votre paiement. Votre abonnement sera activé dans les 24 heures, souvent bien plus vite.", pay_chk: "Actualiser", pay_cls: "Fermer", pay_fail: "Envoi impossible. Vérifiez la connexion et réessayez.", pay_msg: (n, p, a, m) => `Bonjour, j'ai payé mon abonnement Ecrici (${m} mois, ${a}) pour la boutique ${n} (${p}).`, ref_l: "Recommandé par (facultatif)", ref_h: "Nom ou numéro de la personne qui vous a présenté Ecrici.", hint_name: "Écrivez en MAJUSCULES, ex : KOFI FASHION", hint_phone: "Chiffres seulement, sans le +. Ex :",  forgot: "Mot de passe oublié ? WhatsApp", terms_a: "En créant un compte, vous acceptez les", terms_b: "conditions d'utilisation", terms_d: "et la", terms_e: "politique de confidentialité", terms_c: ": pas d'arnaque ni d'articles illégaux. Ecrici peut désactiver une page signalée.", wa_pw: p => `Bonjour, j'ai oublié mon mot de passe Ecrici. Mon numéro : ${p}`,
    wa_new: (n, p) => `Bonjour, je viens de créer mon compte Ecrici pour la boutique ${n} (${p}). Merci de l'activer.`,
    wa_renew: (n, p) => `Bonjour, je souhaite renouveler mon abonnement Ecrici pour la boutique ${n} (${p}).`,
    acct: "Compte", until: d => `Actif jusqu'au ${d}`, sync_ok: "Synchronisé", sync_wait: "En attente de connexion", logout_q: "Se déconnecter ? Les données de cette boutique seront retirées de ce téléphone (elles restent dans votre compte).",
    logout_unsynced: "Des changements ne sont pas encore envoyés. Connectez-vous à internet avant de vous déconnecter.", help: "Besoin d'aide ? WhatsApp",
    get price() { const c = curCountry(); return fmtMoney(priceOf(c).base, c, "fr") + " / mois"; }
  },
  en: {
    tag: "Your business ledger: sales, credit and receipts, even without internet.",
    login: "Log in", signup: "Create my account", have: "I already have an account", nohave: "New here? Create an account",
    shop: "Business name", shopn: "Your name or business name", e_name2: "Enter your name or business name.", country: "Country", phone: "Phone number", pw: "Password (8+ characters, letters and numbers)", pw_login: "Password", show: "Show password",
    wait: "One moment…", offline: "No internet connection. Log in the first time with internet.",
    e_creds: "Wrong number or password.", e_exists: "This number already has an account. Log in.", e_weak: "Choose a stronger password: at least 8 characters with letters and numbers, not a sequence like 12345678 and not your phone number.",
    e_rate: "Too many tries. Please wait a few minutes.", e_phone: "Invalid phone number.", e_name: "Enter your business name.",
    e_email: "The server refused this number (see the launch guide).", e_other: "Error. Please try again.", e_confirm: "Account created, but the server asks for confirmation. See the guide.",
    pend_t: "Account created", pend_p: n => `Your account “${n}” is waiting for approval. Message us on WhatsApp to activate it.`,
    blk_t: "Your subscription has ended", blk_p: "Your data is safe on this phone. Reactivate to open everything again.", blk_off: "Paused while your subscription is ended:", blk_it: [["🌐", "Website", "Offline for your customers"], ["📒", "Ledger", "Locked until you renew"], ["🧾", "Receipts", "Paused"], ["🛍️", "Ecrici Market", "Your shop is hidden"]], blk_btn: p => p ? "Reactivate my business · " + p : "Reactivate my business", blk_note: "Pay with Mobile Money. No automatic charge.", blk_chk: "I have paid, check",
    del_btn: "Delete my account", del_t: "Delete my account", del_p: "This cannot be undone. Your account, all your shops, customers, products, sales and your employees' logins will be erased from our servers and from this phone. A subscription you already paid is not refunded.", del_bk: "Back up my data first", del_pw: "Your password", del_word: "Type DELETE to confirm", del_key: "DELETE", del_go: "Delete for good", del_no: "Cancel", del_bad: "Wrong password.", del_miss: "Type DELETE and your password.", del_fail: "Could not delete right now. Check your internet and try again.", del_ok: "Account deleted.",
    wa: "Message on WhatsApp", check: "Check now", out: "Log out", backup: "Back up my data",
    off_t: "No connection", off_p: "We can't check your subscription right now. Try again with internet.", retry: "Try again",
    err_t: "Account not found", err_p: "Your account isn't ready yet. Try again in a moment.",
    chpw: "Change password", npw: "New password", npw2: "Repeat the password", chpw_go: "Save password", chpw_ok: "Password changed", chpw_mismatch: "The two passwords are different.", chpw_weak: "Password too weak: at least 8 characters with letters and numbers, no sequence like 12345678.", chpw_fail: "Not possible right now. Try again with internet.", chpw_login: "For your security, log out and log in again before changing the password.",
    join_t: "Join a team", code: "Invitation code", join_go: "Join", have_join: "I have an invitation code", join_hint: "The owner invited you. Create your login.", e_invite: "Invitation invalid or expired. Ask the owner for a new link.", e_hasshop: "This number already has its own shop. Use another number.", nolink_t: "Login not linked to a shop", nolink_p: "This login is not linked to any shop, or the owner removed it. Ask for a new invitation link.", emp_blk_t: "Plan ended", emp_blk_p: "The shop's plan has ended. Ask the owner to renew it.",
    tl_t: "Employees with their own login", tl_p: "Invite an employee: they create their own login on their phone, without your password. You can remove them at any time.", tl_name: "Employee name", tl_go: "Create invitation", tl_pend: "Pending invitations (valid 48 h)", tl_team: "Employees", tl_none: "No employees yet.", tl_wa: "Send on WhatsApp", tl_copy: "Copy link", tl_cancel: "Cancel", tl_remove: "Remove", tl_rm_q: "Remove this employee? Their login will be deleted.", tl_err: "Not possible right now. Try again.", tl_full: "Maximum 10 employees and invitations.", tl_plan: "The plan must be active to invite.", tl_msg: (shop, name, link) => `Hello ${name}, I'm inviting you to join ${shop} on Ecrici. Open this link and create your login: ${link}`, copied: "Link copied",
    sh_t: "My businesses", sh_chip: "Businesses", sh_p: "Manage several businesses or locations with one account. Each has its own customers, items and books.", sh_price: p => `Each extra business: ${p} per month.`, sh_manage: "See my shops", sh_add: "Add a shop", sh_name: "New shop name", sh_go: "Request this shop", sh_close: "Close", sh_back: "Back", sh_open: "Open", sh_cur: "Open now", sh_pend: "Waiting for activation", sh_susp: "Suspended", sh_all: "Overview of all shops", sh_sent: "Request sent. Message us on WhatsApp to activate the shop.", sh_wa: (n, s, p) => `Hello, I would like to add the shop "${n}" to my Ecrici account (${s}, +${p}).`, sh_err: "Not possible right now. Try again.", sh_plan: "The plan must be active to add a shop.", sh_max: "Maximum number of shops reached.", sh_pending_max: "Two requests are already waiting. Wait until they are activated.", ov_t: "All shops", ov_today: "Sales today", ov_month: "Sales this month", ov_owed: "To collect (credit)", ov_all_today: "Total sales today", ov_skip: n => `${n} shop(s) not synced yet.`, tl_branch: "Employee's shop",
    hero_h: "Your sales ledger and your online shop, in one app.", hero_p: "Track sales, credit and receipts, and take orders on your own shop page. Even without internet.", hero_b: ["Sales, expenses and profit at a glance", "PDF receipts sent on WhatsApp", "Your own online shop with direct orders", "Simple monthly plan: renew anytime, no automatic deductions"], ab_h: "Ecrici, your business ledger", ab_p: "Ecrici is a simple app for small businesses (shops, services, hotels, rentals…): record sales or payments, track customer credit, manage stock if you need it and send PDF receipts on WhatsApp. It works even without internet.",
    ab_li: ["Sales and PDF receipts named after the customer", "Customer credit and debts with WhatsApp reminders", "Stock of products and services", "Daily and monthly report: sales, expenses, profit", "Several shops and employees, each with their own login", "Works on phone, tablet and computer"],
    faq_h: "Frequently asked questions",
    faq: [["Does Ecrici work without internet?", "Yes. You keep selling when the network is down. Everything saves on the phone and syncs to your account when you are back online."], ["Can I send receipts on WhatsApp?", "Yes. Every sale makes a PDF receipt or invoice you can send in one tap."], ["How much does Ecrici cost?", "It starts from a low monthly price per shop, and you can set up your shop for free first (in some countries you get a free trial, in others you pay to put your page online). Extra shops cost a little more. The price for your country is shown at the bottom of this page."], ["Can I manage several shops and employees?", "Yes. Each shop has its own books and each employee has their own login."], ["Can I delete my account?", "Yes, at any time. In the app: Settings, Account, \"Delete my account\". Your account and all your data are erased from our servers. Make a backup first."]],
    pd_t: "Get paid directly", pd_p: "Add your Mobile Money or bank account so customers can pay you.", pd_b: "Do it now",
    ad_t: "🎉 Your shop is live", ad_p: "Your web address:", ad_cp: "Copy", ad_cpd: "Copied ✓", ad_wa: "Share on WhatsApp", ad_cu: "Customize my address", ad_cuh: "If you change it, share the new address afterwards.", ad_qr: "Save the QR code", ad_qrh: "Print it for your counter: customers scan it and open your shop.", ad_msg: (n, u) => "Our shop " + n + " is online 👉 " + u + "\nOrder directly on WhatsApp!",
    biz_l: "Choose your business type", biz_h: "Select the category that best describes your business. The whole app adapts to it.", e_biz: "Tap your type of business above to continue.", biz_shop: "Shop / supermarket / general trade", biz_electronics: "Electronics (phones, laptops, TVs, generators)", biz_pharmacy: "Pharmacy / chemist", biz_food: "Restaurant / bar / food", biz_beauty: "Salon / barber / beauty", biz_health: "Clinic / hospital / lab", biz_school: "School / training", biz_repair: "Artisans & repairs (plumber, electrician, garage, tailoring…)", biz_travel: "Travel & tours", biz_services: "Other services", biz_rent: "Rentals (landlord)", biz_hotel: "Hotel / guesthouse", rf_t: "Refer a friend", rf_p: g => `Introduce Ecrici to a shop owner. When they make their first payment, you get 2 free weeks and they get 1 free week. They write your number under "Referred by" or open your link.`, rf_copy: "Copy my link", rf_wa: "Send on WhatsApp", rf_msg: (l) => `Hello 😊 I use Ecrici to manage my sales, credit and stock. Give it a try: ${l}`, pay_btn: "Subscription: pay or renew", pay_t: "Ecrici subscription", pay_len: "Choose how long", pay_m1: "1 month", pay_m3: "3 months", pay_m12: "12 months", pay_to: a => `Send ${a} to:`, pay_nodet: "Message us on WhatsApp to get the payment details.", pay_ref: "Payment reference or sender name", pay_go: "I have paid", pay_cp: "Copy details", pay_cpd: "Copied", pay_wa: "Message us on WhatsApp", pay_fp: a => "Pay " + a + " by mobile money", pay_oth: "Pay manually", pay_more: "More ways to pay", ex_pay_b: a => "Pay " + a + " and activate", ex_t_branch: "Activate extra shop", ex_p_branch: "One extra shop, for 1 month.", ex_t_promo: "Promote my shop", ex_p_promo: "Show up on top in the Market and get more visits.", ex_feat: "Featured page", ex_feat_p: "Your page shows first in your city, marked Sponsored.", ex_boost: "Boost products", ex_boost_p: "Pick up to 3 items to show first in Popular products.", ex_days: n => n + " days", ex_need: "Featured needs the Verified badge and a logo.", ex_pick: "Tap up to 3 items:", ex_ok_branch: "Your extra shop is active for 1 month.", ex_ok_ai: "Thank you! Your extra assistant messages are active.", ai_t: "AI assistant: more messages", ai_p: "Your assistant answers your customers 24/7. Choose how many messages per month.", ai_msgs: n => n + " messages / month", ai_30: "Valid for 30 days, renewable.", ex_ok_feat: "Your page is Featured.", ex_ok_boost: "Your items are boosted.", su_h: "Let us set up your shop for you!", su_d: "We'll upload your products, add their photos, organize your catalogue and add your business logo. Your online shop will be ready to share with customers.", su_btn: "Get My Shop Ready", su_later: "Not now", su_back: a => "← Back", su_pick: "Set up my shop for me", su_ok_h: "Want us to fill your shop for you?", su_ok_p: p => "We add your products, photos and logo. " + p + ", with 1 more month of Ecrici included.", su_ok_no: "No thanks, I will do it myself", su_inc: "What's included", su_l1: n => "A branded online shop", su_l2: n => "We upload up to " + n + " of your products with their photos and prices", su_l3: "Organize the product catalogue", su_l4: "Add your business logo (no logo? we design a simple logo and banner for you)", su_l5: "Prepare the shop for sharing with customers", su_l6: "1 month Ecrici subscription with full access", su_ex: (n, p) => "Need more than " + n + " products? " + p + " per extra product.", su_extra: "Extra products", su_each: p => p + " each", su_total: "Total", su_ord: "Your set-up order", su_s1: "Payment confirmed", su_s2: "Products received", su_s3: "Shop setup in progress", su_s4: "Shop ready", su_m_paid: "Thank you! Message us on WhatsApp to send your products, photos and logo.", su_m_sub: "We received your products. We will start very soon.", su_work: "We are preparing your shop. We will message you on WhatsApp when it is ready.", su_ready: "Your shop is ready ✓", su_wa: "Message us on WhatsApp", su_wa_msg: (n, p, e) => "Hello, I ordered the Ecrici shop set-up" + (e ? " (+" + e + " products)" : "") + ". Shop: " + n + (p ? " (" + p + ")" : "") + ". I am sending my products, photos and logo here.", pay_save: "2 months free", ex_t_setup: "Set up my shop", ex_p_setup: "We build your shop for you: your products with photos and prices, your logo and your first poster. One-time payment.", ex_p_setup2: "After you pay, we message you on WhatsApp to collect your photos and prices.", ex_ok_setup: "Payment confirmed. Your shop is active for 1 month. Last step: message us on WhatsApp to send your products.", ex_e_setup: "You already have a request in progress. We will message you on WhatsApp.", st_t: "Set up by us", st_p: "No time? We add your products, photos and logo for you.", st_btn: "Set up my shop for me", st_new: "Request received. We will message you on WhatsApp.", st_prog: "In progress: we are preparing your shop.", st_done: "Done ✓ Your shop is ready.", st_again: "Make a new request", ex_e_city: "This city already has 5 featured pages. Try again later.", ex_e_plan: "Renew your Ecrici subscription first.", ex_e_el: "Featured needs the Verified badge and a logo.", ex_e_items: "Pick at least one item.", ex_renew: "Renew", ex_until: d => "until " + d, ex_active: d => "Featured until " + d, ex_boosted: "Boosted items", ex_open: "Promote", bx_h1: "1. Choose a product", bx_h2: "2. Choose a package", bx_h3: "Preview on Ecrici Market", bx_none: "No eligible product. Add a product with a photo.", bx_nophoto: "Add a photo first", bx_on: d => "Boosted until " + d, bx_spn: "Sponsored", bx_live: "Put your page online first (My page).", bx_note: "One product per payment. You can promote several: each has its own dates and stats.", bx_e_pkg: "This package is no longer available. Close and try again.", bx_e_limit: "A maximum of 5 boosted products at the same time.", mp_t: "My product promotions", mp_past: "Past promotions", st_active: "Active", st_pending: "Pending", st_paused: "Paused", st_suspended: "Suspended", st_expired: "Expired", st_refunded: "Refunded", st_cancelled: "Cancelled", mp_left: n => n + " days left", mp_dates: (a, b) => a + " to " + b, mp_imp: "Impressions", mp_vw: "Views", mp_clk: "Clicks", mp_wa: "WhatsApp", mp_view: "View", mp_renew: "Renew", mp_note: "Each visitor is counted once per day.", mp_pend: "Payment waiting for confirmation.", pay_oth2: "Other ways to pay (card, Wave, Orange)", pay_dp: a => "Pay " + a, op_l: "Your operator", ph_l: "Mobile Money number", ph_h: "The payment request goes to this number.", ph_bad: "Enter a valid Mobile Money number.", op_bad: "Choose your operator.", w_t: "Confirm on your phone", w_p: "A payment request was just sent to your phone. Enter your Mobile Money PIN to confirm.", w_cancel: "Cancel", push_fail: "We could not send the request to this number. Check the number and operator, or use \"Other ways to pay\".", fp_ok_t: "Payment received ✓", fp_ok_p: d => "Your Ecrici is active until " + d + ". Thank you!", fp_wait_t: "Payment not confirmed yet", fp_wait_p: "If you paid, your account activates automatically within a few minutes. Open Ecrici again shortly.", fp_no_t: "Payment not completed", fp_no_p: "No money was taken. You can try again anytime.", pay_ok_t: "Thank you!", pay_ok_p: "We are checking your payment. Your subscription will be active within 24 hours, often much sooner.", pay_chk: "Refresh", pay_cls: "Close", pay_fail: "Could not send. Check your connection and try again.", pay_msg: (n, p, a, m) => `Hello, I paid my Ecrici subscription (${m} months, ${a}) for the shop ${n} (${p}).`, ref_l: "Referred by (optional)", ref_h: "Name or number of the person who introduced you to Ecrici.", inst: "Install the app", f_plan: "Plan:", f_help: "Need help? WhatsApp", f_priv: "Privacy", f_terms: "Terms of use", f_mkt: "Looking to buy? Browse Ecrici Market", ios_t: "On iPhone: open this site in Safari, tap ••• (bottom right) or the Share button (square with an arrow), tap Share, then scroll and tap \"Add to Home Screen\".",  hint_name: "Write in CAPITAL letters, e.g. KOFI FASHION", hint_phone: "Digits only, no + sign. Example:",  forgot: "Forgot password? WhatsApp", terms_a: "By creating an account you accept the", terms_b: "terms of use", terms_d: "and the", terms_e: "privacy policy", terms_c: ": no scams or illegal items. Ecrici can turn off a reported page.", wa_pw: p => `Hello, I forgot my Ecrici password. My number: ${p}`,
    wa_new: (n, p) => `Hello, I just created my Ecrici account for the shop ${n} (${p}). Please activate it.`,
    wa_renew: (n, p) => `Hello, I would like to renew my Ecrici subscription for the shop ${n} (${p}).`,
    acct: "Account", until: d => `Active until ${d}`, sync_ok: "Synced", sync_wait: "Waiting for connection", logout_q: "Log out? This shop's data will be removed from this phone (it stays in your account).",
    logout_unsynced: "Some changes are not sent yet. Connect to the internet before logging out.", help: "Need help? WhatsApp",
    get price() { const c = curCountry(); return fmtMoney(priceOf(c).base, c, "en") + " / month"; }
  }
};
const PH = { BJ: "01 97 00 00 11", NG: "0803 123 4567", GH: "024 123 4567", KE: "0712 345 678", TG: "90 12 34 56", CI: "07 01 23 45 67", SN: "77 123 45 67", BF: "70 12 34 56", ML: "70 12 34 56", NE: "90 12 34 56", CM: "6 71 23 45 67", ZA: "082 123 4567", RW: "078 123 4567", TZ: "0712 345 678", UG: "0772 123 456", GA: "06 03 12 34", CG: "06 123 4567", CD: "0991 234 567", GN: "601 12 34 56", TD: "63 01 23 45", CF: "70 01 23 45", GQ: "222 123 456", MR: "22 12 34 56", MA: "06 50 12 34 56", DZ: "0551 23 45 67", TN: "20 123 456", EG: "010 01234567", MG: "032 12 345 67", ET: "091 123 4567", ZM: "095 5123456", ZW: "071 234 5678", SL: "076 123456", LR: "077 012 3456", GM: "301 2345", BI: "79 56 12 34", DJ: "77 83 10 01" };
const g = (k, ...a) => { const v = G[lang()][k]; return typeof v === "function" ? v(...a) : v; };

/* ---------- gate (full-screen screen shown until the account is valid) ---------- */
const css = document.createElement("style");
css.textContent = `#lg-gate{position:fixed;inset:0;z-index:9999;overflow:auto;background:var(--paper);color:var(--ink);font-family:var(--font-body);padding:calc(18px + env(safe-area-inset-top,0px)) 16px calc(24px + env(safe-area-inset-bottom,0px))}
#lg-gate .lg-wrap{max-width:420px;margin:0 auto;display:grid;gap:14px}
#lg-gate .lg-about{margin-top:18px;padding-top:16px;border-top:1px solid var(--line);color:var(--ink)}#lg-gate .lg-about h2{font-size:18px;margin:0 0 6px}#lg-gate .lg-about h3{font-size:16px;margin:16px 0 4px;font-family:var(--font-display)}#lg-gate .lg-about details{border-top:1px solid var(--line)}#lg-gate .lg-about details:last-of-type{border-bottom:1px solid var(--line)}#lg-gate .lg-about summary{list-style:none;cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 2px;font-size:14.5px;font-weight:600;color:var(--ink)}#lg-gate .lg-about summary::-webkit-details-marker{display:none}#lg-gate .lg-about summary::after{content:"";flex:none;width:8px;height:8px;border-right:2px solid var(--muted);border-bottom:2px solid var(--muted);transform:rotate(45deg);transition:transform .15s;margin-right:4px}#lg-gate .lg-about details[open] summary::after{transform:rotate(-135deg)}#lg-gate .lg-about details p{padding:0 2px 12px}#lg-gate .lg-about p,#lg-gate .lg-about li{font-size:14px;line-height:1.5;color:var(--muted);margin:0}#lg-gate .lg-about ul{margin:8px 0 0;padding-left:18px;display:grid;gap:3px}
#lg-gate h1{font-family:var(--font-display);font-size:30px;margin:10px 0 0;letter-spacing:-.5px}
#lg-gate h2{font-family:var(--font-display);font-size:20px;margin:0}
#lg-gate .bzg{display:grid;grid-template-columns:1fr 1fr;gap:8px}#lg-gate .bzc{display:flex;flex-direction:column;align-items:flex-start;gap:2px;text-align:left;padding:11px 12px;border:1.5px solid var(--line);border-radius:14px;background:var(--card);color:var(--ink);font:inherit;cursor:pointer;min-height:96px}#lg-gate .bzc i{font-style:normal;font-size:22px;line-height:1.1}#lg-gate .bzc b{font-size:14px;line-height:1.2}#lg-gate .bzc small{font-size:11.5px;line-height:1.25;color:var(--muted)}#lg-gate .bzc[aria-pressed="true"]{border-color:var(--primary,#2447D6);background:var(--card);box-shadow:0 0 0 2px var(--primary,#2447D6) inset}#lg-gate .bzc:focus-visible{outline:2px solid var(--primary,#2447D6);outline-offset:2px}
#lg-gate .lg-tag{color:var(--muted);margin:0;font-size:15px}
#lg-gate .lg-top{display:flex;justify-content:flex-end}
#lg-gate .lg-watch{display:flex;align-items:center;justify-content:center;gap:10px;padding:12px 16px;border:1px solid var(--line);border-radius:14px;background:var(--card);color:var(--ink);font-weight:600;font-size:15px;text-decoration:none}#lg-gate .lg-watch i{display:grid;place-items:center;width:28px;height:28px;border-radius:50%;background:var(--brand,#1B33A8);color:#fff;font-style:normal;font-size:12px}#lg-gate .lg-watch small{font-weight:500;color:var(--muted)}#lg-gate .lg-mkt{justify-content:flex-start;text-align:left}#lg-gate .lg-mkt i{font-size:15px;background:var(--brand,#1B33A8)}#lg-gate .lg-mkt span{display:grid;gap:2px}#lg-gate .lg-mkt small{font-size:13px}
#lg-gate .lg-msg{background:var(--warn-bg);color:var(--warn-ink);border-radius:12px;padding:10px 12px;font-size:14px}
#lg-gate .lg-err{color:var(--owed);font-size:14px;min-height:18px}
#lg-gate .lg-ren{text-align:center}#lg-gate .lg-ren .lg-msg{text-align:left}
#lg-gate .lg-ren-g{display:grid;grid-template-columns:1fr 1fr;gap:8px;text-align:left}
#lg-gate .lg-ren-c{display:grid;gap:2px;align-content:start;padding:9px 10px;border:1px solid var(--line);border-radius:12px;background:var(--paper)}#lg-gate .lg-ren-c b{font-size:13.5px}#lg-gate .lg-ren-c span{font-size:12px;color:var(--muted);line-height:1.25}
#lg-gate .lg-ren-l{display:flex;flex-wrap:wrap;gap:4px 14px;justify-content:center}#lg-gate .lg-ren-l .btn{width:auto;border:0;background:none;text-decoration:underline;color:var(--muted);font-size:13px;padding:6px 4px;min-height:0}
#lg-gate .lg-chk{display:flex;gap:8px;align-items:center;font-size:14px;color:var(--muted)}
#lg-gate .lg-chk input{width:auto}
#lg-gate .phbox{display:flex;align-items:stretch;background:var(--paper);border:1px solid var(--line);border-radius:10px;min-height:48px}
#lg-gate .phbox:focus-within{outline:3px solid color-mix(in srgb,var(--accent) 45%,transparent);outline-offset:2px}
#lg-gate .phbox .cc{position:relative;flex:none;display:flex;align-items:center;gap:6px;padding:0 10px 0 12px;border-right:1px solid var(--line);font-weight:600;white-space:nowrap}
#lg-gate .phbox .cc span.car{font-size:.7em;opacity:.6}
#lg-gate .phbox .cc select{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer;border:0;padding:0;font-size:16px}
#lg-gate .phbox input{border:0;background:transparent;border-radius:0 10px 10px 0;min-height:46px;outline:0;font-size:16px}
#lg-gate .lg-price{color:var(--muted);font-size:14px}
#lg-gate a.btn{text-decoration:none;text-align:center}
#lg-gate .lg-foot{margin-top:18px;padding-top:14px;border-top:1px solid var(--line);display:grid;gap:6px;text-align:center;color:var(--muted);font-size:13px}
#lg-gate .lg-foot a{color:var(--muted);text-decoration:underline}
#lg-gate .lg-hero{display:none}#lg-gate .lg-main,#lg-gate .lg-below{display:grid;gap:14px;align-content:start}
@media (min-width:600px){#lg-gate .lg-wrap{max-width:520px}}
@media (min-width:1000px){
#lg-gate{padding-top:28px;padding-bottom:40px}
#lg-gate .lg-split{max-width:1160px;grid-template-columns:minmax(0,1fr) 440px;column-gap:64px;row-gap:28px;align-items:center}
#lg-gate .lg-hero{display:flex;flex-direction:column;gap:20px;grid-column:1;grid-row:1;position:relative;overflow:hidden;color:#fff;padding:52px 48px;border-radius:28px;min-height:600px;justify-content:center;background:radial-gradient(900px 420px at 12% -10%,rgba(255,255,255,.22),transparent 60%),radial-gradient(700px 480px at 100% 110%,rgba(120,160,255,.45),transparent 60%),linear-gradient(150deg,#16308f,#2447d6 55%,#3a63f0);box-shadow:0 24px 60px -24px rgba(36,71,214,.55)}
#lg-gate .lg-hero .lg-hb{font-family:var(--font-display);font-weight:700;font-size:1.6rem;letter-spacing:-.3px}
#lg-gate .lg-hero h2{font-family:var(--font-display);font-size:2.55rem;line-height:1.12;letter-spacing:-1px;margin:0;color:#fff;text-wrap:balance}
#lg-gate .lg-hero p{margin:0;font-size:1.1rem;line-height:1.55;color:rgba(255,255,255,.88);max-width:34em}
#lg-gate .lg-hero ul{list-style:none;margin:4px 0 0;padding:0;display:grid;gap:12px}
#lg-gate .lg-hero li{position:relative;padding-left:32px;font-size:1.02rem;line-height:1.4;color:#fff}
#lg-gate .lg-hero li:before{content:"✓";position:absolute;left:0;top:0;width:22px;height:22px;border-radius:50%;background:rgba(255,255,255,.2);display:grid;place-items:center;font-size:13px;font-weight:700}
#lg-gate .lg-hero .lg-mkt{margin-top:10px;background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.28);color:#fff;backdrop-filter:blur(6px)}
#lg-gate .lg-hero .lg-mkt small{color:rgba(255,255,255,.8)}
#lg-gate .lg-main{grid-column:2;grid-row:1}
#lg-gate .lg-main>h1,#lg-gate .lg-main>.lg-tag,#lg-gate .lg-main>.lg-mkt{display:none}
#lg-gate .lg-main .card.form{padding:28px;box-shadow:0 18px 48px -28px rgba(20,30,80,.35);border-radius:22px}
#lg-gate .lg-below{grid-column:1/-1;max-width:760px;width:100%;margin:0 auto}
}
@media (min-width:1000px) and (max-height:760px){#lg-gate .lg-hero{min-height:0;padding:36px 40px}#lg-gate .lg-hero h2{font-size:2.1rem}}
@media (min-width:1000px) and (max-width:1180px){#lg-gate .lg-split{column-gap:36px;grid-template-columns:minmax(0,1fr) 420px}#lg-gate .lg-hero{padding:44px 36px}#lg-gate .lg-hero h2{font-size:2.2rem}}
`;
document.head.appendChild(css);
const gate = document.createElement("div"); gate.id = "lg-gate"; gate.setAttribute("role", "dialog"); gate.setAttribute("aria-modal", "true");
document.body.appendChild(gate);
if (hideStyle) hideStyle.remove();
document.documentElement.setAttribute("translate", "no"); { const m = document.createElement("meta"); m.name = "google"; m.content = "notranslate"; document.head.appendChild(m); }

let gateKind = "loading", mode = "login", form = { country: (() => { try { const z = (Intl.DateTimeFormat().resolvedOptions().timeZone || "").split("/")[1] || "", M = { Lagos: "NG", Accra: "GH", Nairobi: "KE", Lome: "TG", Abidjan: "CI", Dakar: "SN", Ouagadougou: "BF", Bamako: "ML", Niamey: "NE", Douala: "CM", Johannesburg: "ZA", Kigali: "RW", Dar_es_Salaam: "TZ", Kampala: "UG", Libreville: "GA", Brazzaville: "CG", Kinshasa: "CD", Lubumbashi: "CD", Conakry: "GN", Ndjamena: "TD", Bangui: "CF", Malabo: "GQ", Nouakchott: "MR", Casablanca: "MA", Algiers: "DZ", Tunis: "TN", Cairo: "EG", Antananarivo: "MG", Addis_Ababa: "ET", Lusaka: "ZM", Harare: "ZW", Freetown: "SL", Monrovia: "LR", Banjul: "GM", Bujumbura: "BI", Djibouti: "DJ" }; return M[z] || "BJ"; } catch (e) { return "BJ"; } })(), phone: "", name: "", code: "", ref: "" }, busyAuth = false, authErrText = "";
try {
  const jc = new URLSearchParams(location.search).get("join");
  if (jc) { lsSet("ecrici-join", String(jc).toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 16)); history.replaceState(null, "", location.pathname); }
  form.code = lsGet("ecrici-join") || ""; if (form.code) mode = "join";
  const rf = new URLSearchParams(location.search).get("ref");
  if (rf) { lsSet("ecrici-ref", String(rf).replace(/[<>"]/g, "").trim().slice(0, 60)); history.replaceState(null, "", location.pathname); }
  form.ref = lsGet("ecrici-ref") || ""; form.biz = form.biz || ""; if (form.ref && !form.code) mode = "signup";
  if (mode === "login" && !(lsGet(K.acct) || lsGet(K.sess) || lsGet(K.owner) || lsGet("ecrici-had"))) mode = "signup"; /* new phone: open on sign-up, log-in stays one tap away */
} catch (e) {}
const flag = k => { try { return String.fromCodePoint(...[...k].map(c => 127397 + c.charCodeAt(0))); } catch (e) { return ""; } };
const COUNTRY_OPTS = () => Object.entries(COUNTRIES).map(([k, v]) => `<option value="${k}" ${form.country === k ? "selected" : ""}>${flag(k)} ${esc(v.name)} (+${v.cc})</option>`).join("");
const CCBOX = () => `<span aria-hidden="true">${flag(form.country)} +${COUNTRIES[form.country].cc}</span><span class="car" aria-hidden="true">▼</span><select id="lg-country" aria-label="${esc(g("country"))}">${COUNTRY_OPTS()}</select>`;
const shopRow = () => jget(K.acct) || {};
const waLink = txt => CFG.adminWhatsapp ? `https://wa.me/${String(CFG.adminWhatsapp).replace(/\D/g, "")}?text=${encodeURIComponent(txt)}` : "";
const BZC=window.__BZC=[["shop","🛍️",["Boutiques et commerces","Boutiques, supermarchés, cosmétiques, grossistes"],["General shops & retail","Shops, supermarkets, boutiques, cosmetics, wholesale"]],["electronics","📱",["Électronique","Téléphones, ordinateurs, TV, groupes électrogènes, solaire"],["Electronics","Phones, computers, TVs, generators, solar"]],["pharmacy","💊",["Pharmacie","Pharmacies et dépôts pharmaceutiques"],["Pharmacy / chemist","Pharmacies and medicine retailers"]],["food","🍽️",["Restaurant, bar et traiteur","Restaurants, maquis, bars, boulangeries, traiteurs"],["Restaurant, bar & catering","Restaurants, food vendors, bars, bakeries, caterers"]],["beauty","💇",["Salon et beauté","Coiffure, barbier, ongles, maquillage, soins"],["Salon & beauty","Hairdressers, barbers, nails, makeup, beauty care"]],["health","🏥",["Santé","Cliniques, hôpitaux, laboratoires, cabinets"],["Healthcare","Clinics, hospitals, laboratories"]],["school","🎓",["Éducation","Écoles, centres de formation, cours"],["Education","Schools, training centres, lessons"]],["repair","🔧",["Artisans, métiers et réparations","Plombiers, mécaniciens, électriciens, couturiers, réparateurs"],["Artisans, trades & repairs","Plumbers, mechanics, electricians, tailors, repairers"]],["travel","✈️",["Voyages et tourisme","Agences de voyage, tour-opérateurs, billets"],["Travel & tours","Travel agencies, tour operators, tickets"]],["services","🧰",["Services personnels et professionnels","Informatique et IT, sport, pressing, impression, photo, livraison, nettoyage, événements"],["Personal & professional services","IT and tech, gyms, laundry, printing, photography, delivery, cleaning, events"]],["rent","🏠",["Location de logements","Maisons, chambres, bureaux, terrains, salles et matériel à louer"],["Property rental","Houses, rooms, offices, land, halls and equipment for rent"]],["hotel","🏨",["Hôtels et hébergement","Hôtels, auberges, séjours à la nuitée"],["Hotels & accommodation","Hotels, guesthouses, stays by the night"]]];
let bzMore = false;
const bzCards = () => { const L = lang() === "fr" ? 0 : 1, first = 12, hid = false, all = true, list = all ? BZC : BZC.slice(0, first);
  return `<div class="field"><label>${esc(g("biz_l"))}</label><small style="display:block;opacity:.75;margin:-2px 0 6px">${esc(g("biz_h"))}</small><div class="bzg">${list.map(c => `<button type="button" class="bzc" data-lg="biz" data-k="${c[0]}" aria-pressed="${form.biz === c[0]}"><i aria-hidden="true">${c[1]}</i><b>${esc(c[2 + L][0])}</b><small>${esc(c[2 + L][1])}</small></button>`).join("")}</div>${all ? "" : `<button type="button" class="btn small ghost" data-lg="bzmore" style="justify-self:start">${L ? "Hotel, rentals, school, health, travel, pharmacy ▾" : "Hôtel, location, école, santé, voyage, pharmacie ▾"}</button>`}</div>`; };
const head = () => `<div class="lg-top"><div class="lgs" role="group">${lang() === "en" ? '<span class="on">EN</span>' : '<button type="button" data-lg="lang" aria-label="English">EN</button>'}${lang() === "fr" ? '<span class="on">FR</span>' : '<button type="button" data-lg="lang" aria-label="Français">FR</button>'}</div>${canInst() || isIOS() ? `<button class="pill" data-lg="install">${esc(g("inst"))}</button>` : ""}</div>${iosHelp && isIOS() ? `<div class="lg-msg" style="margin-top:10px">${esc(g("ios_t"))}</div>` : ""}<h1>Ecrici</h1><p class="lg-tag">${esc(g("tag"))}</p>`;

const WATCH = { en: "https://youtube.com/shorts/5k079559RYE", fr: "https://youtube.com/shorts/ATNx7UAs8B8" };
const mktBtn = () => `<a class="lg-watch lg-mkt" href="/market.html${lang() === "fr" ? "?l=fr" : ""}"><i>🛍</i><span>${lang() === "fr" ? "Explorer le Market" : "Explore the Market"}<small>${lang() === "fr" ? "Boutiques et services près de chez vous" : "Find shops and services near you"}</small></span></a>`;
const watchBtn = () => `<a class="lg-watch" href="${WATCH[lang()] || WATCH.en}" target="_blank" rel="noopener"><i>▶</i><span>${lang() === "fr" ? "Voir comment ça marche" : "Watch how it works"} <small>· ${lang() === "fr" ? "45 s" : "45 sec"}</small></span></a>`;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) && !navigator.standalone;
let iosHelp = false;
function canInst() { try { return typeof deferredInstall !== "undefined" && !!deferredInstall && !matchMedia("(display-mode: standalone)").matches; } catch (e) { return false; } }
window.addEventListener("beforeinstallprompt", () => setTimeout(() => { if (gateKind === "auth") { grab(); drawGate(); } }, 50));
const about = () => `<section class="lg-about"><h2>${esc(g("ab_h"))}</h2><p>${esc(g("ab_p"))}</p><ul>${g("ab_li").map(x => `<li>${esc(x)}</li>`).join("")}</ul><h3>${esc(g("faq_h"))}</h3>${g("faq").map(([q, a]) => `<details><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join("")}</section>`;
const foot = () => {
  const w = waLink(""), y = new Date().getFullYear();
  return `<div class="lg-foot">${g("price") ? `<div>${esc(g("f_plan"))} <b>${esc(g("price"))}</b></div>` : ""}
    <div>${w ? `<a href="${w}" target="_blank" rel="noopener">${esc(g("f_help"))}</a> · ` : ""}<a href="privacy.html" target="_blank" rel="noopener">${esc(g("f_priv"))}</a> · <a href="terms.html" target="_blank" rel="noopener">${esc(g("f_terms"))}</a></div>
    <div><a href="market.html">${esc(g("f_mkt"))}</a></div>
    <div>© ${y} Ecrici</div></div>`;
};
function drawGate() {
  langInit();
  const a = shopRow();
  let h = "";
  if (gateKind === "loading") {
    h = head() + `<p class="lg-tag">${esc(g("wait"))}</p>`;
  } else if (gateKind === "auth") {
    const su = mode === "signup", jn = mode === "join";
    h = head() + (jn ? "" : mktBtn()) + `<div class="card form">${su ? `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px"><h2 style="margin:0">${esc(g("signup"))}</h2><button class="btn small ghost" data-lg="mode">${esc(g("login"))}</button></div>` : `<h2>${esc(jn ? g("join_t") : g("login"))}</h2>`}
      ${jn ? `<p class="lg-tag" style="margin:0">${esc(g("join_hint"))}</p>` : ""}
      ${su ? `<style>#lg-name::placeholder{text-transform:none}</style><div class="field"><label for="lg-name">${esc(g("shopn"))}</label><input id="lg-name" value="${esc(form.name)}" autocomplete="organization" autocapitalize="characters" placeholder="${esc(lang() === "fr" ? "ex : Kofi Gilbert ou Kofi Fashion" : "e.g. Kofi Gilbert or Kofi Fashion")}" style="text-transform:uppercase"><style>#lg-name::placeholder{text-transform:none}</style></div>` : ""}
      <div class="field"><label for="lg-phone">${esc(g("phone"))}</label><div class="phbox"><label class="cc">${CCBOX()}</label><input id="lg-phone" value="${esc(form.phone)}" inputmode="tel" autocomplete="tel" placeholder="${esc(PH[form.country] || "")}"></div></div>
      <div class="field"><label for="lg-pw">${esc(su || jn ? g("pw") : g("pw_login"))}</label><input id="lg-pw" type="password" value="${esc(form.pw || "")}" autocomplete="${su || jn ? "new-password" : "current-password"}"></div>
      ${su ? `<div class="field"><label for="lg-ref">${esc(g("ref_l"))}</label><input id="lg-ref" value="${esc(form.ref)}" autocomplete="off" maxlength="60"><small class="lg-hint" style="opacity:.7;font-size:.8em">${esc(g("ref_h"))}</small></div>` : ""}
      ${jn ? `<div class="field"><label for="lg-code">${esc(g("code"))}</label><input id="lg-code" value="${esc(form.code)}" autocomplete="off" autocapitalize="characters" style="text-transform:uppercase"></div>` : ""}
      ${su ? `<p class="lg-tag" style="margin:0;font-size:.8em;opacity:.75">${esc(g("terms_a"))} <a href="terms.html" target="_blank" rel="noopener">${esc(g("terms_b"))}</a> ${esc(g("terms_d"))} <a href="privacy.html" target="_blank" rel="noopener">${esc(g("terms_e"))}</a>${esc(g("terms_c"))}</p>` : ""}
      <label class="lg-chk"><input type="checkbox" data-lg="showpw"> ${esc(g("show"))}</label>
      <div class="lg-err" id="lg-err" role="alert">${esc(authErrText)}</div>
      <button class="btn primary" data-lg="submit" ${busyAuth ? "disabled" : ""}>${esc(busyAuth ? g("wait") : jn ? g("join_go") : su ? g("signup") : g("login"))}</button>
      <button class="btn small ghost" data-lg="mode" style="justify-self:start">${esc(su || jn ? g("have") : g("nohave"))}</button>
      ${!su && !jn ? `<button class="btn small ghost" data-lg="tojoin" style="justify-self:start">${esc(g("have_join"))}</button>` : ""}
      ${!su && !jn && CFG.adminWhatsapp ? `<button class="btn small ghost" data-lg="forgot" style="justify-self:start">${esc(g("forgot"))}</button>` : ""}</div>`;
  } else if (gateKind === "pending" || gateKind === "blocked") {
    const pend = gateKind === "pending";
    const w = waLink(pend ? g("wa_new", a.name || "", a.phone || "") : g("wa_renew", a.name || "", a.phone || ""));
    if (!pend && !member) {
      let pr = ""; try { pr = String(g("price") || "").replace(/ \/ (mois|month)$/, ""); } catch (x) {}
      const own = lsGet(K.owner) === (sess && sess.uid);
      h = head() + `<div class="card form lg-ren"><h2>${esc(g("blk_t"))}</h2>
      <div class="lg-msg">${esc(g("blk_p"))}</div>
      <button class="btn primary" data-lg="pay" style="padding:14px 10px;font-weight:800;font-size:15px">${esc(g("blk_btn", pr))}</button>
      <div class="note" style="margin:0;text-align:center">${esc(g("blk_note"))}</div>
      <div class="note" style="margin:0;font-weight:600">${esc(g("blk_off"))}</div>
      <div class="lg-ren-g">${g("blk_it").map(f => `<div class="lg-ren-c"><b>${f[0]} ${esc(f[1])}</b><span>${esc(f[2])}</span></div>`).join("")}</div>
      ${w ? `<a class="btn" href="${w}" target="_blank" rel="noopener">${esc(g("wa"))}</a>` : ""}
      <div class="lg-ren-l"><button class="btn small ghost" data-lg="check">${esc(g("blk_chk"))}</button>${own ? `<button class="btn small ghost" data-lg="backup">${esc(g("backup"))}</button>` : ""}<button class="btn small ghost" data-lg="logout">${esc(g("out"))}</button></div></div>`;
    } else
    h = head() + `<div class="card form"><h2>${esc(member ? g("emp_blk_t") : pend ? g("pend_t") : g("blk_t"))}</h2>
      <div class="lg-msg">${esc(member ? g("emp_blk_p") : pend ? g("pend_p", a.name || "") : g("blk_p"))}</div>
      ${w && !member ? `<a class="btn primary" href="${w}" target="_blank" rel="noopener">${esc(g("wa"))}</a>` : ""}
      ${!pend && !member ? `<button class="btn primary" data-lg="pay">${esc(g("pay_btn"))}</button>` : ""}
      <button class="btn" data-lg="check">${esc(g("check"))}</button>
      ${!pend && !member && lsGet(K.owner) === (sess && sess.uid) ? `<button class="btn" data-lg="backup">${esc(g("backup"))}</button>` : ""}
      <button class="btn small ghost" data-lg="logout" style="justify-self:start">${esc(g("out"))}</button></div>`;
  } else if (gateKind === "nolink") {
    h = head() + `<div class="card form"><h2>${esc(g("nolink_t"))}</h2><div class="lg-msg">${esc(g("nolink_p"))}</div>
      <button class="btn primary" data-lg="tojoin">${esc(g("have_join"))}</button>
      <button class="btn small ghost" data-lg="forcelogout" style="justify-self:start">${esc(g("out"))}</button></div>`;
  } else if (gateKind === "offline" || gateKind === "error") {
    const off = gateKind === "offline";
    h = head() + `<div class="card form"><h2>${esc(off ? g("off_t") : g("err_t"))}</h2><div class="lg-msg">${esc(off ? g("off_p") : g("err_p"))}</div>
      <button class="btn primary" data-lg="check">${esc(g("retry"))}</button>
      <button class="btn small ghost" data-lg="logout" style="justify-self:start">${esc(g("out"))}</button></div>`;
  }
  gate.innerHTML = gateKind === "auth"
    ? `<div class="lg-wrap lg-split"><aside class="lg-hero" aria-label="Ecrici"><div class="lg-hb">Ecrici</div><h2>${esc(g("hero_h"))}</h2><p>${esc(g("hero_p"))}</p><ul>${g("hero_b").map(x => `<li>${esc(x)}</li>`).join("")}</ul>${mode === "join" ? "" : mktBtn()}</aside><div class="lg-main">${h}</div><div class="lg-below">${about()}${foot()}</div></div>`
    : `<div class="lg-wrap">${h}${gateKind === "loading" ? "" : foot()}</div>`;
  gate.hidden = false;
}
window.__authed = () => gateKind === "none";
function showGate(kind) { gateKind = kind; drawGate(); }
function hideGate() { gate.hidden = true; gate.innerHTML = ""; gateKind = "none"; }

gate.addEventListener("click", async e => {
  const b = e.target.closest("[data-lg]"); if (!b) return;
  const act = b.dataset.lg;
  if (act === "lang") { langTouched = true; S.shop.lang = lang() === "fr" ? "en" : "fr"; try { localStorage.setItem(LS_KEY, JSON.stringify(S)); } catch (x) {} drawGate(); }
  else if (act === "biz") { grab(); form.biz = b.dataset.k; drawGate(); }
  else if (act === "bzmore") { grab(); bzMore = true; drawGate(); }
  else if (act === "mode") { grab(); mode = mode === "login" ? "signup" : "login"; authErrText = ""; drawGate(); }
  else if (act === "tojoin") { grab(); mode = "join"; authErrText = ""; gateKind = "auth"; drawGate(); }
  else if (act === "forcelogout") forceLogout();
  else if (act === "showpw") { const p = gate.querySelector("#lg-pw"); if (p) p.type = b.checked ? "text" : "password"; }
  else if (act === "submit") submitAuth();
  else if (act === "forgot") { grab(); let id = ""; try { id = form.phone ? canon(form.country, form.phone) : ""; } catch (x) {} window.open(waLink(g("wa_pw", id ? "+" + id : "")), "_blank"); }
  else if (act === "install") { if (isIOS()) { iosHelp = !iosHelp; drawGate(); } else if (canInst()) { const d = deferredInstall; deferredInstall = null; try { d.prompt(); d.userChoice.then(() => drawGate(), () => drawGate()); } catch (x) { drawGate(); } } }
  else if (act === "pay") openPay();
  else if (act === "check") enter();
  else if (act === "backup") { try { await backupNow(); } catch (x) {} }
  else if (act === "logout") logout(true);
});
gate.addEventListener("change", e => { if (e.target.id === "lg-country") { grab(); if (mode === "signup" && !langTouched) S.shop.lang = cLang(form.country); drawGate(); } });
gate.addEventListener("keydown", e => { if (e.key === "Enter" && gateKind === "auth" && e.target.tagName === "INPUT" && e.target.type !== "checkbox") submitAuth(); });
function grab() {
  const v = id => { const el = gate.querySelector(id); return el ? el.value : null; };
  const pwv = v("#lg-pw"); if (pwv !== null) form.pw = pwv;
  const c = v("#lg-country"), p = v("#lg-phone"), n = v("#lg-name"), cd = v("#lg-code"), rf = v("#lg-ref"), bz = v("#lg-biz");
  if (c) form.country = c; if (p !== null) form.phone = p; if (n !== null) form.name = n; if (rf !== null) form.ref = rf; if (bz) form.biz = bz; if (cd !== null) form.code = cd.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/* ---------- sign up / log in ---------- */
function authMsg(r) {
  const j = r.json || {}, code = String(j.error_code || j.code || ""), msg = String(j.msg || j.message || j.error_description || j.error || "");
  if (r.status === 429 || /rate_limit/.test(code)) return g("e_rate");
  if (/exists/.test(code) || /already/i.test(msg)) return g("e_exists");
  if (/invalid_credentials/.test(code) || /invalid login/i.test(msg)) return g("e_creds");
  if (/weak_password/.test(code) || /password/i.test(msg)) return g("e_weak");
  if (/email/i.test(code + msg)) return g("e_email");
  return g("e_other") + " (" + r.status + ")";
}
async function submitAuth() {
  if (busyAuth) return;
  grab();
  const pw = (gate.querySelector("#lg-pw") || {}).value || "";
  const su = mode === "signup", jn = mode === "join";
  const id = canon(form.country, form.phone);
  authErrText = "";
  if (id.length < 10 || id.length > 15) authErrText = g("e_phone");
  else if (su && !form.name.trim().toUpperCase()) authErrText = g("e_name2");
  else if (pw.length < (su || jn ? 8 : 1) || ((su || jn) && pwProblem(pw, id))) authErrText = g("e_weak");
  else if (jn && form.code.length < 6) authErrText = g("e_invite");
  if (authErrText) { drawGate(); return; }
  busyAuth = true; drawGate();
  try {
    let r;
    if (su) r = await http("/auth/v1/signup", { method: "POST", body: { email: emailOf(id), password: pw, data: { name: form.name.trim().toUpperCase(), phone: id, country: form.country, ref: form.ref.trim().slice(0, 60), biz: form.biz || "shop" } } });
    else if (jn) {
      r = await http("/auth/v1/signup", { method: "POST", body: { email: emailOf(id), password: pw, data: { join: form.code, phone: id, country: form.country } } });
      if (!r.ok && /exists|already/i.test(String((r.json || {}).error_code || "") + String((r.json || {}).msg || ""))) r = await http("/auth/v1/token?grant_type=password", { method: "POST", body: { email: emailOf(id), password: pw } });
    }
    else r = await http("/auth/v1/token?grant_type=password", { method: "POST", body: { email: emailOf(id), password: pw } });
    if (!r.ok) { authErrText = authMsg(r); }
    else if (!r.json || !r.json.access_token) { authErrText = g("e_confirm"); }
    else {
      sess = null; setSess(r.json); lsSet("ecrici-had", "1");
      if (jn) {
        const jr = await api("/rest/v1/rpc/team_join", { method: "POST", body: { p_code: form.code } });
        const m = String((jr.json && (jr.json.message || jr.json.msg)) || "");
        if (!jr.ok && !/already in a team/i.test(m)) { authErrText = /already has a shop/i.test(m) ? g("e_hasshop") : g("e_invite"); busyAuth = false; drawGate(); return; }
      }
      if (su) { try { if (!S.shop.name || S.shop.name === "Ma Boutique") S.shop.name = form.name.trim().toUpperCase(); S.shop.country = form.country; if (!langTouched) S.shop.lang = cLang(form.country); S.shop.phone = id; S.shop.biz = "shop"; S.shop.bizPending = true; delete S.shop.bizPick; try { localStorage.removeItem("ecrici-biz"); localStorage.setItem("ecrici-biz-pending", "1"); } catch (e) {} } catch (e) {} }
      if (su) { try { lsSet("ecrici-ref", ""); form.ref = ""; } catch (e) {} lsDel("ecrici-tour-seen"); S.shop.tourDone = false; }
      busyAuth = false; form.pw = ""; await enter(); return;
    }
  } catch (e) { authErrText = e.offline ? g("offline") : g("e_other"); }
  busyAuth = false; drawGate();
}

/* ---------- account status ---------- */
const valid = a => !!a && a.status === "active" && !!a.paid_until && a.paid_until >= todayUTC();
const offlineOk = a => !!a && a.uid === (sess && sess.uid) && a.status === "active" && !!a.paid_until && daysFrom(a.paid_until) >= -3;
let active = false, lastSynced = Number(lsGet(K.sync)) || 0, busyPush = false, dirtyPush = false, lastCheck = 0;

async function getShop() {
  const r = await api("/rest/v1/shops?id=eq." + (shopId || sess.uid) + "&select=*");
  if (!r.ok) throw httpErr(r);
  const sh = (r.json && r.json[0]) || null;
  window.__pf = !!(sh && sh.pay_first === true); window.__mkt = !sh || sh.market_ok !== false; window.__ai = !!(sh && sh.assistant === true); /* false = public page still waiting for approval */
  return sh;
}
async function loadMe() {
  const r = await api("/rest/v1/rpc/me_info", { method: "POST", body: {} });
  if (r.status === 404) { teamOk = false; return { role: "owner", shop_id: sess.uid, legacy: true }; }
  if (!r.ok) throw httpErr(r);
  teamOk = true;
  return r.json || {};
}
async function enter() {
  if (!sess) { showGate("auth"); return; }
  showGate("loading");
  try { await fpReturn(); } catch (e) {}
  let shop;
  try {
    const info = await loadMe();
    if (info.role === "none") { setMember(null); shopId = null; lid = null; showGate("nolink"); return; }
    shopId = info.shop_id || sess.uid; setMember(info);
    lid = info.ledger_id || shopId; ledgerName = member ? (info.branch_name || null) : null; branchBlocked = !!member && info.branch_ok === false;
    if (!member) {
      await loadBranches();
      const ab = lsGet("ecrici-branch");
      if (ab) {
        const br = branches.find(b => b.id === ab);
        if (br && br.status === "active") { lid = ab; ledgerName = br.name; }
        else if (multiOk) { stashOut(ab); stashIn(shopId); lsDel("ecrici-branch"); location.reload(); return; }
        else lid = ab;
      }
    }
    shop = await getShop();
    if (!member) { try { api("/rest/v1/rpc/touch_seen", { method: "POST", body: {} }).catch(() => {}); } catch (e) {} }
  }
  catch (e) {
    if (e.auth) { active = false; showGate("auth"); return; }
    if (e.offline || !e.status || e.status >= 500) {
      const c = jget(K.acct);
      if (offlineOk(c)) { shopId = c.shopId || sess.uid; lid = c.lid || shopId; ledgerName = c.ledgerName || null; branches = c.branches || []; multiOk = !!c.branches; setMember(c.role === "employee" ? { role: "employee", name: c.mname } : null); unlockOffline(); return; }
      showGate("offline"); return;
    }
    showGate("error"); return;
  }
  if (!shop) { showGate("error"); return; }
  const a = { uid: sess.uid, shopId, lid, ledgerName, branches: member || !multiOk ? undefined : branches, role: member ? "employee" : "owner", mname: member ? member.name : "", status: shop.status, paid_until: shop.paid_until, name: shop.name, phone: shop.phone, country: shop.country, checked: Date.now() };
  lsSet(K.acct, JSON.stringify(a));
  if (!valid(a) || branchBlocked) { active = false; showGate(member ? "blocked" : a.status === "pending" ? "pending" : "blocked"); fpShow(); payDeep(); return; }
  try { await reconcile(ledShop(shop)); } catch (e) { if (e.auth) { showGate("auth"); return; } }
  lsDel("ecrici-join"); form.code = ""; if (mode === "join") mode = "login";
  active = true; lastCheck = Date.now(); hideGate(); updateStatus(); render(); loadAnn(); loadPromo(); fpShow(); payDeep();
  try { if (window.__onEnter) window.__onEnter(); } catch (e) {}
}
async function loadAnn() {
  try { const r = await api("/rest/v1/announcements?select=id,fr,en,link&order=created_at.desc&limit=1"); const x = r && r.ok && Array.isArray(r.json) ? r.json[0] : null;
    window.__ann = x && x.id ? { id: String(x.id), fr: String(x.fr || "").slice(0, 400), en: String(x.en || "").slice(0, 400), link: /^https:\/\//.test(x.link || "") ? x.link : "" } : null;
    if (typeof render === "function") render(); } catch (e) {}
}
function unlockOffline() { active = true; storeMode = "device"; hideGate(); updateStatus(); render(); }

/* ---------- data: which copy wins ---------- */
const hasReal = () => S.txs.some(x => !x.example) || S.customers.some(c => !c.example) || S.products.some(p => !p.example);
function replaceLocal(d) {
  S = migrate(d); lastSynced = S.updated || 0; lsSet(K.sync, String(lastSynced)); saveBase();
  try { localStorage.setItem(LS_KEY, JSON.stringify(S)); } catch (e) {}
  ui.view = "home"; ui.modal = null; ui.draft = null; render();
  try { if (window.__phReapply) window.__phReapply(); } catch (e) {}
}
function freshBlank(shop) {
  const keepLang = lang(); S = blank(); S.shop.name = shop.name || S.shop.name; S.shop.phone = shop.phone || ""; S.shop.country = shop.country || "BJ"; S.shop.lang = keepLang; try { const bz = localStorage.getItem("ecrici-biz"); if (bz) S.shop.biz = bz; } catch (e) {} try { if (localStorage.getItem("ecrici-biz-pending") === "1") S.shop.bizPending = true; } catch (e) {}
  try { localStorage.setItem(LS_KEY, JSON.stringify(S)); } catch (e) {}
  lastSynced = 0; ui.view = "home"; ui.modal = null; render();
}
/* ---------- merging two copies (nothing is lost when two phones save) ---------- */
function saveBase() { try { const m = {}; (S.products || []).forEach(p => { m[p.id] = p.qty; }); lsSet(K.base, JSON.stringify(m)); } catch (e) {} }
function unionById(a, b, pick) {
  const out = [], seen = new Map();
  (a || []).forEach(x => { seen.set(x.id, x); out.push(x); });
  (b || []).forEach(y => { const x = seen.get(y.id); if (!x) { seen.set(y.id, y); out.push(y); } else if (pick) { const i = out.indexOf(x), z = pick(x, y); out[i] = z; seen.set(y.id, z); } });
  return out;
}
function mergeLedgers(loc, rem) {
  let base = {}; try { base = JSON.parse(lsGet(K.base) || "{}") || {}; } catch (e) {}
  const m = Object.assign({}, rem, loc);
  m.shop = member ? rem.shop : loc.shop;
  m.txs = unionById(loc.txs, rem.txs, (x, y) => (x.void ? x : y.void ? y : x)).sort((a, b) => (a.no || 0) - (b.no || 0));
  m.customers = unionById(loc.customers, rem.customers, (x, y) => x);
  m.staff = unionById(loc.staff, rem.staff, (x, y) => x);
  m.expenses = unionById(loc.expenses, rem.expenses, (x, y) => x);
  m.jobs = unionById(loc.jobs, rem.jobs, (x, y) => ((y.u || 0) > (x.u || 0) ? y : x));
  m.appts = unionById(loc.appts, rem.appts, (x, y) => (y.gone && !x.gone ? y : y.done && !x.done ? y : y.reminded && !x.reminded ? y : x));
  m.expRules = unionById(loc.expRules, rem.expRules, (x, y) => (String(x.next) >= String(y.next) ? x : y));
  m.products = unionById(loc.products, rem.products, (x, y) => {
    const b0 = base[x.id], z = Object.assign({}, x);
    if (typeof b0 === "number") z.qty = Math.round((x.qty + y.qty - b0) * 1000) / 1000;
    if (Array.isArray(x.bs) || Array.isArray(y.bs)) {
      z.bs = (x.bs || y.bs).map(b => Object.assign({}, b));
      let diff = Math.round((z.qty - z.bs.reduce((a, b) => a + b.q, 0)) * 1000) / 1000;
      if (diff > 0) z.bs.push({ n: "", e: "", q: diff });
      else if (diff < 0) { z.bs.sort((a, b) => (a.e || "9999").localeCompare(b.e || "9999")); for (const b of z.bs) { if (diff >= 0) break; const t = Math.min(b.q, -diff); b.q = Math.round((b.q - t) * 1000) / 1000; diff += t; } z.bs = z.bs.filter(b => b.q > 0); }
    }
    return z;
  });
  m.counter = Math.max(loc.counter || 0, rem.counter || 0, ...m.txs.map(t => t.no || 0));
  m.updated = Math.max(Date.now(), (loc.updated || 0) + 1, (rem.updated || 0) + 1);
  return m;
}
function applyMerged(m) {
  S = migrate(m);
  try { localStorage.setItem(LS_KEY, JSON.stringify(S)); } catch (e) {}
  try { render(); } catch (e) {}
}
async function reconcile(shop) {
  const r = await api("/rest/v1/ledgers?shop_id=eq." + lid + "&select=data,updated");
  if (!r.ok) throw httpErr(r);
  const row = r.json && r.json[0], owner = lsGet(K.owner), mine = owner === lid || (!member && owner == null && hasReal());
  if (row && row.data && row.data.shop) {
    if (mine) {
      const remoteChanged = row.updated > lastSynced, localChanged = (S.updated || 0) > lastSynced;
      if (remoteChanged && !localChanged) replaceLocal(row.data);
      else if (remoteChanged && localChanged) { applyMerged(mergeLedgers(S, row.data)); lastSynced = row.updated; lsSet(K.sync, String(lastSynced)); await doPush(); }
      else if (localChanged) await doPush();
      else { lastSynced = S.updated || lastSynced; }
    } else replaceLocal(row.data);
  } else {
    if (mine) await doPush(); else { freshBlank(shop); await doPush(); }
  }
  lsSet(K.owner, lid); storeMode = "account";
}
async function doPush() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const snap = S.updated, body = { data: S, updated: snap, updated_at: new Date().toISOString() };
    if (lastSynced > 0) {
      const r = await api("/rest/v1/ledgers?shop_id=eq." + lid + "&updated=eq." + lastSynced, { method: "PATCH", headers: { Prefer: "return=representation" }, body });
      if (!r.ok) throw httpErr(r);
      if (Array.isArray(r.json) && r.json.length) { lastSynced = snap; lsSet(K.sync, String(snap)); saveBase(); storeMode = "account"; return; }
    }
    const g2 = await api("/rest/v1/ledgers?shop_id=eq." + lid + "&select=data,updated");
    if (!g2.ok) throw httpErr(g2);
    const row = g2.json && g2.json[0];
    if (!row) {
      const r = await api("/rest/v1/ledgers", { method: "POST", headers: { Prefer: "return=minimal" }, body: Object.assign({ shop_id: lid }, body) });
      if (r.ok) { lastSynced = snap; lsSet(K.sync, String(snap)); saveBase(); storeMode = "account"; return; }
      if (r.status === 409) continue;
      throw httpErr(r);
    }
    if (row.updated === snap) { lastSynced = snap; lsSet(K.sync, String(snap)); saveBase(); storeMode = "account"; return; }
    applyMerged(mergeLedgers(S, row.data));
    lastSynced = row.updated; lsSet(K.sync, String(lastSynced));
  }
  throw new Error("sync busy");
}
/* tell the admin which kind of business this is (best effort, never blocks saving) */
async function syncBiz() {
  try {
    const b = S && S.shop && S.shop.biz; if (!b || member || !shopId || lid !== shopId) return;
    const key = shopId + ":" + b; if (lsGet("ecrici-biz-sync") === key) return;
    const r = await api("/rest/v1/rpc/set_biz", { method: "POST", body: { p_biz: b } });
    if (r && r.ok) lsSet("ecrici-biz-sync", key);
  } catch (e) {}
}
/* ---------- public catalog (one read-only row per shop) ---------- */
async function catPublish(force, reserve) {
  if (!active || !sess || member || !window.__catData) return { skip: true };
  const c = S && S.shop && S.shop.cat, id = lid || shopId; if (!c || !c.slug || !id) return { skip: true };
  const d = window.__catData(), sig = JSON.stringify([id, c.slug, !!c.on, !!c.listed, c.city || "", d]);
  if (!c.on && !lsGet("ecrici-cat-pub") && !reserve) return { ok: true };
  if (!force && lsGet("ecrici-cat-pub") === sig) return { ok: true, same: true };
  try {
    const body = { slug: c.slug, data: d, active: !!c.on, updated_at: new Date().toISOString() };
    const mk = !!c.listed || lsGet("ecrici-mk") === "1";
    if (mk) { body.listed = !!(c.on && c.listed); body.country = String((S.shop && S.shop.country) || "").toUpperCase() || null; body.city = String(c.city || "").trim().slice(0, 40) || null; }
    let r = await api("/rest/v1/catalogs?shop_id=eq." + id, { method: "PATCH", headers: { Prefer: "return=representation" }, body });
    if (r.ok && Array.isArray(r.json) && !r.json.length) r = await api("/rest/v1/catalogs", { method: "POST", headers: { Prefer: "return=minimal" }, body: Object.assign({ shop_id: id }, body) });
    if (!r.ok) return { ok: false, taken: r.status === 409, reserved: r.status === 400 && /reserved_name/.test(JSON.stringify(r.json || "")), status: r.status };
    lsSet("ecrici-cat-pub", sig); if (c.listed) lsSet("ecrici-mk", "1");
    if (c.on && window.__mkt === false && !window.__pf && lsGet("ecrici-mkt-ask") !== String(sess.uid)) { api("/rest/v1/rpc/request_market", { method: "POST", body: {} }).then(q => { if (q && q.ok) lsSet("ecrici-mkt-ask", String(sess.uid)); }).catch(() => {}); }
    return { ok: true };
  } catch (e) { return { ok: false, offline: !!e.offline }; }
}
window.__catPub = catPublish;
/* signup funnel: one private count per person, per step, per day (best effort, never blocks anything) */
window.__fnl = step => { try { if (!sess || member) return; const k = "ecrici-fn-" + step, d = new Date().toISOString().slice(0, 10); if (lsGet(k) === d) return; lsSet(k, d); api("/rest/v1/rpc/track_funnel", { method: "POST", body: { p_step: step } }).catch(() => {}); } catch (e) {} };
window.__openPay = () => openPay();
// "Set it up for me" offer for the app screens: label (price) or "" when it should not show
window.__setupLabel = () => { try {
  if (member || !sess || !FPC.includes(curCountry()) || suOrder()) return "";
  const x = Number(lsGet("ecrici-su-x")) || 0; if (x && Date.now() - x < 7 * 864e5) return "";
  return fmtMoney(SETUPP, curCountry(), lang());
} catch (e) { return ""; } };
window.__aiBuy = async (plan, plans) => { try { if (member) return false; let P = plans; if (!P || !P.a) { const r = await window.__ai("shopai_get"); P = r && r.ok && r.j && r.j.plans; } if (!P || !P.a) return false; py.aipl = P; py.aip = plan === "b" ? "b" : "a"; openExtra("ai"); return true; } catch (e) { return false; } };
window.__setup = () => { try { openExtra("setup"); } catch (e) {} };
window.__setupOn = () => { try { return !member && !!sess && FPC.includes(curCountry()) && !suOrder(); } catch (e) { return false; } };
window.__setupPrice = () => { try { return fmtMoney(SETUPP, curCountry(), lang()); } catch (e) { return ""; } };
window.__setupHide = () => { try { lsSet("ecrici-su-x", String(Date.now())); } catch (e) {} };
window.__price = () => { try { const p = priceOf(curCountry()); return p.cur === "FCFA" ? String(p.base).replace(/\B(?=(\d{3})+$)/g, " ") + " FCFA " + (S.shop.lang === "en" ? "per month" : "par mois") : ""; } catch (e) { return ""; } };
window.__waAdmin = txt => waLink(txt);
window.__aiCall = async function (body) { if (!active || !sess || member) return { status: -1 }; try { const r = await api("/functions/v1/assistant", { method: "POST", body: body }); return { status: r.status, json: r.json }; } catch (x) { return { status: 0 }; } };
window.__ai = async function (fn, body) { const bad = w => { window.__aiWhy = w; return { ok: false, why: w }; }; if (!sess) return bad("Not signed in"); if (!/^shopai_(get|set|chats|chat|done)$/.test(fn)) return bad("bad call"); try { const r = await api("/rest/v1/rpc/" + fn, { method: "POST", body: body || {} }); if (!r.ok) return bad(fn + " HTTP " + r.status + " " + String((r.json && (r.json.message || r.json.hint || r.json.error)) || "").slice(0, 160)); window.__aiWhy = ""; return { ok: true, j: r.json }; } catch (e) { return bad(fn + " error: " + String((e && e.message) || e).slice(0, 120)); } };
window.__ordersGet = async function () { if (!active || !sess) return null; try { const r = await api("/rest/v1/rpc/order_list", { method: "POST", body: {} }); return r.ok && Array.isArray(r.json) ? r.json : null; } catch (e) { return null; } };
window.__pushSave = async function (slug, sub, lang) { if (!active || !sess) return false; try { const j = sub && sub.toJSON ? sub.toJSON() : sub; const r = await api("/rest/v1/rpc/push_save", { method: "POST", body: { p_slug: slug, p_endpoint: j.endpoint, p_p256dh: (j.keys || {}).p256dh, p_auth: (j.keys || {}).auth, p_lang: lang === "en" ? "en" : "fr" } }); window.__pushErr = r.ok ? (r.json === true ? "" : "shop not found or not yours") : (r.status + " " + JSON.stringify(r.json || "").slice(0, 120)); return !!(r.ok && r.json === true); } catch (e) { window.__pushErr = String(e && e.message || e).slice(0, 120); return false; } };
window.__pushRemove = async function (endpoint) { if (!active || !sess) return false; try { const r = await api("/rest/v1/rpc/push_remove", { method: "POST", body: { p_endpoint: endpoint } }); return !!r.ok; } catch (e) { return false; } };
window.__orderSet = async function (id, st, sale) { if (!active || !sess) return false; try { const r = await api("/rest/v1/rpc/order_set", { method: "POST", body: { p_id: id, p_status: st, p_sale: sale || "" } }); return !!r.ok; } catch (e) { return false; } };
window.__revReq = async function (slug) { if (!active || !sess || member) return null; try { const r = await api("/rest/v1/rpc/review_request_new", { method: "POST", body: { p_slug: slug } }); return r.ok && typeof r.json === "string" ? r.json : null; } catch (e) { return null; } };
window.__catInfo = async function () { if (!active || !sess || member) return null; const id = lid || shopId; if (!id) return null; try { const r = await api("/rest/v1/catalogs?shop_id=eq." + id + "&select=updated_at"); return r.ok && Array.isArray(r.json) ? (r.json[0] || null) : null; } catch (e) { return null; } };
/* product photos: small public JPEGs in the "catalog" bucket, one folder per shop */
/* a small thumbnail (about 400 px) is saved next to every product photo so pages load fast on slow phones */
function catThumb(blob) {
  return new Promise(res => {
    try {
      const u = URL.createObjectURL(blob), im = new Image();
      im.onload = () => {
        try {
          const k = Math.min(1, 400 / Math.max(im.width, im.height)), c = document.createElement("canvas");
          c.width = Math.max(1, Math.round(im.width * k)); c.height = Math.max(1, Math.round(im.height * k));
          c.getContext("2d").drawImage(im, 0, 0, c.width, c.height); URL.revokeObjectURL(u);
          c.toBlob(b => res(b && b.size < 120000 ? b : null), "image/jpeg", 0.72);
        } catch (e) { res(null); }
      };
      im.onerror = () => { URL.revokeObjectURL(u); res(null); };
      im.src = u;
    } catch (e) { res(null); }
  });
}
async function catImg(blob, pid, oldUrl) {
  if (!active || !sess || member || !blob) return null;
  const id = lid || shopId; if (!id) return null;
  try {
    const tk = await token(), kind = String(pid).replace(/[^a-z0-9_-]/gi, ""), small = kind === "logo" || kind === "cover";
    const stem = id + "/" + kind + "-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const put = (path, b) => fetch(BASE + "/storage/v1/object/catalog/" + path, { method: "POST", headers: { apikey: CFG.key, Authorization: "Bearer " + tk, "Content-Type": "image/jpeg", "Cache-Control": "max-age=31536000" }, body: b });
    let path = stem + ".jpg";
    if (!small) {
      const t = await catThumb(blob);
      if (t) { const rt = await put(stem + "-t.jpg", t); if (rt.ok) path = stem + "-f.jpg"; }
    }
    const r = await put(path, blob);
    if (!r.ok) { if (/-f\.jpg$/.test(path)) catImgDel(BASE + "/storage/v1/object/public/catalog/" + stem + "-f.jpg"); return null; }
    if (oldUrl) catImgDel(oldUrl);
    return BASE + "/storage/v1/object/public/catalog/" + path;
  } catch (e) { return null; }
}
async function catImgDel(url) {
  try {
    const m = String(url).split("/storage/v1/object/public/catalog/")[1]; if (!m || !active || !sess || member) return;
    const tk = await token(), del = p => fetch(BASE + "/storage/v1/object/catalog/" + p, { method: "DELETE", headers: { apikey: CFG.key, Authorization: "Bearer " + tk } });
    await del(m); if (/-f\.jpg$/.test(m)) await del(m.replace(/-f\.jpg$/, "-t.jpg"));
  } catch (e) {}
}
/* before an account is erased, remove every photo file of its shops (thumbnails included) */
async function catWipeAll() {
  try {
    const tk = await token(), ids = [shopId, lid].concat((branches || []).map(b => b.id)).filter((x, i, a) => x && a.indexOf(x) === i);
    for (const id of ids) {
      for (let n = 0; n < 5; n++) {
        const r = await fetch(BASE + "/storage/v1/object/list/catalog", { method: "POST", headers: { apikey: CFG.key, Authorization: "Bearer " + tk, "Content-Type": "application/json" }, body: JSON.stringify({ prefix: id, limit: 100, offset: 0 }) });
        if (!r.ok) break; const l = await r.json(); if (!Array.isArray(l) || !l.length) break;
        const d = await fetch(BASE + "/storage/v1/object/catalog", { method: "DELETE", headers: { apikey: CFG.key, Authorization: "Bearer " + tk, "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: l.map(x => id + "/" + x.name) }) });
        if (!d.ok) break;
      }
    }
  } catch (e) {}
}
window.__catImg = catImg; window.__catImgDel = catImgDel;
window.pushCloud = async function () {
  if (!active || !sess) return;
  if (busyPush) { dirtyPush = true; return; }
  busyPush = true;
  try { await doPush(); syncBiz(); catPublish().catch(() => {}); }
  catch (e) {
    storeMode = "device";
    if (e.auth || e.status === 401 || e.status === 403) { busyPush = false; enter(); return; }
  }
  busyPush = false; updateStatus();
  if (dirtyPush) { dirtyPush = false; window.pushCloud(); }
};
window.initCloud = function () {};

/* ---------- keep checking while the app is open ---------- */
async function refresh() {
  if (!active || !sess || Date.now() - lastCheck < 20000) return;
  lastCheck = Date.now();
  try {
    const shop = await getShop(); if (!shop) { if (member) enter(); return; }
    const a = { uid: sess.uid, shopId, lid, ledgerName, branches: member || !multiOk ? undefined : branches, role: member ? "employee" : "owner", mname: member ? member.name : "", status: shop.status, paid_until: shop.paid_until, name: shop.name, phone: shop.phone, country: shop.country, checked: Date.now() };
    lsSet(K.acct, JSON.stringify(a));
    if (!valid(a)) { active = false; showGate(a.status === "pending" ? "pending" : "blocked"); return; }
    await reconcile(ledShop(shop)); updateStatus();
  } catch (e) { if (e.auth) { active = false; showGate("auth"); } }
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") refresh(); else if (active) window.pushCloud();
});
window.addEventListener("online", () => { if (gateKind === "offline") enter(); else if (active) { lastCheck = 0; refresh(); } });
setInterval(() => { if (active && document.visibilityState === "visible") refresh(); }, 6 * 3600 * 1000);

/* ---------- log out ---------- */
async function logout(fromGate) {
  const owned = lsGet(K.owner) === (lid || shopId || (sess && sess.uid));
  if (owned && S.updated > lastSynced) {
    let ok = false;
    if (active) { try { await doPush(); ok = true; } catch (e) {} }
    if (!ok) { alert(g("logout_unsynced")); return; }
  }
  if (!confirm(g("logout_q"))) return;
  if (sess) { try { await api("/auth/v1/logout", { method: "POST" }); } catch (e) {} }
  [K.sess, K.acct, K.sync].forEach(lsDel); clearStash();
  if (owned) { lsDel(K.owner); lsDel(LS_KEY); }
  location.reload();
}

window.__logout = () => logout(false);
async function forceLogout() {
  if (sess) { try { await api("/auth/v1/logout", { method: "POST" }); } catch (e) {} }
  [K.sess, K.acct, K.sync, K.owner, K.base, "ecrici-join"].forEach(lsDel); clearStash(); lsDel(LS_KEY);
  location.reload();
}
async function changePassword() {
  const a = document.getElementById("lg-npw"), c = document.getElementById("lg-npw2"); if (!a || !c) return;
  if (pwProblem(a.value, "")) { toast(g("chpw_weak")); return; }
  if (a.value !== c.value) { toast(g("chpw_mismatch")); return; }
  try {
    const r = await api("/auth/v1/user", { method: "PUT", body: { password: a.value } });
    if (r.ok) { a.value = ""; c.value = ""; toast(g("chpw_ok")); }
    else if (/reauth|recent|login/i.test(JSON.stringify(r.json || {}))) toast(g("chpw_login"));
    else toast(r.status === 422 ? g("chpw_weak") : g("chpw_fail"));
  } catch (e) { toast(g("chpw_fail")); }
}

/* ---------- Settings: employees with their own login ---------- */
const team = { loaded: false, loading: false, at: 0, members: [], pending: [], err: "" };
async function loadTeam() {
  if (team.loading) return; team.loading = true;
  try {
    const a = await api("/rest/v1/rpc/team_list", { method: "POST", body: {} });
    const b = await api("/rest/v1/rpc/team_pending", { method: "POST", body: {} });
    if (a.ok && b.ok) { team.members = a.json || []; team.pending = b.json || []; team.err = ""; } else team.err = g("tl_err");
  } catch (e) { team.err = g("tl_err"); }
  team.loaded = true; team.loading = false; team.at = Date.now();
  if (ui.view === "set") { try { render(); } catch (e) {} }
}
const inviteLink = c => location.origin + location.pathname.replace(/[^/]*$/, "") + "?join=" + c;
async function teamCall(fn, body) {
  try {
    const r = await api("/rest/v1/rpc/" + fn, { method: "POST", body });
    if (!r.ok) { const m = String((r.json && (r.json.message || r.json.msg)) || ""); team.err = /plan inactive/i.test(m) ? g("tl_plan") : /too many/i.test(m) ? g("tl_full") : g("tl_err"); }
    else team.err = "";
  } catch (e) { team.err = g("tl_err"); }
  team.loaded = false; await loadTeam();
}
function teamSection() {
  if (member || !active || !teamOk) return "";
  if (!team.loading && (!team.loaded || Date.now() - team.at > 15000)) loadTeam();
  const mainNm = (lid === shopId ? ledName() : shopRow().name) || "", actBr = branches.filter(b => b.status === "active");
  const brName = id => id ? ((branches.find(b => b.id === id) || {}).name || "") : (branches.length ? mainNm : "");
  const rows = team.members.map(m => `<div class="row" style="cursor:default"><div class="main"><div class="name">${esc(m.name)}</div>${brName(m.branch_id) ? `<div class="sub">${esc(brName(m.branch_id))}</div>` : ""}</div><button class="btn small danger" data-lg-act="tm-remove" data-id="${esc(m.user_id)}">${esc(g("tl_remove"))}</button></div>`).join("");
  const pend = team.pending.map(p => { const link = inviteLink(p.code), msg = g("tl_msg", (p.branch_id ? brName(p.branch_id) : mainNm), p.name, link);
    return `<div class="card flush" style="background:var(--paper);padding:10px;display:grid;gap:8px"><div class="name">${esc(p.name)}</div>${brName(p.branch_id) ? `<div class="sub">${esc(brName(p.branch_id))}</div>` : ""}<div class="note" style="word-break:break-all;margin:0">${esc(link)}</div><div class="actions"><a class="btn small primary" href="https://wa.me/?text=${encodeURIComponent(msg)}" target="_blank" rel="noopener" style="text-decoration:none">${esc(g("tl_wa"))}</a><button class="btn small" data-lg-act="tm-copy" data-link="${esc(link)}">${esc(g("tl_copy"))}</button><button class="btn small" data-lg-act="tm-cancel" data-id="${esc(p.code)}">${esc(g("tl_cancel"))}</button></div></div>`; }).join("");
  return `<section class="sec"><h2>${esc(g("tl_t"))}</h2><div class="card form"><p class="note" style="margin:0">${esc(g("tl_p"))}</p>
    <a class="btn small" href="${lang() === "fr" ? "https://youtube.com/shorts/aDO6Q5Jn-4w" : "https://youtube.com/shorts/yZH5a2gJG0s"}" target="_blank" rel="noopener" style="text-decoration:none;display:inline-block;justify-self:start">▶ ${lang() === "fr" ? "Voir comment inviter un employé" : "Watch how to invite an employee"}</a>
    ${team.err ? `<div class="err" role="alert">${esc(team.err)}</div>` : ""}
    <div class="field"><label for="tm-name">${esc(g("tl_name"))}</label><input id="tm-name" autocomplete="off"></div>
    ${actBr.length ? `<div class="field"><label for="tm-branch">${esc(g("tl_branch"))}</label><select id="tm-branch"><option value="">${esc(mainNm)}</option>${actBr.map(b => `<option value="${esc(b.id)}">${esc(b.name)}</option>`).join("")}</select></div>` : ""}
    <button class="btn primary" data-lg-act="tm-invite">${esc(g("tl_go"))}</button>
    ${team.pending.length ? `<div class="note" style="margin:0;font-weight:600">${esc(g("tl_pend"))}</div>${pend}` : ""}
    <div class="note" style="margin:0;font-weight:600">${esc(g("tl_team"))}</div>
    ${team.members.length ? `<div class="card flush" style="background:var(--paper)">${rows}</div>` : `<div class="note" style="margin:0">${esc(g("tl_none"))}</div>`}</div></section>`;
}

/* ---------- "Set it up for me": offer + order tracker (v359) ---------- */
const SU_ST = { paid: 1, submitted: 2, progress: 3, done: 4 };
const suPrice = n => SETUPP + (Number(n) || 0) * (promo.si && promo.si.extra_price != null ? Number(promo.si.extra_price) : 200);
const suInc = () => (promo.si && promo.si.included) || 20;
const suOrder = () => (promo.st && typeof promo.st === "object" && promo.st.status) ? promo.st : null;
function suList() {
  const n = suInc();
  return `<ul style="margin:6px 0 0;padding:0 0 0 18px;display:grid;gap:4px"><li>${esc(g("su_l1", n))}</li><li>${esc(g("su_l2", n))}</li><li>${esc(g("su_l3"))}</li><li>${esc(g("su_l4"))}</li><li>${esc(g("su_l5"))}</li><li><b>${esc(g("su_l6"))}</b></li></ul>`;
}
function suTracker(st) {
  const n = SU_ST[st] || 1, T = [g("su_s1"), g("su_s2"), g("su_s3"), g("su_s4")];
  return `<ol style="list-style:none;margin:8px 0;padding:0;display:grid;gap:9px">${T.map((t, i) => {
    const d = i + 1 < n || (i + 1 === n && st === "done"), cur = i + 1 === n && !d;
    const bg = d ? "#22b573" : cur ? "var(--accent,#2447d6)" : "transparent", bd = d ? "#22b573" : cur ? "var(--accent,#2447d6)" : "currentColor";
    return `<li style="display:flex;gap:10px;align-items:center"><span style="flex:none;width:24px;height:24px;border-radius:50%;display:grid;place-items:center;font-size:.78rem;font-weight:700;background:${bg};color:${d || cur ? "#fff" : "inherit"};border:2px solid ${bd};opacity:${d || cur ? 1 : .4}">${d ? "✓" : i + 1}</span><span style="font-weight:${cur ? 700 : 500};opacity:${d || cur ? 1 : .6}">${esc(t)}</span></li>`;
  }).join("")}</ol>`;
}
/* WhatsApp chat with you (number set in admin), message already filled in */
function suWa() {
  const w = String((promo.si && promo.si.wa) || "").replace(/\D/g, ""); if (!w) return "";
  const a = shopRow() || {}, o = suOrder();
  return "https://wa.me/" + w + "?text=" + encodeURIComponent(g("su_wa_msg", a.name || "", a.phone || "", o ? o.extra : (py.extra || 0)));
}
window.__suWa = suWa;
/* the card shown on Home, Items and Settings: the offer, or the order tracker once the person has paid. act = the attribute that carries the tap */
function suOkCard() {
  if (member || !sess || py.sux || !FPC.includes(curCountry()) || suOrder()) return "";
  const pr = fmtMoney(SETUPP, curCountry(), lang());
  return `<div class="card" style="margin-top:12px"><div style="font-weight:700;text-wrap:balance">${esc(g("su_ok_h"))}</div><p class="note" style="margin:6px 0 10px">${esc(g("su_ok_p", pr))}</p>
    <button class="btn primary wide" data-lg-act="su-ok" style="display:block;width:100%;box-sizing:border-box">${esc(g("su_btn"))} · ${esc(pr)}</button>
    <button class="btn small wide" style="margin-top:8px;display:block;width:100%;box-sizing:border-box" data-lg-act="su-ok-no">${esc(g("su_ok_no"))}</button></div>`;
}
function suCardHtml(act, opts) {
  opts = opts || {};
  if (member || !sess || !FPC.includes(curCountry())) return "";
  const o = suOrder(), cc = curCountry(), l = lang();
  if (o) {
    if (o.status === "done" && !opts.settings) return "";
    const wa = o.status === "paid" || o.status === "submitted" ? suWa() : "";
    const msg = o.status === "paid" ? g("su_m_paid") : o.status === "submitted" ? g("su_m_sub") : o.status === "progress" ? g("su_work") : g("su_ready");
    const btn = wa ? `<a class="btn primary wide" href="${esc(wa)}" target="_blank" rel="noopener" style="text-decoration:none;text-align:center">${esc(g("su_wa"))}</a>` : (o.status === "done" && opts.settings ? `<button class="btn wide" ${act}="setup-open">${esc(g("st_again"))} · ${esc(fmtMoney(SETUPP, cc, l))}</button>` : "");
    return `<div class="card"><div style="font-weight:700">${esc(g("su_ord"))}</div>${suTracker(o.status)}<p class="note" style="margin:0 0 ${btn ? 10 : 0}px">${esc(msg)}</p>${btn}</div>`;
  }
  const x = Number(lsGet("ecrici-su-x")) || 0;
  if (!opts.settings && x && Date.now() - x < 7 * 864e5) return "";
  const pr = fmtMoney(SETUPP, cc, l), ep = fmtMoney(promo.si && promo.si.extra_price != null ? Number(promo.si.extra_price) : 200, cc, l);
  return `<div class="card"><div style="font-weight:700;font-size:1.05rem">${esc(g("su_h"))}</div><p class="note" style="margin:6px 0 10px">${esc(g("su_d"))}</p>
    ${opts.compact ? "" : `<div style="font-weight:600">${esc(g("su_inc"))}</div>${suList()}<p class="note" style="margin:8px 0 10px">${esc(g("su_ex", suInc(), ep))}</p>`}
    <button class="btn primary wide" ${act}="${opts.settings ? "setup-open" : "ln-setup"}">${esc(g("su_btn"))} · ${esc(pr)}</button>
    ${opts.settings ? "" : `<button class="btn small wide" style="margin-top:8px" ${act}="su-hide">${esc(g("su_later"))}</button>`}</div>`;
}
window.__setupCard = (act, opts) => { try { return suCardHtml(act || "data-act", opts); } catch (e) { return ""; } };
window.__setupOrder = () => { try { const o = suOrder(); return o && o.status !== "done" ? o : null; } catch (e) { return null; } };
function setupSection() {
  if (member || !active || !FPC.includes(curCountry())) return "";
  const c = suCardHtml("data-lg-act", { settings: true }); if (!c) return "";
  return `<section class="sec"><h2>${esc(g("st_t"))}</h2>${c}</section>`;
}
function referSection() {
  if (member || !active) return "";
  const a = shopRow(), ph = String(a.phone || "").replace(/\D/g, ""); if (!ph) return "";
  const cc = curCountry(), link = location.origin + "/?ref=" + ph, amt = fmtMoney(Math.round(priceOf(cc).base * 0.6), cc, lang());
  const wa = "https://wa.me/?text=" + encodeURIComponent(g("rf_msg", link));
  return `<section class="sec"><h2>${esc(g("rf_t"))}</h2><div class="card form"><p class="note" style="margin:0">${esc(g("rf_p", amt))}</p>
    <div class="note" style="margin:0;word-break:break-all">${esc(link)}</div>
    <button class="btn" data-lg-act="tm-copy" data-link="${esc(link)}">${esc(g("rf_copy"))}</button>
    <a class="btn primary" href="${wa}" target="_blank" rel="noopener" style="text-decoration:none;text-align:center">${esc(g("rf_wa"))}</a></div></section>`;
}

/* ---------- Settings: account block ---------- */
const baseSettings = window.viewSettings;
window.viewSettings = function () {
  const a = shopRow(), l = lang();
  const until = a.paid_until ? new Date(a.paid_until + "T12:00:00").toLocaleDateString(l === "fr" ? "fr-FR" : "en-GB", { day: "numeric", month: "long", year: "numeric" }) : "";
  const dirty = S.updated > lastSynced;
  const w = waLink("");
  return baseSettings() + shopsSection() + promoSection() + teamSection() + setupSection() + referSection() + `<section class="sec"><h2>${esc(g("acct"))}</h2><div class="card form">
    <div class="note" style="margin:0">${esc(a.phone ? "+" + a.phone : "")}${until ? " · " + esc(g("until", until)) : ""}<br>${esc(dirty ? g("sync_wait") : g("sync_ok"))}</div>
    ${member ? "" : `<button class="btn primary" data-lg-act="pay-open">${esc(g("pay_btn"))}</button>`}
    ${w ? `<a class="btn" href="${w}" target="_blank" rel="noopener" style="text-decoration:none;text-align:center">${esc(g("help"))}</a>` : ""}
    <div class="field"><label for="lg-npw">${esc(g("chpw"))}</label><input id="lg-npw" type="password" autocomplete="new-password" placeholder="${esc(g("npw"))}"></div>
    <div class="field"><input id="lg-npw2" type="password" autocomplete="new-password" placeholder="${esc(g("npw2"))}" aria-label="${esc(g("npw2"))}"></div>
    <button class="btn" data-lg-act="chpw">${esc(g("chpw_go"))}</button>
    <a class="btn" href="privacy.html" target="_blank" rel="noopener" style="text-decoration:none;text-align:center">${esc(g("f_priv"))}</a>
    <a class="btn" href="terms.html" target="_blank" rel="noopener" style="text-decoration:none;text-align:center">${esc(g("f_terms"))}</a>
    <button class="btn danger" data-lg-act="logout">${esc(g("out"))}</button>
    ${member ? "" : `<button class="btn ghost" data-lg-act="del-open" style="color:var(--bad,#b3261e)">${esc(g("del_btn"))}</button>`}</div></section>`;
};
document.addEventListener("click", e => {
  const b = e.target.closest && e.target.closest("[data-lg-act]"); if (!b) return;
  e.stopPropagation();
  if (b.dataset.lgAct === "shops") { sh.open = true; sh.view = "list"; sh.err = ""; sh.msg = ""; sh.wa = ""; drawShops(); }
  else if (b.dataset.lgAct === "sh-veil") { if (e.target === b) { sh.open = false; drawShops(); } }
  else if (b.dataset.lgAct === "sh-close") { sh.open = false; drawShops(); }
  else if (b.dataset.lgAct === "sh-open") switchLedger(b.dataset.id);
  else if (b.dataset.lgAct === "sh-all") { sh.view = "overview"; loadOverview(); }
  else if (b.dataset.lgAct === "sh-back") { sh.view = "list"; drawShops(); }
  else if (b.dataset.lgAct === "sh-add") addShop();
  else if (b.dataset.lgAct === "logout") logout(false);
  else if (b.dataset.lgAct === "del-open") { dl.open = true; dl.err = ""; dl.busy = false; drawDel(); }
  else if (b.dataset.lgAct === "del-close" || (b.dataset.lgAct === "del-veil" && e.target === b)) { if (!dl.busy) { dl.open = false; drawDel(); } }
  else if (b.dataset.lgAct === "del-bk") { try { backupNow(); } catch (x) {} }
  else if (b.dataset.lgAct === "del-go") deleteAccount();
  else if (b.dataset.lgAct === "pay-open") openPay();
  else if (b.dataset.lgAct === "su-back") { py.wt++; py.wait = false; py.busy = false; py.open = false; drawPay(); try { window.__lnPay && window.__lnPay(); } catch (x) {} }
  else if (b.dataset.lgAct === "pay-pd") { if (py.fpr === "paid" && addrUrl()) lsSet(addrKey(), "1"); py.wt++; py.wait = false; py.busy = false; py.open = false; drawPay(); try { window.__payDirect && window.__payDirect(); } catch (e) {} }
  else if (b.dataset.lgAct === "pay-close" || (b.dataset.lgAct === "pay-veil" && e.target === b)) { if (py.fpr === "paid" && addrUrl()) lsSet(addrKey(), "1"); py.wt++; py.wait = false; py.busy = false; py.open = false; drawPay(); }
  else if (/^ad-(cp|wa|cu)$/.test(b.dataset.lgAct)) addrAct(b.dataset.lgAct);
  else if (b.dataset.lgAct === "setup-open") openExtra("setup");
  else if (b.dataset.lgAct === "su-ok") { try { openExtra("setup"); } catch (x) {} }
  else if (b.dataset.lgAct === "su-ok-no") { try { lsSet("ecrici-su-x", String(Date.now())); } catch (x) {} py.sux = true; drawPay(); }
  else if (b.dataset.lgAct === "su-ex") { py.extra = Math.max(0, Math.min(180, (py.extra || 0) + (Number(b.dataset.d) || 0))); drawPay(); }
  else if (b.dataset.lgAct === "pay-m") { py.months = Number(b.dataset.m) || 1; drawPay(); }
  else if (b.dataset.lgAct === "ex-days") { py.days = Number(b.dataset.d) || 7; drawPay(); }
  else if (b.dataset.lgAct === "ai-pl") { py.aip = b.dataset.p === "b" ? "b" : "a"; py.err = ""; drawPay(); }
  else if (b.dataset.lgAct === "ex-tab") { py.kind = b.dataset.k === "boost" ? "boost" : "feat"; py.sel = []; py.err = ""; drawPay(); }
  else if (b.dataset.lgAct === "ex-item") { const i = Number(b.dataset.i), k = py.sel.indexOf(i); if (k >= 0) py.sel.splice(k, 1); else if (py.sel.length < 3) py.sel.push(i); drawPay(); }
  else if (b.dataset.lgAct === "ex-one") { py.one = Number(b.dataset.i); py.err = ""; drawPay(); }
  else if (b.dataset.lgAct === "ex-pkg") { py.pkg = b.dataset.p || ""; drawPay(); }
  else if (b.dataset.lgAct === "ex-renew") openExtra("boost", { item: b.dataset.n || "", pkg: b.dataset.p || "" });
  else if (b.dataset.lgAct === "ex-branch") { sh.open = false; drawShops(); openExtra("branch", { id: b.dataset.id, name: b.dataset.name }); }
  else if (b.dataset.lgAct === "ex-promo") openExtra("feat");
  else if (b.dataset.lgAct === "pay-go") sendClaim();
  else if (b.dataset.lgAct === "pay-fp") startFp();
  else if (b.dataset.lgAct === "pay-op") { py.ph = ((document.getElementById("pay-ph") || {}).value || py.ph); py.op = b.dataset.op; py.err = ""; drawPay(); }
  else if (b.dataset.lgAct === "pay-dp") startDp();
  else if (b.dataset.lgAct === "pay-wc") { py.wt++; py.wait = false; py.busy = false; drawPay(); }
  else if (b.dataset.lgAct === "pay-cp") { try { navigator.clipboard.writeText(payLines().join("\n")); py.copied = true; drawPay(); setTimeout(() => { py.copied = false; drawPay(); }, 1500); } catch (x) {} }
  else if (b.dataset.lgAct === "pay-chk") { py.open = false; drawPay(); enter(); }
  else if (b.dataset.lgAct === "chpw") changePassword();
  else if (b.dataset.lgAct === "tm-invite") { const n = ((document.getElementById("tm-name") || {}).value || "").trim(); if (n) { const bs = document.getElementById("tm-branch"), body = { p_name: n }; if (bs && bs.value) body.p_branch = bs.value; teamCall("team_invite", body); } }
  else if (b.dataset.lgAct === "tm-copy") copyText(b.dataset.link);
  else if (b.dataset.lgAct === "tm-cancel") teamCall("team_cancel", { p_code: b.dataset.id });
  else if (b.dataset.lgAct === "tm-remove") { if (confirm(g("tl_rm_q"))) teamCall("team_remove", { target: b.dataset.id }); }
}, true);

/* ---------- subscription payment (customer says "I have paid", admin confirms) ---------- */
const YEARPAYS = 10, SETUPP = 5000;   // 12 months = pay 10 months. Set-up service price (FCFA, same as the server)
const subCost = (base, m) => base * (m === 12 ? YEARPAYS : m);
const FEATP = { 7: 2000, 14: 3500, 30: 6000 }, BOOSTP = { 7: 1000, 14: 1800, 30: 3000 };   // FCFA, same as the server (fedapay.ts)
const promo = { info: null, pk: null, my: null };
const py = { aip: "a", aipl: null, kind: "sub", extra: 0, days: 7, sel: [], pkg: "", one: -1, bid: "", bname: "", fk: "", open: false, months: 1, err: "", busy: false, sent: false, copied: false, fpr: "", fpd: "", op: "", ph: "", wait: false, pid: "", url: "", tok: "", wt: 0 };
const DP = {
  BJ: { ops: [["mtn", "MTN"], ["moov", "Moov"], ["celtiis", "Celtiis"]], dial: "229", len: [8, 10], ph: "01 97 00 00 00" },
  TG: { ops: [["moov", "Moov"], ["tmoney", "Mixx by Yas"]], dial: "228", len: [8], ph: "90 00 00 00" },
  CI: { ops: [["mtn", "MTN"], ["moov", "Moov"], ["orange", "Orange"]], dial: "225", len: [10], ph: "05 00 00 00 00" },
  SN: { ops: [["orange", "Orange"], ["free", "Free"]], dial: "221", len: [9], ph: "77 000 00 00" },
  BF: { ops: [["moov", "Moov"], ["orange", "Orange"]], dial: "226", len: [8], ph: "70 12 34 56" },
  ML: { ops: [["orange", "Orange"]], dial: "223", len: [8], ph: "70 12 34 56" },
};
const dpDigits = (cc, raw) => { const c = DP[cc]; let d = String(raw || "").replace(/\D/g, ""); if (c && d.startsWith(c.dial) && !c.len.includes(d.length)) d = d.slice(c.dial.length); return d; };
const FPC = ["BJ", "TG", "CI", "SN", "BF", "ML", "NE"], FPC_SUB = FPC.concat(["GN"]);   // Guinea: subscription only (paid in GNF)
const OPLOGO = { celtiis: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEgAAABICAMAAABiM0N1AAABYWlDQ1BJQ0MgUHJvZmlsZQAAeJydkDtLA0EURs8mihqNIIqNzYIiFlE0ImphYRIUH0UUi2i32WweEDfDZn2ktrEUbFJY6R/QRgjBR2FhoZUgFmIq/4ABETSMbCJEsRD8mns48zEzXHD1aUKkG4B107aWZwNqZHVNbSrhoR0vzUxqelZMh8OLAJupzQy/8nqP4sy7Qeeu52J7PnE2c7twHjLPejbyv/s/4okZWR34AAxdWDYoMaB3yxYO7wJdVmR1DZQDhxM1PnY4WuOramdlOQjKA6DqSS0Gyhvgi37ziW/89a6T1lAqK9JaTg2P/vHbf8Q2tm1nBjMiZ6USSVudFiJtqHOmPuRT/cMjY+DsvNYuL1V3qXTf1N1OCaYupJTFupu/gJNx8BTqbmACOlrhuiA0S6sqN+CKx+HlGLxh6DyFlo9sfNRfPVfaAtD4JGW5H5r2obIn5fuhlJUjcD/CpfkJbixoMtoMl+EAAABIUExURR85bvz9/e/z+DJKZllqjpbCKUliaIuzSWyQTZCdtY+6LKm1yqKuw3eHpLnF15ilu2FyknyLqG6VMZnCRzVYLjtSgExwM5CdtOAdfigAAAAYdFJOU/4B/v33/vn//f///mf//2uzlf/+///+gCSOECkAAAP7SURBVHjatZiJsqsgDEB5JgYQl9Zu//+nL2ET19pOb6ajVuUQQkIi6t+RtFdEAKUAEK/t4atq98lwIbUQurSfgtqL2pE91iboRepA6HUSNIB6IzCcAClUJwTVO9BVnZTrMQjVacEDkAL1gYDaA7XqQ2m3QYP6WIYtUKu+kHYNUl/KCmSeJKYGCufTFl+CjK5vEhjmVuuP5g7noOvz1tSGO9B13XwESp6pooFM3Ygq1HgQgB9mOJ0zk4oObRhQk+fVBKbRxNrpU6PECTR4jXhs97EeZYhUy4GvNkEARFQoO2QQeNDYhB8z2FT6zrStdQkMa1prbWg2cwJ68Z+xbp5NLUp5ozP3OW6aXaYjyC3r+4ogRsPIKoxiprv2sxdVWy+PWqzopbml5xRAbehHw118iEGjijajHX2ayDJFpDDokkBARuaqHlllujUbngmGjaP1Leo05ozgQVHjOGLQNw8w9cbISJs7O9fdiErl0AU0hK5MDDFWyyPHrVAhmkxVl84xMGgrg3Ho7jlRRpoyuC8M2lqmSbOF6KPQVZsLEbFFPefRV+5RvN9XPSis5LiIN9XuBEF4k9tUrDK63kH8C/G4WCrVcSKjCAqnA9D1TWLFCeQXFkQMR1il3mxSxOm5v540Qssny3cCIoHKFpRyIsi7LJ2UVc5f9phA4X/liqFx/7EFxmw5GTXdhz5dQxxabGJnoK5K+AAKIn3arrNVH3pCwNwSg7pIMANJE0RX0dKmNhhHQbyWHktj02zWPMh6K+dSIDaCAprHtjv9FMZrMWMSqE83zoLi9NgY62H6lxpZDKIOQD5gkkkYg4Xfia95G3Ubnr20kYyFqqQBhhABP/Fclju+7bw7AXshlcZ2i1lD8TmbQNcYtJNhXOim8EBR1Q+iL2MN0kt9DNp/i7mK7hzcfGac6A2lH02ePS1sYLlX1wWH6PitXuYjG4/sHCTP7DRpmJZa/+XygJBIJYemjDzVEfI4lBV89ci3pqU2Lv5UrOpbmfFdMRnTkWI9ngBPo32e2Uog2C0XIVthmY7i2LhiY4mZb73w26parYsugy45ZXOPjSTiZgfEnA6tX+Msuw90zsrqYjEEW5uLCLFSkzDrlAbBsR/BDawgeA5t9peirJGkmAuWVWrk9ilzklz7MGCQI7+CvYpCK+ZtKRHMuj7OoBCnPsjRG5uddyq0po8HgJ0C1LHncfRxM68RyJHXkc6DhrIYfZeSYziwzdnpoXesE+cID6JZefy2wuf2DmVozlnV9ZJjOr4B/G9WsKuv5TL/hMBvObj8qIHvOPB3n1k/+/D7ijT87cfx7z7Xf7eB8MMtjd9tsvxu2+eHG1E/3Brb36wbvtj1+3D78D9/eyXBS3a6/gAAAABJRU5ErkJggg==", mtn: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEgAAABICAMAAABiM0N1AAABYWlDQ1BJQ0MgUHJvZmlsZQAAeJydkDtLA0EURs8mihqNIIqNzYIiFlE0ImphYRIUH0UUi2i32WweEDfDZn2ktrEUbFJY6R/QRgjBR2FhoZUgFmIq/4ABETSMbCJEsRD8mns48zEzXHD1aUKkG4B107aWZwNqZHVNbSrhoR0vzUxqelZMh8OLAJupzQy/8nqP4sy7Qeeu52J7PnE2c7twHjLPejbyv/s/4okZWR34AAxdWDYoMaB3yxYO7wJdVmR1DZQDhxM1PnY4WuOramdlOQjKA6DqSS0Gyhvgi37ziW/89a6T1lAqK9JaTg2P/vHbf8Q2tm1nBjMiZ6USSVudFiJtqHOmPuRT/cMjY+DsvNYuL1V3qXTf1N1OCaYupJTFupu/gJNx8BTqbmACOlrhuiA0S6sqN+CKx+HlGLxh6DyFlo9sfNRfPVfaAtD4JGW5H5r2obIn5fuhlJUjcD/CpfkJbixoMtoMl+EAAACQUExURRZcZKOYJKGnV+zOHfvOCeHo5vq3CqSrolxxHyhZMOnZU6/S2NOzF1+Tnv7MCRRmhGGNW1dvWt/gpNUHHhcYGNyiprIJHJJ4HP8AAEl5ibHDZt94hXCDKX9/f9R/KrvWvMg5Sau1xMOqdd2+yXuvwLB0eMVOXf7LAAAAAP7WBf//AP3UBPrGDPDULf3UBP+qARdg0gkAAAAwdFJOU////+1l/wj/////////Gf///////////wH/////Agb///////////4A+wKyLf+UBNpGH3QAAAQASURBVHjatZgLe6I6EIYngZAQQC7WWrW73cs5y0Uu///f7RdAQGtbUXaep9yEt99MJskklF21oihwXJW2bR9bw0W5Gn64YnTtYWNeLu3ays/Mqu3SsJobQY0DLfax/TadWPvgaEOX09wCAqasLxhntLpsX/oChBB8gulZQL0LFV1iHPtTSo+ynUsUXco5folpUcfVBWkKwg83yBlEtR9cAznZ9/pGTIuqv09jPoKabHWcwenca96DimxlzeKAZK1G7+h+zjmJTu3lHGdzjHfOqe060EuR1XdwTMSz4mUCctDu6V2GLHBGUJOV+Z2gNC+7putAdwVoCNMAKu52rHeu6EBosQc4ILUtRybS9WOg2sSbHop0339NvAmeTQRpbY6VtuZJgm/0kq3GRzpJEm2ZozVL5Sp7oWkuWklAgSfeQhKc+Wk+Jyup+DZ2Vv1GsMALKRCSM2ZVt3bebwUh1FNB0vN2gReQJ2Gc3Z7eVIyeJXInhPBEsPPCnXx6iiXf5jf6BkVDm+lkJ8HZeQLekYhBSm4F1Rk1pxAZx4SQ0hMCngUSIM79PLWQClZvuMuvB6mhIRv1Wxh6woMoYdougG+S+bmlmOaKKRhOmrH8ek6SPRGE7z0I8sKQcIEY4SvLdSNyGXMV4+TuX9l1SfYAqhIJ0n9eK8i0v3iSrWeKXCKmVaT3URzHX4LQL5JExkEQhBRCkhCtIIAY5y5ArxVXPHY/BE2HNK0TGZLhtCDeghir9KtfmROzEKbroCOdj436l/i56xW1nkFplaOz5Dh2p7ZxLuuVdyCfbw4bCVHkCdnltc9MpIYkx5WVVubwGShnvw7P643xzxOtZ/iGlNYRKaMNehgij2eIVWXuP1LENj/W6/Xht1G07dqAE0X4U5bmUWQYSIKopeH2lJ8XoByegbN+PvwkkXRhNV8aUzpyYby/NRe4VdYAmk4gOZPwzJA2gehCbUD4/xHFxsU9KdxGbhS4PHL5PjplwzSPTCBZIjY/nsH6I0QfXYD2DEkNUKQTA3rdKw5QTFx/AIJnMt6IzQEsIftXKmSjOSgduxHyEVdVWkEOd+PIVWNCTqaQnHERx4b1+/+TZ3ioMOhaSqX+q1Ks8k1KmoeV6cj+2GmdcWDI/S36vnzC2CjE+5EI7W2djx3WdBg5mx19tuUyMayToJvnyOlQaySCxTlGgO08kH02+Pcs398y5ucza5uz6WhYbqT+zFoS09HVYm1mMdBOkGdT9r1mpuzzIuLOusYUEcuVNYsVWvCtzB8SdCr9FitGlyuP23g/FOnFlxDLLWoeWGY1xb9Z+C23FF1ucbzccn25DYR5WxrlJ1say22yjNs+6YPbPgtuRC24NbbcZt1924d/AUatvb6/iHQ0AAAAAElFTkSuQmCC", moov: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEgAAABICAMAAABiM0N1AAABYWlDQ1BJQ0MgUHJvZmlsZQAAeJydkDtLA0EURs8mihqNIIqNzYIiFlE0ImphYRIUH0UUi2i32WweEDfDZn2ktrEUbFJY6R/QRgjBR2FhoZUgFmIq/4ABETSMbCJEsRD8mns48zEzXHD1aUKkG4B107aWZwNqZHVNbSrhoR0vzUxqelZMh8OLAJupzQy/8nqP4sy7Qeeu52J7PnE2c7twHjLPejbyv/s/4okZWR34AAxdWDYoMaB3yxYO7wJdVmR1DZQDhxM1PnY4WuOramdlOQjKA6DqSS0Gyhvgi37ziW/89a6T1lAqK9JaTg2P/vHbf8Q2tm1nBjMiZ6USSVudFiJtqHOmPuRT/cMjY+DsvNYuL1V3qXTf1N1OCaYupJTFupu/gJNx8BTqbmACOlrhuiA0S6sqN+CKx+HlGLxh6DyFlo9sfNRfPVfaAtD4JGW5H5r2obIn5fuhlJUjcD/CpfkJbixoMtoMl+EAAACQUExURetpIuluNdx0RrFeGtmul+dsNPfp3uqbcv+qVfBtMf//APV3bVVVKqpVVf+qAP//f////+HAp38AALtwSL2EYepqMAAAAP768PhxM9loNfDHrdR2Svrn1Ou1luWXcPPZxuptNOqoh/8AANtoM9eXdue7pPTTuvFwNdOJZtiCWfx8PuSEV/FxNdioj/9VVe5tM9aIbdUAAAAwdFJOUxPd/wX/Wv//A5QBBwYDAwIB/wL///4A//v/////////a/8BL////7D//wb/lP8DtFV2rJkAAAReSURBVHjatZgJe6I6FIYDIrR1ts69ELILJiwi+v//3f1CwbZX7bgw6VPAwHmTs+RkIdnZ8rL/gSshy+W6PqDU6+VyQ1D1Y/9yXoKcq1z8wmWzfg7SND+WNA2e1xu8+LW4ErTfZtl2XQ+ynwuq6rV/u78GhA/JLj2lTKx0R4aP/gAiL9kGmPSLkue7TfZCvgSVJFss8y8xb6jlIiPlZVC5z8jhj5gBdSDZvrwEwvP6KsyAWp8Iv1v52+5qDki7bx9t/g6C1vUNHJBqWPQU9JSR4CYOSAGB2P9A5HbOG4l8BpX7RX0zx2u3mHxHJsV2d3C8xSflyOiw9V2cIQq276BFtrmTA9LmzXUD6Dup7wfV5PsEerpbsVG5pzfQvtw8wPHKYYxmQ27ZPQbaDTkMf5v0wbIZMD/L5/wxTv5c/vTpiaQPF4KUuLjkMnaT4xZk9fvsYO20FmnQ2u66wft7dcHUTFFasFZSfl0fYe7yrGaMU6qCgtKKpSJJBBii02Gad6F/yk90w7SxuwTiYRTHVaiNlJVmTSWl0aKqRMir8MRvmN6D9DzIVJYbWbWGKkcrwanrpcTNCspPlAwIOe98gCLTy0hWVrog5LKQlQgUbSztI6pPrYX1xiVQb4zEv5U9E04qyQU8YIU0XIpTgeVHUKJbby/WWu1VcBQU00jZNLgZaZsqbpmj1AXnQOv30DGwL+6ASAEtNFUCChWxlLIIC9haKsE8eNKMhUerr8nhqI2mVCZvISRFlwjRtyLRTESR88GplesRBsJH6ijR8mSSPpB6ekRHKLVpaiWlRjBROKdafKwAKiArrONKtEoh2LUqQhZqXqngFNQAgGgWFW4cYUP9vQ09HsGJ1v37qh+/qVqtuLa8OwUVNMaIgHHiGMYxVLoYQg1okaSmgeFUROmrBBRGcIoXAnQ9StdHEJo2EeU2llFM7dBwE1MHWeujExW9wI9eUud/Wx0yL6TYBDq8+8xZ36ney+JTkfoxi4cW1jOcxq+VhEaoa3yvBgAreDipNrkf3bXNYGdFJQyOYQC1IoSEQBvGeEtJ3sE8cQT46Dcru8n9Y0Ai0IyAZWIfi+ZfgELhqOwHk8Q0gnzfNGIIDq82JJhoCz5Z+xjZaIkLPxQ8jf8DTRz85WAazZBNLOR5r3TOIu87gVDUieLcFOEEGgctWkUzYReyZuyE975Xs/NuEO2gG08Z9JVWKxTnOOcTiExppCuKsZPDE2vwpRZMKx34C2NtgZpEhIM/u6TwP13UR+GURqbExo6pYXTIcBuvYwXT3Cc8P0SQLxNPS/JxjryQatNLyWXkDNKMBR9T7S3zrH6FqheS/6oMrgcxxs5PR+Xq8gSZ3jhBltnq8Sl75Xcxcy0i5lvWYJX0WJcwO27nXfrNthj1y+PDLMvj+RbsuD6whSB/Y1Mz3zZrto3ffFvR+TbH/nGe7fp8BwjzHWmAtJ3nkGU69skfPvaZ8SBqxqMxX/n5sC6987DuvuPD/wDMysOo2nj9BgAAAABJRU5ErkJggg==" };
const opImg = (id, sz) => OPLOGO[id] ? `<img src="${OPLOGO[id]}" alt="" width="${sz}" height="${sz}" style="width:${sz}px;height:${sz}px;border-radius:50%;flex:none">` : "";
window.__payLogos = () => { try { const d = DP[curCountry()]; return d ? d.ops.filter(x => OPLOGO[x[0]]).map(x => `<span style="display:inline-flex;align-items:center;gap:6px;font-weight:700;font-size:.85rem">${opImg(x[0], 26)}${esc(x[1])}</span>`).join("") : ""; } catch (e) { return ""; } };
const payLines = () => { const t = CFG.payTo || {}, cc = curCountry(); const v = t[cc] || t.default || []; return (Array.isArray(v) ? v : [String(v)]).filter(Boolean); };
async function openPay() {
  if (member) return;
  py.kind = "sub"; py.fk = ""; py.sux = false;
  py.open = true; py.err = ""; py.busy = false; py.sent = false; py.copied = false; py.months = 1; py.fpr = ""; py.wait = false; try { const p0 = String((shopRow() || {}).phone || "").replace(/\D/g, ""); py.ph = py.ph || dpDigits(curCountry(), p0); } catch (x) {} py.pid = ""; py.url = ""; py.tok = ""; drawPay();
  try { const r = await api("/rest/v1/pay_claims?select=months&status=eq.pending&limit=1"); if (r && r.ok && Array.isArray(r.json) && r.json.length) { py.sent = true; if (py.open) drawPay(); } } catch (x) {}
}
const bxOn = () => !!(promo.pk && promo.pk.length && promo.my && promo.my.live !== false);
const bxPk = () => (promo.pk || []).find(p => p.id === py.pkg) || null;
const payAmt = () => py.kind === "ai" ? Number(((py.aipl || {})[py.aip] || {}).p || 0) : py.kind === "branch" ? priceOf(curCountry()).extra : py.kind === "feat" ? FEATP[py.days] : py.kind === "boost" ? (bxOn() && bxPk() ? Number(bxPk().price) : BOOSTP[py.days]) : py.kind === "setup" ? suPrice(py.extra) : subCost(priceOf(curCountry()).base, py.months);
const payBody = () => { const b = { action: "create", shop_id: shopId || sess.uid, kind: py.kind, origin: location.origin };
  if (py.kind === "sub") b.months = py.months; else if (py.kind === "branch") b.branch_id = py.bid; else if (py.kind === "setup") b.extra = py.extra || 0; else if (py.kind === "ai") b.plan = py.aip; else if (py.kind === "boost" && bxOn()) { const pk = bxPk(), it = promo.my.items[py.one]; b.pkg = py.pkg; b.days = pk ? pk.days : py.days; b.items = it ? [it.n] : []; } else { b.days = py.days; if (py.kind === "boost") b.items = (promo.info && promo.info.items || []).filter((x, i) => py.sel.includes(i)); }
  return b; };
const exErr = e => ({ city_full: g("ex_e_city"), plan: g("ex_e_plan"), not_eligible: g("ex_e_el"), items: g("ex_e_items"), pkg: g("bx_e_pkg"), limit: g("bx_e_limit"), setup_open: g("ex_e_setup") })[e] || g("pay_fail");
function openExtra(kind, ctx) {
  if (member) return;
  py.kind = kind; py.open = true; py.err = ""; py.busy = false; py.sent = false; py.fpr = ""; py.fk = ""; py.wait = false; py.pid = ""; py.url = ""; py.tok = ""; py.sel = []; py.one = -1; py.extra = 0; py.pkg = (ctx && ctx.pkg) || ""; if (ctx && ctx.item && promo.my) py.one = (promo.my.items || []).findIndex(x => String(x.n).toLowerCase() === String(ctx.item).toLowerCase()); py.days = 7; py.bid = (ctx && ctx.id) || ""; py.bname = (ctx && ctx.name) || "";
  if (!py.ph) { try { py.ph = dpDigits(curCountry(), String((shopRow() || {}).phone || "")); } catch (x) {} }
  drawPay();
}
const bxDt = (d, l) => new Date(d + "T12:00:00").toLocaleDateString(l === "fr" ? "fr-FR" : "en-GB", { day: "numeric", month: "short" });
function boostUI(cc, l) {
  const m = promo.my, items = m.items || [], pks = promo.pk;
  if (!bxPk()) py.pkg = (pks.find(p => p.id === "popular") || pks[0]).id;
  const run = {}; (m.campaigns || []).forEach(c => { if (c.status === "active" && c.until) run[String(c.item).toLowerCase()] = c.until; });
  const grid = items.length ? items.map((it, k) => {
    const on = py.one === k, un = run[String(it.n).toLowerCase()], ph = !it.i;
    const th = it.i ? `<img src="${esc(it.i)}" alt="" width="48" height="48" loading="lazy" style="width:48px;height:48px;object-fit:cover;border-radius:10px;flex:none;background:#fff">` : `<span style="width:48px;height:48px;border-radius:10px;flex:none;background:rgba(127,127,127,.22)"></span>`;
    return `<button class="btn${on ? " primary" : ""}" data-lg-act="ex-one" data-i="${k}" ${ph ? "disabled" : ""} style="display:flex;gap:10px;align-items:center;text-align:left;padding:8px;min-height:64px;width:100%;box-sizing:border-box;overflow:hidden">${th}<span style="min-width:0;flex:1"><b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${on ? "✔ " : ""}${esc(it.n)}</b><small style="display:block;opacity:.85">${esc(it.f || "")}${it.c ? " · " + esc(it.c) : ""}</small>${un ? `<small style="display:block;font-weight:700">${esc(g("bx_on", bxDt(un, l)))}</small>` : ph ? `<small style="display:block">${esc(g("bx_nophoto"))}</small>` : ""}</span></button>`;
  }).join("") : `<p class="note" style="margin:0">${esc(g("bx_none"))}</p>`;
  const pkh = pks.map(p => `<button class="btn${py.pkg === p.id ? " primary" : ""}" data-lg-act="ex-pkg" data-p="${esc(p.id)}" style="text-align:left;padding:10px;width:100%"><b>${esc(l === "fr" ? p.name_fr : p.name_en)}</b> · ${esc(g("ex_days", p.days))} · <span style="white-space:nowrap">${esc(fmtMoney(p.price, cc, l))}</span><small style="display:block;opacity:.85">${esc(l === "fr" ? p.perk_fr : p.perk_en)}</small></button>`).join("");
  const it = items[py.one];
  const pv = it ? `<p class="note" style="margin:0"><b>${esc(g("bx_h3"))}</b></p><div style="display:flex;justify-content:center"><div style="width:156px;border-radius:14px;overflow:hidden;border:1px solid var(--line,#ccc);background:var(--card,#fff);text-align:left"><div style="position:relative;aspect-ratio:1;background:#fff"><img src="${esc(it.i || "")}" alt="" style="width:100%;height:100%;object-fit:cover;display:block"><span style="position:absolute;left:6px;top:6px;background:rgba(10,15,44,.85);color:#F6D58A;font-size:10px;font-weight:700;padding:2px 9px;border-radius:99px">${esc(g("bx_spn"))}</span></div><div style="padding:8px"><div style="font-size:13px;font-weight:700;line-height:1.25;max-height:2.5em;overflow:hidden">${esc(it.n)}</div><div style="font-size:15px;font-weight:800;margin-top:3px">${esc(it.f || "")}</div><div style="font-size:11px;opacity:.7;margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(m.shop || "")}${m.city ? " · " + esc(m.city) : ""}</div></div></div></div>` : "";
  return `<p class="note" style="margin:0"><b>${esc(g("bx_h1"))}</b></p><div style="display:grid;grid-template-columns:minmax(0,1fr);gap:6px;max-height:230px;overflow:auto">${grid}</div><p class="note" style="margin:0"><b>${esc(g("bx_h2"))}</b></p><div style="display:grid;grid-template-columns:minmax(0,1fr);gap:6px">${pkh}</div>${pv}<p class="note" style="margin:0;font-size:12px">${esc(g("bx_note"))}</p>`;
}
function exHead(cc, l) {
  if (py.kind === "setup") {
    const e = py.extra || 0, ep = promo.si && promo.si.extra_price != null ? Number(promo.si.extra_price) : 200, mx = 180;
    const bk = member ? "" : `<button class="xbtn in" data-lg-act="pay-close" aria-label="${esc(g("pay_cls"))}"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" fill="none"/></svg></button><button class="btn small ghost bk" data-lg-act="pay-close" style="position:relative;top:-8px;margin:0 0 0;justify-self:start;width:auto!important;min-width:0!important;height:38px;padding:0 16px">${esc(g("su_back"))}</button>`;
    return `${bk}<h2 style="margin:0;font-size:clamp(.95rem,4.8vw,1.3rem);white-space:nowrap">${esc(g("su_h"))}</h2><p class="note" style="margin:0">${esc(g("su_d"))}</p>
    <div class="card" style="padding:12px"><div style="font-weight:600">${esc(g("su_inc"))}</div>${suList()}</div>
    <div class="card" style="padding:12px;display:flex;align-items:center;gap:10px;justify-content:space-between"><div><div style="font-weight:600">${esc(g("su_extra"))}</div><div class="note" style="margin:0">${esc(g("su_each", fmtMoney(ep, cc, l)))}</div></div>
      <div style="display:flex;align-items:center;gap:8px"><button class="btn small" data-lg-act="su-ex" data-d="-5" ${e <= 0 ? "disabled" : ""} aria-label="-5">−5</button><b style="min-width:2ch;text-align:center">${e}</b><button class="btn small" data-lg-act="su-ex" data-d="5" ${e >= mx ? "disabled" : ""} aria-label="+5">+5</button></div></div>
    <div style="display:flex;justify-content:space-between;font-weight:700"><span>${esc(g("su_total"))}</span><span>${esc(fmtMoney(suPrice(e), cc, l))}</span></div>`;
  }
  const dayBtn = (tbl, d) => `<button class="btn${py.days === d ? " primary" : ""}" data-lg-act="ex-days" data-d="${d}" style="flex:1;padding:10px 4px">${esc(g("ex_days", d))}<br><small>${esc(fmtMoney(tbl[d], cc, l))}</small></button>`;
  const days = tbl => `<div style="display:flex;gap:8px">${[7, 14, 30].map(d => dayBtn(tbl, d)).join("")}</div>`;
  if (py.kind === "ai") {
    const P = py.aipl || {}, pb = k => { const x = P[k] || {}; return `<button class="btn${py.aip === k ? " primary" : ""}" data-lg-act="ai-pl" data-p="${k}" style="flex:1;padding:12px 4px"><b>${esc(g("ai_msgs", x.m || 0))}</b><br><small>${esc(fmtMoney(Number(x.p || 0), cc, l))}</small></button>`; };
    return `<h2>${esc(g("ai_t"))}</h2><p class="note" style="margin:0">${esc(g("ai_p"))}</p><div style="display:flex;gap:8px">${pb("a")}${pb("b")}</div><p class="note" style="margin:0">${esc(g("ai_30"))}</p>`;
  }
  if (py.kind === "branch") return `<h2>${esc(g("ex_t_branch"))}</h2><p class="note" style="margin:0"><b>${esc(py.bname)}</b> · ${esc(g("ex_p_branch"))}</p>`;
  const i = promo.info || {}, el = !!(i.verified && i.logo), items = i.items || [];
  const tab = (k, lbl) => `<button class="btn${py.kind === k ? " primary" : ""}" data-lg-act="ex-tab" data-k="${k}" style="flex:1;padding:10px 4px">${esc(lbl)}</button>`;
  let h = `<h2>${esc(g("ex_t_promo"))}</h2><div style="display:flex;gap:8px">${tab("feat", g("ex_feat"))}${tab("boost", g("ex_boost"))}</div>`;
  if (py.kind === "feat") h += `<p class="note" style="margin:0">${esc(el ? g("ex_feat_p") : g("ex_need"))}</p>${el ? days(FEATP) : ""}`;
  else if (bxOn()) h += boostUI(cc, l);
  else h += `<p class="note" style="margin:0">${esc(g("ex_boost_p"))}</p><p class="note" style="margin:0">${esc(g("ex_pick"))}</p><div style="display:grid;gap:6px;max-height:190px;overflow:auto">${items.map((n, k) => `<button class="btn${py.sel.includes(k) ? " primary" : ""}" data-lg-act="ex-item" data-i="${k}" style="text-align:left">${py.sel.includes(k) ? "✔ " : ""}${esc(n)}</button>`).join("")}</div>${days(BOOSTP)}`;
  return h;
}
/* after a payment: show the shop its own address (once), with copy, WhatsApp share, QR code and a shortcut to customize it */
const SUBRES = ",www,admin,market,app,api,mail,email,shop,shops,s,blog,help,support,ecrici,static,cdn,test,dev,staging,status,docs,ftp,smtp,webmail,login,auth,pay,billing,dashboard,my,go,";
function addrUrl() { const s = String((promo.info && promo.info.slug) || "").toLowerCase(); return /^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/.test(s) && SUBRES.indexOf("," + s + ",") < 0 ? "https://" + s + ".ecrici.com" : ""; }
const addrKey = () => "ecrici-addr-seen:" + (sess && sess.uid || "");
function addrCard() {
  if (member || !sess) return "";
  if (promo.info == null) { if (!py._pl) { py._pl = 1; loadPromo().then(() => { if (py.open) drawPay(); }); } return ""; }
  const u = addrUrl(); if (!u || lsGet(addrKey())) return "";
  return `<div class="card" style="margin:12px 0 0;padding:14px;text-align:center"><b style="display:block;font-size:17px">${esc(g("ad_t"))}</b><p class="note" style="margin:6px 0 4px">${esc(g("ad_p"))}</p>
    <div style="font-weight:800;font-size:17px;word-break:break-all;margin-bottom:10px">${esc(u.replace("https://", ""))}</div>
    <img id="lg-qr" alt="QR" width="150" height="150" style="display:none;margin:0 auto 6px;border-radius:12px;border:1px solid var(--line,#ddd);background:#fff">
    <p class="note" id="lg-qrh" style="display:none;margin:0 0 10px">${esc(g("ad_qrh"))}</p>
    <div class="actions" style="flex-wrap:nowrap"><button class="btn" style="flex:1" data-lg-act="ad-cp">${esc(py.adCp ? g("ad_cpd") : g("ad_cp"))}</button><button class="btn primary" style="flex:2" data-lg-act="ad-wa">${esc(g("ad_wa"))}</button></div>
    <div class="actions" style="flex-direction:column"><a class="btn" id="lg-qrs" data-lg-act="ad-qr" download="ecrici-qr.png" href="#" style="display:none;text-decoration:none;text-align:center">${esc(g("ad_qr"))}</a><button class="btn" data-lg-act="ad-cu">${esc(g("ad_cu"))}</button></div>
    <p class="note" style="margin:8px 0 0;font-size:12px">${esc(g("ad_cuh"))}</p></div>`;
}
function addrQr() {
  const u = addrUrl(), im = document.getElementById("lg-qr"); if (!u || !im) return;
  const go = () => { try { const q = window.qrcode(0, "M"); q.addData(u); q.make(); const n = q.getModuleCount(), cs = 10, m = 4, W = (n + 2 * m) * cs, c = document.createElement("canvas"); c.width = c.height = W; const x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, W, W); x.fillStyle = "#000"; for (let r = 0; r < n; r++) for (let j = 0; j < n; j++) if (q.isDark(r, j)) x.fillRect((j + m) * cs, (r + m) * cs, cs, cs); const png = c.toDataURL("image/png"); const i2 = document.getElementById("lg-qr"); if (!i2) return; i2.src = png; i2.style.display = "block"; const s = document.getElementById("lg-qrs"); if (s) { s.href = png; s.style.display = "block"; } const h2 = document.getElementById("lg-qrh"); if (h2) h2.style.display = "block"; } catch (e) {} };
  if (window.qrcode) return go();
  const sc = document.createElement("script"); sc.src = "qr.js"; sc.onload = go; document.head.appendChild(sc);
}
function addrAct(a) {
  const u = addrUrl(); if (!u) return;
  if (a === "ad-cp") { try { navigator.clipboard.writeText(u).then(() => { py.adCp = true; drawPay(); }, () => {}); } catch (e) {} }
  else if (a === "ad-wa") { const nm = String((shopRow() || {}).name || "").trim(); window.open("https://wa.me/?text=" + encodeURIComponent(g("ad_msg", nm, u)), "_blank", "noopener"); }
  else if (a === "ad-cu") { lsSet(addrKey(), "1"); py.open = false; drawPay(); setTimeout(() => { const b = document.createElement("button"); b.dataset.act = "go-cat"; b.style.display = "none"; document.body.appendChild(b); b.click(); b.remove(); }, 80); }
}
function drawPay() {
  let el = document.getElementById("lg-pay");
  if (!py.open) { if (el) el.remove(); return; }
  const keep = el ? ((el.querySelector("#pay-ref") || {}).value || "") : "";
  if (!el) { el = document.createElement("div"); el.id = "lg-pay"; el.style.cssText = "position:relative;z-index:2147483000"; document.body.appendChild(el); }
  const cc = curCountry(), l = lang(), base = priceOf(cc).base, amt = fmtMoney(payAmt(), cc, l), lines = payLines();
  const opt = m => `<button class="btn${py.months === m ? " primary" : ""}" data-lg-act="pay-m" data-m="${m}" style="flex:1;padding:10px 4px">${esc(g("pay_m" + m))}<br><small>${esc(fmtMoney(subCost(base, m), cc, l))}</small>${m === 12 ? `<small style="display:block;font-weight:700;color:#22b573">${esc(g("pay_save"))}</small>` : ""}</button>`;
  let body;
  if (py.wait && !py.fpr) {
    body = `<h2>${esc(g("w_t"))}</h2><p class="note" style="margin:0">${esc(g("w_p"))}</p>
    <div style="text-align:center;padding:6px 0"><span class="lg-spin" style="display:inline-block;width:26px;height:26px;border:3px solid currentColor;border-right-color:transparent;border-radius:50%;opacity:.5;animation:lgspin 0.9s linear infinite"></span></div>
    <div class="actions"><button class="btn" data-lg-act="pay-wc">${esc(g("w_cancel"))}</button></div><style>@keyframes lgspin{to{transform:rotate(360deg)}}</style>`;
  } else if (py.fpr) {
    const k = py.fpr === "paid" ? "ok" : (py.fpr === "declined" || py.fpr === "canceled") ? "no" : "wait";
    const d = py.fpd ? new Date(py.fpd + "T12:00:00").toLocaleDateString(l === "fr" ? "fr-FR" : "en-GB", { day: "numeric", month: "long", year: "numeric" }) : "";
    const pdc = k === "ok" && (!py.fk || py.fk === "sub" || py.fk === "setup") && typeof window.__needPay === "function" && window.__needPay() ? `<div class="card" style="margin:12px 0 0;padding:14px;text-align:center"><b style="display:block;font-size:16px">🏦 ${esc(g("pd_t"))}</b><p class="note" style="margin:6px 0 10px">${esc(g("pd_p"))}</p><button class="btn primary wide" data-lg-act="pay-pd">${esc(g("pd_b"))}</button></div>` : "";
    const adr = k === "ok" && (!py.fk || py.fk === "sub" || py.fk === "setup") ? addrCard() : "";
    body = `<h2>${esc(g("fp_" + k + "_t"))}</h2><p class="note" style="margin:0">${esc(k === "ok" ? (py.fk && py.fk !== "sub" ? g("ex_ok_" + py.fk) : g("fp_ok_p", d)) : g("fp_" + k + "_p"))}</p>${adr}${pdc}
    <div class="actions${k === "ok" && py.fk === "setup" && suWa() ? " stk" : ""}">${k === "ok" && py.fk === "setup" && suWa() ? `<a class="btn primary wide" href="${esc(suWa())}" target="_blank" rel="noopener" style="display:block;box-sizing:border-box;width:100%;text-decoration:none;text-align:center">${esc(g("su_wa"))}</a>` : ""}<button class="btn${k === "ok" && py.fk === "setup" && suWa() ? " wide" : " primary"}" data-lg-act="pay-close"${k === "ok" && py.fk === "setup" && suWa() ? ' style="display:block;width:100%;box-sizing:border-box"' : ""}>${esc(g("pay_cls"))}</button></div>`;
    if (adr) setTimeout(addrQr, 0);
  } else if (py.sent) body = `<h2>${esc(g("pay_ok_t"))}</h2><p class="note" style="margin:0">${esc(g("pay_ok_p"))}</p>
    <div class="actions"><button class="btn primary" data-lg-act="pay-chk">${esc(g("pay_chk"))}</button><button class="btn" data-lg-act="pay-close">${esc(g("pay_cls"))}</button></div>`;
  else {
    const a = shopRow(), wa = waLink(g("pay_msg", a.name || "", a.phone || "", amt, py.months)), fpOk = (py.kind === "sub" ? FPC_SUB : FPC).includes(cc);
    const manual = `${lines.length ? `<div class="note" style="margin:0"><b>${esc(g("pay_to", amt))}</b><br>${lines.map(x => esc(x)).join("<br>")}</div>
    <button class="btn" data-lg-act="pay-cp">${esc(py.copied ? g("pay_cpd") : g("pay_cp"))}</button>` : `<div class="note" style="margin:0">${esc(g("pay_nodet"))}</div>`}
    <div class="field"><label for="pay-ref">${esc(g("pay_ref"))}</label><input id="pay-ref" autocomplete="off" maxlength="80" value="${esc(keep)}"></div>`;
    const err = py.err ? `<div class="err" role="alert">${esc(py.err)}</div>` : "";
    const go = `<button class="btn primary" data-lg-act="pay-go" ${py.busy ? "disabled" : ""}>${esc(py.busy ? g("wait") : g("pay_go"))}</button>
    ${wa ? `<a class="btn" href="${wa}" target="_blank" rel="noopener" style="text-decoration:none;text-align:center">${esc(g("pay_wa"))}</a>` : ""}`;
    const cls = py.kind === "setup" ? "" : `<button class="btn" data-lg-act="pay-close">${esc(g("pay_cls"))}</button>`;
    const head = py.kind !== "sub" ? exHead(cc, l) : `<h2>${esc(g("pay_t"))}</h2><p class="note" style="margin:0">${esc(g("pay_len"))}</p>
    <div style="display:flex;gap:8px">${opt(1)}${opt(3)}${opt(12)}</div>`;
    const det = py.kind !== "sub" ? "" : `<details style="margin:4px 0"><summary style="cursor:pointer;padding:8px 0">${esc(g("pay_oth"))}</summary><div style="display:grid;gap:10px">${manual}<div class="actions">${go}</div></div></details>`;
    if (DP[cc]) {
      const keepPh = el ? ((el.querySelector("#pay-ph") || {}).value) : undefined;
      if (keepPh !== undefined) py.ph = keepPh;
      if (!DP[cc].ops.some(o => o[0] === py.op)) py.op = "";
      const ob = (id, lbl) => `<button class="btn${py.op === id ? " primary" : ""}" data-lg-act="pay-op" data-op="${id}" style="flex:1 1 0;min-width:0;padding:12px 2px;font-weight:700;font-size:clamp(.78rem,3.6vw,1rem)"><span style="display:inline-flex;align-items:center;justify-content:center;gap:5px;white-space:nowrap">${opImg(id, 22)}${lbl}</span></button>`;
      body = `${head}<div class="field"><label>${esc(g("op_l"))}</label><div style="display:flex;gap:8px;flex-wrap:wrap">${DP[cc].ops.map(o => ob(o[0], o[1])).join("")}</div></div>
      <div class="field"><label for="pay-ph">${esc(g("ph_l"))}</label><input id="pay-ph" type="tel" inputmode="numeric" autocomplete="tel-national" maxlength="14" placeholder="${esc(DP[cc].ph)}" value="${esc(py.ph)}"><small class="note">${esc(g("ph_h"))}</small></div>
      ${err}<button class="btn primary" data-lg-act="pay-dp" ${py.busy ? "disabled" : ""} style="padding:14px">${esc(py.busy ? g("wait") : g("pay_dp", amt))}</button>
      <details style="margin:2px 0"><summary style="cursor:pointer;padding:8px 0;font-weight:600">${esc(g("pay_more"))}</summary><div style="display:grid;gap:10px"><button class="btn" data-lg-act="pay-fp" ${py.busy ? "disabled" : ""}>${esc(g("pay_oth2"))}</button>
      ${det}</div></details>
      <div class="actions">${cls}</div>`;
    } else if (fpOk) body = `${head}<button class="btn primary" data-lg-act="pay-fp" ${py.busy ? "disabled" : ""} style="padding:14px">${esc(py.busy ? g("wait") : g("pay_fp", amt))}</button>${err}
    ${det}
    <div class="actions">${cls}</div>`;
    else body = `${head}${manual}${err}<div class="actions">${go}${cls}</div>`;
  }
  const oldV = el.querySelector(".veil"), keepTop = oldV ? oldV.scrollTop : 0;
  el.innerHTML = `<div class="veil" data-lg-act="pay-veil"><div class="sheet" role="dialog" aria-modal="true"><div class="dlg">${body}</div></div></div>`;
  if (oldV) { /* a redraw (tap on a tab): no fade-in again and keep the scroll position, so nothing jumps */
    const nv = el.querySelector(".veil"), ns = el.querySelector(".sheet");
    if (nv) { nv.style.animation = "none"; nv.scrollTop = keepTop; }
    if (ns) ns.style.animation = "none";
  }
}
const boostReady = () => py.kind !== "boost" || (bxOn() ? (py.one >= 0 && !!bxPk()) : py.sel.length > 0);
async function startFp() {
  if (py.busy || member) return;
  if (!boostReady()) { py.err = g("ex_e_items"); drawPay(); return; }
  py.busy = true; py.err = ""; drawPay();
  try {
    const r = await api("/functions/v1/fedapay", { method: "POST", body: payBody() });
    if (r.ok && r.json && /^https:\/\//.test(r.json.url || "")) { py.away = true; setTimeout(fpBack, 12000); location.href = r.json.url; return; }
    py.err = exErr(r.json && r.json.error);
  } catch (x) { py.err = g("pay_fail"); }
  py.busy = false; drawPay();
}
async function startDp() {
  if (py.busy || member) return;
  if (!boostReady()) { py.err = g("ex_e_items"); drawPay(); return; }
  py.ph = ((document.getElementById("pay-ph") || {}).value || py.ph || "").trim();
  const cc0 = curCountry(), dp = DP[cc0];
  if (!dp || !dp.ops.some(o => o[0] === py.op)) { py.err = g("op_bad"); drawPay(); return; }
  const d = dpDigits(cc0, py.ph);
  if (!dp.len.includes(d.length) || (cc0 === "BJ" && d.length === 10 && !d.startsWith("01"))) { py.err = g("ph_bad"); drawPay(); return; }
  py.busy = true; py.err = ""; drawPay();
  const my = ++py.wt;
  try {
    const c = await api("/functions/v1/fedapay", { method: "POST", body: payBody() });
    if (!(c.ok && c.json && c.json.id)) { py.err = exErr(c.json && c.json.error); py.busy = false; drawPay(); return; }
    py.pid = c.json.id; py.url = c.json.url || ""; py.tok = c.json.token || "";
    const p = await api("/functions/v1/fedapay", { method: "POST", body: { action: "push", pay_id: py.pid, op: py.op, phone: d, token: py.tok } });
    if (!(p.ok && p.json && (p.json.status === "sent" || p.json.status === "paid"))) { py.err = g("push_fail"); py.busy = false; drawPay(); return; }
  } catch (x) { py.err = g("pay_fail"); py.busy = false; drawPay(); return; }
  py.busy = false; py.wait = true; drawPay();
  let st = "pending", until = "";
  for (let i = 0; i < 40 && py.wt === my && py.open; i++) {
    await new Promise(r => setTimeout(r, 3000));
    if (py.wt !== my || !py.open) return;
    try { const r = await api("/functions/v1/fedapay", { method: "POST", body: { action: "check", pay_id: py.pid } }); if (r.ok && r.json) { st = r.json.status || "pending"; until = r.json.paid_until || ""; } } catch (x) {}
    if (st !== "pending") break;
  }
  if (py.wt !== my || !py.open) return;
  py.wait = false; py.fpr = st; py.fpd = until; py.fk = py.kind; drawPay(); if (st === "paid" && py.kind === "ai") { try { window.__aiRefresh && window.__aiRefresh(); } catch (x) {} }
  if (st === "paid") { try { enter(); loadPromo().then(() => { try { render(); } catch (x) {} }); loadBranches().then(() => { try { drawShops(); render(); } catch (x) {} }); } catch (x) {} }
}
/* coming back from the FedaPay page (back button, closed tab): unlock the buttons so nothing stays greyed out */
function fpBack() { if (py.away) { py.away = false; if (py.busy) { py.busy = false; if (py.open) drawPay(); } } }
window.addEventListener("pageshow", fpBack);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") fpBack(); });
/* back from the FedaPay page: ?fp=<payment id>. We ask the server, which asks FedaPay. */
async function fpReturn() {
  let id = ""; try { id = new URLSearchParams(location.search).get("fp") || ""; } catch (e) {}
  if (!/^[0-9a-f-]{36}$/i.test(id) || !sess) return;
  try { const sp = new URLSearchParams(location.search); sp.delete("fp"); sp.delete("id"); sp.delete("status"); const q = sp.toString(); history.replaceState(null, "", location.pathname + (q ? "?" + q : "") + location.hash); } catch (e) {}
  let st = "pending", until = "", kind = "";
  for (let i = 0; i < 4; i++) {
    try { const r = await api("/functions/v1/fedapay", { method: "POST", body: { action: "check", pay_id: id } }); if (r.ok && r.json) { st = r.json.status || "pending"; until = r.json.paid_until || ""; kind = r.json.kind || ""; } } catch (e) { break; }
    if (st !== "pending") break;
    await new Promise(r => setTimeout(r, 2500));
  }
  window.__fpRes = { st, until, kind };
}
/* a renewal reminder opens Ecrici with ?pay=1: show the pay screen once */
function payDeep() { try { if (/[?&]pay=1/.test(location.search)) { history.replaceState(null, "", location.pathname + location.hash); if (!member) openPay(); } } catch (x) {} }
function fpShow() { const x = window.__fpRes; if (!x) return; window.__fpRes = null; py.open = true; py.fpr = x.st; py.fpd = x.until; py.fk = x.kind || ""; drawPay(); }
async function sendClaim() {
  if (py.busy || member) return;
  const ref = ((document.getElementById("pay-ref") || {}).value || "").trim().slice(0, 80);
  py.busy = true; py.err = ""; drawPay();
  try {
    const r = await api("/rest/v1/pay_claims", { method: "POST", headers: { Prefer: "return=minimal" }, body: { shop_id: shopId, months: py.months, ref } });
    py.busy = false;
    if (r.ok || r.status === 409) py.sent = true; else py.err = g("pay_fail");
  } catch (x) { py.busy = false; py.err = g("pay_fail"); }
  drawPay();
}

/* ---------- delete my account ---------- */
const dl = { open: false, err: "", busy: false };
function drawDel() {
  let el = document.getElementById("lg-del");
  if (!dl.open) { if (el) el.remove(); return; }
  const keep = el ? { w: (el.querySelector("#dl-word") || {}).value || "", p: (el.querySelector("#dl-pw") || {}).value || "" } : { w: "", p: "" };
  if (!el) { el = document.createElement("div"); el.id = "lg-del"; document.body.appendChild(el); }
  el.innerHTML = `<div class="veil" data-lg-act="del-veil"><div class="sheet" role="dialog" aria-modal="true"><div class="dlg"><h2>${esc(g("del_t"))}</h2>
    <p class="note" style="margin:0">${esc(g("del_p"))}</p>
    <button class="btn" data-lg-act="del-bk">${esc(g("del_bk"))}</button>
    <div class="field"><label for="dl-pw">${esc(g("del_pw"))}</label><input id="dl-pw" type="password" autocomplete="current-password" value="${esc(keep.p)}"></div>
    <div class="field"><label for="dl-word">${esc(g("del_word"))}</label><input id="dl-word" autocomplete="off" autocapitalize="characters" value="${esc(keep.w)}"></div>
    ${dl.err ? `<div class="err" role="alert">${esc(dl.err)}</div>` : ""}
    <div class="actions"><button class="btn danger" data-lg-act="del-go" ${dl.busy ? "disabled" : ""}>${esc(dl.busy ? g("wait") : g("del_go"))}</button>
    <button class="btn" data-lg-act="del-close" ${dl.busy ? "disabled" : ""}>${esc(g("del_no"))}</button></div></div></div></div>`;
}
async function deleteAccount() {
  if (dl.busy || member) return;
  const pw = (document.getElementById("dl-pw") || {}).value || "", w = ((document.getElementById("dl-word") || {}).value || "").trim().toUpperCase();
  if (!pw || w !== g("del_key")) { dl.err = g("del_miss"); drawDel(); return; }
  dl.busy = true; dl.err = ""; drawDel();
  try {
    const a = shopRow(), who = a.phone || "";
    const v = await http("/auth/v1/token?grant_type=password", { method: "POST", body: { email: emailOf(who), password: pw } });
    if (!v.ok || !v.json || !v.json.access_token) { dl.busy = false; dl.err = v.status === 0 ? g("del_fail") : g("del_bad"); drawDel(); return; }
    await catWipeAll();
    const r = await api("/rest/v1/rpc/delete_my_account", { method: "POST", body: {} });
    if (!r.ok) { dl.busy = false; dl.err = g("del_fail"); drawDel(); return; }
  } catch (e) { dl.busy = false; dl.err = g("del_fail"); drawDel(); return; }
  [K.sess, K.acct, K.sync, K.owner, K.base, "ecrici-join"].forEach(lsDel); clearStash(); lsDel(LS_KEY);
  try { alert(g("del_ok")); } catch (e) {}
  location.reload();
}

/* ---------- several shops in one account ---------- */
const sh = { open: false, view: "list", msg: "", err: "", busy: false, ov: null, ovBusy: false };
const STASH_KEYS = () => [LS_KEY, K.sync, K.base, K.owner];
const stashOut = id => STASH_KEYS().forEach(k => { const v = lsGet(k); if (v != null) lsSet("ecrici-stash:" + id + ":" + k, v); else lsDel("ecrici-stash:" + id + ":" + k); });
const stashIn = id => STASH_KEYS().forEach(k => { const v = lsGet("ecrici-stash:" + id + ":" + k); if (v != null) lsSet(k, v); else lsDel(k); });
function clearStash() { try { Object.keys(localStorage).filter(k => k.indexOf("ecrici-stash:") === 0 || k === "ecrici-branch").forEach(k => localStorage.removeItem(k)); } catch (e) {} }
let bpaid = {};
async function loadPromo() {
  try { if (member || !sess) { promo.info = null; return; } const r = await api("/rest/v1/rpc/my_promo_info", { method: "POST", body: {} }); promo.info = r.ok && r.json && typeof r.json === "object" ? r.json : null; } catch (e) { /* keep what we know */ }
  try {
    if (member || !sess) { promo.pk = null; promo.my = null; return; }
    const [a, m] = await Promise.all([api("/rest/v1/rpc/boost_packages", { method: "POST", body: { p_country: curCountry() } }), api("/rest/v1/rpc/my_boost_items", { method: "POST", body: {} })]);
    promo.pk = a.ok && Array.isArray(a.json) && a.json.length ? a.json : null;
    promo.my = m.ok && m.json && typeof m.json === "object" ? m.json : null;
  } catch (e) { /* old server: the previous boost screen is used */ }
  try { if (!member && sess) { const r = await api("/rest/v1/rpc/my_setup", { method: "POST", body: {} }); promo.st = r.ok && r.json && typeof r.json === "object" ? r.json : null; } } catch (e) { /* SQL not run yet */ }
  try { const r = await api("/rest/v1/rpc/setup_info", { method: "POST", body: {} }); if (r.ok && r.json && typeof r.json === "object") promo.si = r.json; } catch (e) { /* SQL not run yet */ }
}
async function loadBranches() {
  try {
    const r = await api("/rest/v1/rpc/branch_list", { method: "POST", body: {} });
    if (r.status === 404) { multiOk = false; branches = []; return; }
    if (!r.ok) throw httpErr(r);
    multiOk = true; branches = r.json || [];
    try { const q = await api("/rest/v1/rpc/branch_paid_list", { method: "POST", body: {} }); bpaid = {}; if (q.ok && Array.isArray(q.json)) q.json.forEach(x => { bpaid[x.branch_id] = x.paid_until; }); } catch (e2) {}
  } catch (e) { if (e.auth) throw e; /* keep what we know when offline */ }
}
async function switchLedger(target, force) {
  if (target === lid) return;
  if (!force && active && S.updated > lastSynced) { try { await doPush(); } catch (e) { alert(g("logout_unsynced")); return; } }
  stashOut(lid); stashIn(target);
  if (target === shopId) lsDel("ecrici-branch"); else lsSet("ecrici-branch", target);
  location.reload();
}
window.__pushSaveAll = async function (sub, lang) { if (!active || !sess || member) return -1; try { const ids = [shopId].concat((branches || []).map(b => b.id)).filter(Boolean); const j = sub && sub.toJSON ? sub.toJSON() : sub; const r = await api("/rest/v1/rpc/push_save_ids", { method: "POST", body: { p_ids: ids, p_endpoint: j.endpoint, p_p256dh: (j.keys || {}).p256dh, p_auth: (j.keys || {}).auth, p_lang: lang === "en" ? "en" : "fr" } }); return r.ok && typeof r.json === "number" ? r.json : -1; } catch (e) { return -1; } };
window.__pushTest = async function () { if (!active || !sess || !lid) return -9; try { const r = await api("/rest/v1/rpc/push_test", { method: "POST", body: { p_id: lid } }); return r.ok && typeof r.json === "number" ? r.json : -9; } catch (e) { return -9; } };
window.__goLed = async function (led) {
  try { if (!led || led === lid || member || !active) return led === lid; if (led !== shopId && !branches.some(b => b.id === led)) return false; await switchLedger(led); return true; } catch (e) { return false; }
};
const ledName = () => (S && S.shop && S.shop.name) || "";
window.__shopChip = () => (!member && active && multiOk && branches.length) ? `<button class="pill" data-lg-act="shops" aria-haspopup="dialog">${esc(g("sh_chip"))} ▾</button>` : "";
const extraPrice = () => { const c = curCountry(); return "+" + fmtMoney(priceOf(c).extra, c, lang()); };
function shopsSection() {
  if (member || !active || !multiOk) return "";
  return `<section class="sec"><h2>${esc(g("sh_t"))}</h2><div class="card form"><p class="note" style="margin:0">${esc(g("sh_p"))} ${esc(g("sh_price", extraPrice()))}</p>
    <button class="btn primary" data-lg-act="shops">${esc(branches.length ? g("sh_manage") : g("sh_add"))}</button></div></section>`;
}
function payBranchBtns() {
  if (!FPC.includes(curCountry())) return "";
  const soon = Date.now() + 7 * 864e5;
  return branches.filter(b => b.status !== "active" || (bpaid[b.id] && new Date(bpaid[b.id] + "T23:59:59").getTime() < soon)).map(b => {
    const a = fmtMoney(priceOf(curCountry()).extra, curCountry(), lang());
    return `<button class="btn primary" data-lg-act="ex-branch" data-id="${esc(b.id)}" data-name="${esc(b.name || "")}">${esc(b.status === "active" ? g("ex_renew") + " · " + (b.name || "") : g("ex_pay_b", a) + " · " + (b.name || ""))}</button>`;
  }).join("");
}
function myPromos(l) {
  const m = promo.my, cs = m.campaigns || [], img = {}; (m.items || []).forEach(x => { img[String(x.n).toLowerCase()] = x.i; });
  const base = addrUrl();
  const row = c => {
    const th = img[String(c.item).toLowerCase()], nm = l === "fr" ? c.name_fr : c.name_en, st = c.status;
    const chip = `<span style="display:inline-block;font-size:11px;font-weight:700;padding:2px 8px;border-radius:99px;border:1px solid var(--line,#ccc)">${esc(g("st_" + st))}</span>`;
    const ts = th ? `<img src="${esc(th)}" alt="" width="40" height="40" loading="lazy" style="width:40px;height:40px;object-fit:cover;border-radius:9px;flex:none;background:#fff">` : `<span style="width:40px;height:40px;border-radius:9px;flex:none;background:rgba(127,127,127,.22)"></span>`;
    const dt = c.until ? `<small class="note" style="margin:0">${esc(g("mp_dates", bxDt(c.starts, l), bxDt(c.until, l)))}${st === "active" ? " · <b>" + esc(g("mp_left", c.left)) + "</b>" : ""}</small>` : st === "pending" ? `<small class="note" style="margin:0">${esc(g("mp_pend"))}</small>` : "";
    const stats = c.until ? `<div style="display:grid;grid-template-columns:repeat(4,1fr);gap:4px;text-align:center">${[["imp", "mp_imp"], ["vw", "mp_vw"], ["clk", "mp_clk"], ["wa", "mp_wa"]].map(k => `<div style="border:1px solid var(--line,#ccc);border-radius:10px;padding:6px 2px"><b style="display:block;font-size:15px">${Number(c[k[0]] || 0)}</b><small style="font-size:10.5px;opacity:.8">${esc(g(k[1]))}</small></div>`).join("")}</div>` : "";
    const acts = st === "pending" ? "" : `<div style="display:flex;gap:8px">${base ? `<a class="btn" style="flex:1;text-align:center;text-decoration:none" target="_blank" rel="noopener" href="${esc(base + "?i=" + encodeURIComponent(c.item))}">${esc(g("mp_view"))}</a>` : ""}<button class="btn primary" style="flex:1" data-lg-act="ex-renew" data-n="${esc(c.item)}" data-p="${esc(c.pkg || "")}">${esc(g("mp_renew"))}</button></div>`;
    return `<div style="border:1px solid var(--line,#ccc);border-radius:14px;padding:10px;display:grid;gap:8px"><div style="display:flex;gap:10px;align-items:center">${ts}<div style="min-width:0;flex:1"><b style="display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(c.item)}</b><small class="note" style="margin:0">${esc(nm || "")}${nm ? " · " : ""}${Number(c.amount) > 0 ? esc(fmtMoney(c.amount, curCountry(), l)) : (l === "fr" ? "Offert" : "Free")} ${chip}</small></div></div>${dt}${stats}${acts}</div>`;
  };
  const cur = cs.filter(c => ["active", "pending", "paused", "suspended"].includes(c.status)), past = cs.filter(c => !["active", "pending", "paused", "suspended"].includes(c.status));
  return (cur.length ? `<div style="display:grid;gap:10px"><b>${esc(g("mp_t"))}</b>${cur.map(row).join("")}</div>` : "") +
    (past.length ? `<details><summary style="cursor:pointer;padding:6px 0;font-weight:600">${esc(g("mp_past"))} (${past.length})</summary><div style="display:grid;gap:10px">${past.map(row).join("")}</div></details>` : "") +
    (cs.length ? `<small class="note" style="margin:0;font-size:12px">${esc(g("mp_note"))}</small>` : "");
}
function promoSection() {
  const i = promo.info;
  if (member || !active || !i || !i.live || !FPC.includes(curCountry())) return "";
  const l = lang(), today = new Date().toISOString().slice(0, 10), fu = i.feat_until && i.feat_until >= today ? i.feat_until : "", bs0 = (i.boost || []).filter(x => x && x.until >= today);
  const dt = d => new Date(d + "T12:00:00").toLocaleDateString(l === "fr" ? "fr-FR" : "en-GB", { day: "numeric", month: "long", year: "numeric" });
  const mine = !!(promo.my && promo.pk), cn = new Set(mine ? (promo.my.campaigns || []).map(c => String(c.item).toLowerCase()) : []);
  const bs = bs0.filter(x => !cn.has(String(x.n).toLowerCase()));
  return `<section class="sec"><h2>${esc(g("ex_t_promo"))}</h2><div class="card form"><p class="note" style="margin:0">${esc(g("ex_p_promo"))}</p>
    ${fu ? `<p class="note" style="margin:0"><b>${esc(g("ex_active", dt(fu)))}</b></p>` : ""}${bs.length ? `<p class="note" style="margin:0"><b>${esc(g("ex_boosted"))}:</b> ${esc(bs.map(x => x.n + " (" + g("ex_until", dt(x.until)) + ")").join(", "))}</p>` : ""}
    ${mine ? myPromos(l) : ""}
    <button class="btn primary" data-lg-act="ex-promo">${esc(g("ex_open"))}</button></div></section>`;
}
const statLabel = s => s === "active" ? "" : s === "pending" ? g("sh_pend") : g("sh_susp");
function drawShops() {
  let el = document.getElementById("lg-shops");
  if (!sh.open) { if (el) el.remove(); return; }
  if (!el) { el = document.createElement("div"); el.id = "lg-shops"; document.body.appendChild(el); }
  const a = shopRow(), mainName = (lid === shopId ? ledName() : a.name) || a.name || "";
  let inner = "";
  if (sh.view === "overview") {
    const o = sh.ov;
    inner = `<div class="dlg"><h2>${esc(g("ov_t"))}</h2>${sh.ovBusy || !o ? `<p class="note" style="margin:0">${esc(g("wait"))}</p>` : `
      ${o.rows.map(r => `<div class="card flush" style="background:var(--paper);padding:10px;display:grid;gap:4px"><div class="name">${esc(r.name)}</div>
        <div class="stat" style="padding:2px 0;border:0"><span>${esc(g("ov_today"))}</span><span class="num">${money(r.today)}</span></div>
        <div class="stat" style="padding:2px 0;border:0"><span>${esc(g("ov_month"))}</span><span class="num">${money(r.month)}</span></div>
        <div class="stat" style="padding:2px 0;border:0"><span>${esc(g("ov_owed"))}</span><span class="num">${money(r.owed)}</span></div></div>`).join("")}
      <div class="total"><span>${esc(g("ov_all_today"))}</span><span class="num">${money(o.today)}</span></div>
      <div class="stat" style="border:0;padding:0"><span>${esc(g("ov_month"))}</span><span class="num">${money(o.month)}</span></div>
      <div class="stat" style="border:0;padding:0"><span>${esc(g("ov_owed"))}</span><span class="num">${money(o.owed)}</span></div>
      ${o.skipped ? `<p class="note" style="margin:0">${esc(g("ov_skip", o.skipped))}</p>` : ""}`}
      <div class="actions"><button class="btn" data-lg-act="sh-back">${esc(g("sh_back"))}</button></div></div>`;
  } else {
    const rows = [{ id: shopId, name: mainName, status: "active" }].concat(branches);
    inner = `<div class="dlg"><h2>${esc(g("sh_t"))}</h2>
      <div class="card flush">${rows.map(b => { const cur = b.id === lid, ok = b.status === "active";
        return `<button class="row" ${ok && !cur ? `data-lg-act="sh-open" data-id="${esc(b.id)}"` : "disabled"} style="${ok ? "" : "opacity:.6;cursor:default"}"><div class="main"><div class="name">${esc(b.name || "")}</div><div class="sub">${esc(cur ? g("sh_cur") : statLabel(b.status))}</div></div>${ok && !cur ? `<span class="badge paid">${esc(g("sh_open"))}</span>` : ""}</button>`; }).join("")}</div>
      ${payBranchBtns()}
      ${branches.some(b => b.status === "active") ? `<button class="btn" data-lg-act="sh-all">${esc(g("sh_all"))}</button>` : ""}
      <div class="field"><label for="sh-name">${esc(g("sh_name"))}</label><input id="sh-name" autocomplete="off" autocapitalize="characters" style="text-transform:uppercase"></div>
      <p class="note" style="margin:0">${esc(g("sh_price", extraPrice()))}</p>
      ${sh.err ? `<div class="err" role="alert">${esc(sh.err)}</div>` : ""}
      ${sh.msg ? `<div class="lg-msg" style="background:var(--warn-bg);color:var(--warn-ink);border-radius:12px;padding:10px 12px;font-size:14px">${esc(sh.msg)}</div>${waLink(sh.wa || "") && sh.wa ? `<a class="btn primary" href="${waLink(sh.wa)}" target="_blank" rel="noopener" style="text-decoration:none">${esc(g("wa"))}</a>` : ""}` : ""}
      <button class="btn primary" data-lg-act="sh-add" ${sh.busy ? "disabled" : ""}>${esc(sh.busy ? g("wait") : g("sh_go"))}</button>
      <button class="btn" data-lg-act="sh-close">${esc(g("sh_close"))}</button></div>`;
  }
  el.innerHTML = `<div class="veil" data-lg-act="sh-veil"><div class="sheet" role="dialog" aria-modal="true">${inner}</div></div>`;
}
function ledgerStats(d) {
  const tk = new Date().toLocaleDateString("sv"), mk = tk.slice(0, 7), bal = {}; let today = 0, month = 0;
  (d.txs || []).forEach(x => { if (x.void) return; const day = new Date(x.date).toLocaleDateString("sv");
    if (x.type === "sale") { if (day === tk) today += x.total; if (day.slice(0, 7) === mk) month += x.total; if (x.cust) bal[x.cust] = (bal[x.cust] || 0) + x.total - x.paid; }
    else if (x.cust) bal[x.cust] = (bal[x.cust] || 0) - x.amount; });
  return { today, month, owed: Object.values(bal).reduce((s, v) => s + Math.max(0, v), 0) };
}
async function loadOverview() {
  sh.ovBusy = true; sh.ov = null; drawShops();
  let remote = {};
  try { const r = await api("/rest/v1/ledgers?select=shop_id,data"); if (r.ok) (r.json || []).forEach(x => { remote[x.shop_id] = x.data; }); } catch (e) {}
  const list = [{ id: shopId, name: (lid === shopId ? ledName() : shopRow().name) || "" }].concat(branches.filter(b => b.status === "active").map(b => ({ id: b.id, name: b.name })));
  const rows = []; let skipped = 0;
  list.forEach(s => { const d = s.id === lid ? S : remote[s.id]; if (!d) { skipped++; return; } rows.push(Object.assign({ name: s.name }, ledgerStats(d))); });
  sh.ov = { rows, skipped, today: rows.reduce((s, r) => s + r.today, 0), month: rows.reduce((s, r) => s + r.month, 0), owed: rows.reduce((s, r) => s + r.owed, 0) };
  sh.ovBusy = false; drawShops();
}
async function addShop() {
  const el = document.getElementById("sh-name"), n = ((el && el.value) || "").trim().toUpperCase();
  sh.err = ""; sh.msg = "";
  if (!n) { sh.err = g("e_name"); drawShops(); return; }
  sh.busy = true; drawShops();
  try {
    const r = await api("/rest/v1/rpc/branch_add", { method: "POST", body: { p_name: n } });
    if (!r.ok) { const m = String((r.json && (r.json.message || r.json.msg)) || ""); sh.err = /plan inactive/i.test(m) ? g("sh_plan") : /too many pending/i.test(m) ? g("sh_pending_max") : /too many/i.test(m) ? g("sh_max") : g("sh_err"); }
    else { await loadBranches(); const a = shopRow(); lsSet(K.acct, JSON.stringify(Object.assign(a, { branches }))); sh.msg = g("sh_sent"); sh.wa = g("sh_wa", n, a.name || "", a.phone || ""); try { render(); } catch (e) {} }
  } catch (e) { sh.err = e.offline ? g("offline") : g("sh_err"); }
  sh.busy = false; drawShops();
}

/* ---------- start ---------- */
if (sess) enter(); else showGate("auth");
})();
