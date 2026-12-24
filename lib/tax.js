// Calcul des impôts (Maroc) — fonctions pures, sans base de données ni IA.
//
// L'IA ne fait que LIRE les documents (relevés, factures). Tous les montants
// d'impôt sortent d'ici, pour être reproductibles et testables.
//
// Source : Code Général des Impôts 2026 (DGI). Le numéro d'article est indiqué à
// côté de chaque règle — à revoir à chaque loi de finances.

const RATES = {
  carburant: 0.10,  // art. 99-B-1° : huiles de pétrole brutes ou raffinées
  huile:     0.20,  // art. 99-A   : taux normal (lubrifiants)
  cafe:      0.10,  // art. 99-B-1° : exploitants de cafés
  service:   0.20,  // art. 99-A   : lavage, graissage
  tabac:     0.20,  // art. 99-A   : si la vente est taxable
};
const IS_RATE           = 0.20;    // art. 19-I-A
const CM_PETROLE        = 0.0015;  // art. 144-I-D : produits pétroliers
const CM_NORMAL         = 0.0025;  // art. 144-I-D
const CM_MIN_IS         = 3000;    // art. 144-I-D, par an
const CM_MIN_IR         = 1500;    // art. 144-I-D, par an
const CPU_RATE          = 0.10;    // art. 73-II-B-6°
const CPU_COEF          = { cafe: 0.20, tabac: 0.03, lavage: 0.15, graissage: 0.30 }; // art. 40-I
const CPU_MAX_COMMERCE  = 2000000; // art. 41-II-A
const CPU_MAX_SERVICES  = 500000;  // art. 41-II-A
const TVA_SEUIL_PHYSIQUE = 500000; // art. 91-II-3°
const TVA_SEUIL_MENSUEL = 1000000; // art. 108-I
const CASH_JOUR         = 5000;    // art. 106-II, par fournisseur
const CASH_MOIS         = 50000;   // art. 106-II, par fournisseur

const LOYER_DISPENSE    = 40000;   // art. 160 bis : pas de retenue jusqu'à ce loyer annuel
const LOYER_SEUIL       = 120000;  // art. 73-II-B-5° et C-4°
const LOYER_ABATTEMENT  = 0.40;    // art. 64-II

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const tvaOf = (ttc, rate) => ttc - ttc / (1 + rate);
const sum = (a, f) => a.reduce((s, x) => s + (Number(f(x)) || 0), 0);

// Barème annuel de l'IR — art. 73-I.
function irBareme(revenu) {
  const T = [[40000, 0], [60000, .10], [80000, .20], [100000, .30], [180000, .34], [Infinity, .37]];
  let tax = 0, low = 0;
  for (const [high, rate] of T) {
    if (revenu > low) tax += (Math.min(revenu, high) - low) * rate;
    low = high;
  }
  return r2(tax);
}

// Droit complémentaire annuel de la CPU (selon les droits annuels) — art. 73-II-B-6°.
function cpuDroitComplementaire(droits) {
  const T = [[500, 1200], [1000, 1560], [2500, 2280], [5000, 2880], [10000, 4200], [25000, 6000], [50000, 9000]];
  if (droits < 500) return 1200;
  for (const [high, d] of T.slice(1)) if (droits <= high) return d;
  return 14400;
}

// Dernier jour du mois qui suit 'YYYY-MM' (télédéclaration : avant la fin du mois
// suivant — art. 110 et 111).
function endOfNextMonth(month) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m + 1, 0)).toISOString().slice(0, 10);
}
const endOfMonth = month => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

// Mois couverts par la déclaration de TVA : le mois seul, ou le trimestre jusqu'au mois choisi.
function periodMonths(month, trimestriel) {
  if (!trimestriel) return [month];
  const [y, m] = month.split('-').map(Number);
  const first = Math.floor((m - 1) / 3) * 3 + 1, out = [];
  for (let k = first; k <= m; k++) out.push(`${y}-${String(k).padStart(2, '0')}`);
  return out;
}
function quarterEnd(month) {
  const [y, m] = month.split('-').map(Number);
  return `${y}-${String(Math.ceil(m / 3) * 3).padStart(2, '0')}`;
}

const supplierKey = a => (a.ice || a.fournisseur || '?').toString().toUpperCase().replace(/[^A-Z0-9]/g, '');

// Applique la règle des paiements en espèces (art. 106-II). Rend chaque achat avec
// { deductible, motif }. Règle prudente : au-delà d'un plafond, toute la TVA des
// achats concernés est écartée.
function checkAchats(achats) {
  const day = {}, mon = {};
  for (const a of achats) {
    if (a.mode_paiement !== 'Espèces') continue;
    const s = supplierKey(a);
    const kd = s + '|' + a.doc_date, km = s + '|' + a.month;
    day[kd] = (day[kd] || 0) + Number(a.ttc);
    mon[km] = (mon[km] || 0) + Number(a.ttc);
  }
  return achats.map(a => {
    let motif = null;
    if (a.mode_paiement === 'Espèces') {
      const s = supplierKey(a);
      if (day[s + '|' + a.doc_date] > CASH_JOUR + 0.005) motif = 'Payé en espèces : plus de 5 000 DH le même jour';
      else if (mon[s + '|' + a.month] > CASH_MOIS + 0.005) motif = 'Payé en espèces : plus de 50 000 DH dans le mois';
    }
    return { ...a, deductible: !motif, motif };
  });
}

// ventes : [{ key, label, ttc, rate, taxable }]
function computeTva({ ventes, achats, livraisonsTtc = 0, tvaFraisBancaires = 0, creditPrev = 0 }) {
  const lignes = ventes.map(v => {
    const tva = v.taxable ? tvaOf(v.ttc, v.rate) : 0;
    return { ...v, ttc: r2(v.ttc), ht: r2(v.ttc - tva), tva: r2(tva) };
  });
  const collectee = r2(sum(lignes, l => l.tva));

  const checked = checkAchats(achats);
  const ok = checked.filter(a => a.deductible);
  const justifiee = r2(sum(ok, a => a.tva));

  // Aucune facture de carburant saisie : on estime sa TVA avec les livraisons de
  // la page Cuves, sinon le montant à payer serait absurde. Signalé comme estimé.
  const factCarb = sum(checked.filter(a => a.categorie === 'Carburant'), a => a.ttc);
  const estimee = factCarb > 0 ? 0 : r2(tvaOf(livraisonsTtc, RATES.carburant));

  const deductible = r2(justifiee + estimee + tvaFraisBancaires);
  const net = r2(collectee - deductible - creditPrev);
  return {
    lignes, collectee, justifiee, estimee, frais_bancaires: r2(tvaFraisBancaires),
    deductible, credit_prev: r2(creditPrev),
    a_payer: Math.max(0, net), credit_next: Math.max(0, r2(-net)),
    achats: checked, factures_carburant: r2(factCarb), livraisons: r2(livraisonsTtc),
  };
}

// IS du mois (à mettre de côté) : le plus élevé entre 20 % du bénéfice et la cotisation minimale.
function computeIs({ caPetroleHt, caAutreHt, benefice, cmExoneree }) {
  const is = Math.max(0, benefice) * IS_RATE;
  const cm = cmExoneree ? 0 : Math.max(caPetroleHt * CM_PETROLE + caAutreHt * CM_NORMAL, CM_MIN_IS / 12);
  return { benefice: r2(benefice), is: r2(is), cm: r2(cm), provision: r2(Math.max(is, cm)) };
}

// IR professionnel au réel : on projette l'année sur la moyenne des mois écoulés.
function computeIrReel({ beneficeYtd, caHtYtd, mois }) {
  const n = Math.max(1, mois), annuel = beneficeYtd / n * 12;
  const ir = irBareme(Math.max(0, annuel));
  const cm = Math.max(caHtYtd / n * 12 * CM_NORMAL, CM_MIN_IR);
  return { benefice_annuel: r2(annuel), ir_annuel: ir, cm: r2(cm), annuel: r2(Math.max(ir, cm)), provision: r2(Math.max(ir, cm) / 12) };
}

// Loyer de murs ou de terrain versé par une société à une personne physique.
// La société retient 10 % (15 % à partir de 120 000 DH par an) et le verse le mois
// suivant ; ce n'est pas libératoire, le propriétaire le déduit de son IR (art. 73, dernier alinéa).
function computeLoyer(mensuel) {
  const annuel = Math.max(0, Number(mensuel) || 0) * 12;
  const taux = annuel <= LOYER_DISPENSE ? 0 : annuel < LOYER_SEUIL ? 0.10 : 0.15;
  return { annuel: r2(annuel), taux, retenue: r2(annuel * taux / 12), retenue_annuelle: r2(annuel * taux), net_imposable: r2(annuel * (1 - LOYER_ABATTEMENT)) };
}

// Ajoute le loyer foncier à l'IR professionnel déjà calculé (réel ou CPU).
function addLoyerIr(ir, loyer) {
  const f = loyer.net_imposable;
  let brut;
  if (ir.type === 'cpu') brut = irBareme(f);                 // la CPU est libératoire : barème sur le loyer seul
  else {
    const pro = Math.max(0, ir.benefice_annuel), tot = pro + f, tax = irBareme(tot);
    const part = tot ? tax * pro / tot : 0;                  // part professionnelle, comparée au minimum légal
    brut = tax - part + Math.max(part, ir.cm) - ir.annuel;
  }
  const reste = Math.max(0, (ir.type === 'cpu' ? 0 : ir.annuel) + brut - loyer.retenue_annuelle);
  const annuel = r2(ir.type === 'cpu' ? ir.annuel + reste : reste);
  return { ...ir, loyer_net: f, ir_loyer: r2(brut), retenue_annuelle: loyer.retenue_annuelle, annuel, provision: r2(annuel / 12) };
}

// Contribution professionnelle unique (forfait).
function computeCpu({ caYtd, mois }) {
  const n = Math.max(1, mois);
  const details = Object.keys(CPU_COEF).map(k => {
    const ca = (Number(caYtd[k]) || 0) / n * 12;
    return { key: k, coef: CPU_COEF[k], ca_annuel: r2(ca), revenu: r2(ca * CPU_COEF[k]) };
  });
  const droits = r2(sum(details, d => d.revenu) * CPU_RATE);
  const compl = cpuDroitComplementaire(droits);
  const commerce = details.find(d => d.key === 'tabac').ca_annuel;
  const services = sum(details.filter(d => d.key !== 'tabac'), d => d.ca_annuel);
  return {
    details, droits, complementaire: compl, annuel: r2(droits + compl), provision: r2((droits + compl) / 12),
    depasse: commerce > CPU_MAX_COMMERCE || services > CPU_MAX_SERVICES,
  };
}

// Rapproche les lignes du relevé avec les opérations saisies dans Banque.
// Un même enregistrement ne sert qu'une fois. N° de chèque d'abord, puis montant + date.
function matchReleve(lignes, txns) {
  const used = new Set();
  const num = s => String(s || '').replace(/\D/g, '').replace(/^0+/, '');
  const days = (a, b) => Math.abs(new Date(a) - new Date(b)) / 86400000;
  const out = lignes.map(l => ({ ...l, txn_id: null }));
  const same = (l, t) => t.sens === l.sens && Math.abs(Number(t.amount) - Number(l.montant)) < 0.01;
  const take = (l, t) => { l.txn_id = t.id; used.add(t.id); };
  for (const l of out) {
    const n = num(l.numero);
    if (!n) continue;
    const t = txns.find(t => !used.has(t.id) && same(l, t) && num(t.check_number) === n);
    if (t) take(l, t);
  }
  for (const l of out) {
    if (l.txn_id) continue;
    const c = txns.filter(t => !used.has(t.id) && same(l, t))
      .map(t => ({ t, d: Math.min(days(t.txn_date, l.date), t.due_date ? days(t.due_date, l.date) : Infinity) }))
      .filter(x => x.d <= (x.t.echeance ? 45 : 10)).sort((a, b) => a.d - b.d)[0];
    if (c) take(l, c.t);
  }
  return { lignes: out, used };
}

// Preuve de lecture : solde de départ + entrées − sorties doit donner le solde de fin.
function checkBalance({ solde_debut, solde_fin, lignes }) {
  if (solde_debut == null || solde_fin == null) return { ok: null, ecart: null };
  const calc = Number(solde_debut) + sum(lignes, l => l.sens === 'in' ? l.montant : -l.montant);
  const ecart = r2(calc - Number(solde_fin));
  return { ok: Math.abs(ecart) < 0.01, ecart };
}

module.exports = {
  RATES, TVA_SEUIL_PHYSIQUE, TVA_SEUIL_MENSUEL, r2, sum, tvaOf, irBareme, cpuDroitComplementaire,
  endOfNextMonth, endOfMonth, periodMonths, quarterEnd, checkAchats,
  computeTva, computeIs, computeIrReel, computeCpu, computeLoyer, addLoyerIr, matchReleve, checkBalance,
};
