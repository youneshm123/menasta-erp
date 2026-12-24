const test = require('node:test');
const assert = require('node:assert');
const T = require('../lib/tax');

test('TVA : carburant 10 %, huile 20 %, extraites du prix TTC', () => {
  const r = T.computeTva({
    ventes: [
      { key: 'gazoil', ttc: 110000, rate: T.RATES.carburant, taxable: true },
      { key: 'huile',  ttc: 12000,  rate: T.RATES.huile,     taxable: true },
      { key: 'tabac',  ttc: 5000,   rate: T.RATES.tabac,     taxable: false },
    ],
    achats: [{ fournisseur: 'X', categorie: 'Carburant', doc_date: '2026-11-02', month: '2026-11', ttc: 99000, tva: 9000, mode_paiement: 'Virement' }],
    livraisonsTtc: 99000, tvaFraisBancaires: 20, creditPrev: 500,
  });
  assert.equal(r.collectee, 12000);
  assert.equal(r.estimee, 0);               // une facture existe : pas d'estimation
  assert.equal(r.deductible, 9020);
  assert.equal(r.a_payer, 2480);
  assert.equal(r.credit_next, 0);
});

test('TVA : sans facture carburant on estime avec les livraisons ; excédent = crédit reporté', () => {
  const r = T.computeTva({ ventes: [{ ttc: 110000, rate: 0.10, taxable: true }], achats: [], livraisonsTtc: 121000 });
  assert.equal(r.estimee, 11000);
  assert.equal(r.a_payer, 0);
  assert.equal(r.credit_next, 1000);
});

test('Espèces : plafonds 5 000 DH par jour et 50 000 DH par mois et par fournisseur', () => {
  const a = (d, ttc, mode, f = 'A') => ({ fournisseur: f, doc_date: d, month: '2026-11', ttc, tva: 1, mode_paiement: mode });
  const r = T.checkAchats([a('2026-11-01', 3000, 'Espèces'), a('2026-11-01', 2500, 'Espèces'), a('2026-11-02', 5000, 'Espèces'), a('2026-11-01', 90000, 'Virement')]);
  assert.deepEqual(r.map(x => x.deductible), [false, false, true, true]);
  const many = Array.from({ length: 11 }, (_, i) => a(`2026-11-${String(i + 1).padStart(2, '0')}`, 5000, 'Espèces', 'B'));
  assert.ok(T.checkAchats(many).every(x => !x.deductible));
});

test('IR : barème 2026', () => {
  assert.equal(T.irBareme(40000), 0);
  assert.equal(T.irBareme(60000), 2000);
  assert.equal(T.irBareme(100000), 12000);
  assert.equal(T.irBareme(180000), 39200);
  assert.equal(T.irBareme(200000), 46600);
});

test('IS : le plus élevé entre 20 % du bénéfice et la cotisation minimale', () => {
  assert.equal(T.computeIs({ caPetroleHt: 1000000, caAutreHt: 0, benefice: 50000 }).provision, 10000);
  assert.equal(T.computeIs({ caPetroleHt: 1000000, caAutreHt: 100000, benefice: -5 }).provision, 1750);
  assert.equal(T.computeIs({ caPetroleHt: 0, caAutreHt: 0, benefice: 0 }).provision, 250);
  assert.equal(T.computeIs({ caPetroleHt: 1000000, caAutreHt: 0, benefice: 0, cmExoneree: true }).provision, 0);
});

test('CPU : coefficients et droit complémentaire', () => {
  const r = T.computeCpu({ caYtd: { cafe: 100000, tabac: 1000000, lavage: 40000, graissage: 10000 }, mois: 12 });
  assert.equal(r.droits, 5900);              // (20000 + 30000 + 6000 + 3000) × 10 %
  assert.equal(r.complementaire, 4200);
  assert.equal(r.depasse, false);
  assert.equal(T.cpuDroitComplementaire(499), 1200);
  assert.equal(T.cpuDroitComplementaire(500), 1560);
  assert.equal(T.cpuDroitComplementaire(50001), 14400);
  assert.equal(T.computeCpu({ caYtd: { cafe: 300000 }, mois: 6 }).depasse, true);
});

test('Périodes et échéances', () => {
  assert.equal(T.endOfNextMonth('2026-12'), '2027-01-31');
  assert.equal(T.endOfNextMonth('2027-01'), '2027-02-28');
  assert.equal(T.endOfMonth('2026-02'), '2026-02-28');
  assert.deepEqual(T.periodMonths('2026-11', true), ['2026-10', '2026-11']);
  assert.deepEqual(T.periodMonths('2026-11', false), ['2026-11']);
  assert.equal(T.quarterEnd('2026-10'), '2026-12');
});

test('Rapprochement : n° de chèque prioritaire, une opération ne sert qu\'une fois', () => {
  const tx = [
    { id: 1, sens: 'out', amount: 100, txn_date: '2026-11-05', check_number: '000123', echeance: true },
    { id: 2, sens: 'out', amount: 100, txn_date: '2026-11-05', check_number: '456', echeance: true },
    { id: 3, sens: 'in',  amount: 70,  txn_date: '2026-11-05' },
  ];
  const r = T.matchReleve([
    { date: '2026-11-06', sens: 'out', montant: 100, numero: '456' },
    { date: '2026-11-06', sens: 'out', montant: 100, numero: '' },
    { date: '2026-11-06', sens: 'in',  montant: 70 },
    { date: '2026-11-07', sens: 'in',  montant: 70 },
    { date: '2026-11-07', sens: 'out', montant: 70 },
  ], tx);
  assert.deepEqual(r.lignes.map(l => l.txn_id), [2, 1, 3, null, null]);
});

test('Contrôle du solde du relevé', () => {
  const lignes = [{ sens: 'in', montant: 100.1 }, { sens: 'out', montant: 50.05 }];
  assert.equal(T.checkBalance({ solde_debut: 10, solde_fin: 60.05, lignes }).ok, true);
  assert.equal(T.checkBalance({ solde_debut: 10, solde_fin: 61.05, lignes }).ecart, -1);
  assert.equal(T.checkBalance({ solde_debut: null, solde_fin: 1, lignes }).ok, null);
});

test('Loyer versé à une personne physique : retenue et IR', () => {
  assert.equal(T.computeLoyer(3000).retenue, 0);        // 36 000 par an : dispensé
  assert.equal(T.computeLoyer(9000).retenue, 900);      // 108 000 : 10 %
  assert.equal(T.computeLoyer(10000).retenue, 1500);    // 120 000 : 15 %
  const l = T.computeLoyer(13000);
  assert.deepEqual([l.retenue, l.retenue_annuelle, l.net_imposable], [1950, 23400, 93600]);

  // Sans autre revenu : IR 10 080 + minimum 1 500, moins que la retenue → rien à ajouter.
  const zero = T.addLoyerIr({ type: 'reel', ...T.computeIrReel({ beneficeYtd: 0, caHtYtd: 0, mois: 1 }) }, l);
  assert.equal(zero.annuel, 0);
  // 200 000 de bénéfice + 93 600 de loyer net, au barème, moins la retenue.
  const r = T.addLoyerIr({ type: 'reel', ...T.computeIrReel({ beneficeYtd: 200000, caHtYtd: 200000, mois: 12 }) }, l);
  assert.equal(r.annuel, T.r2(T.irBareme(293600) - 23400));
  assert.equal(r.ir_loyer, T.r2(T.irBareme(293600) - T.irBareme(200000)));
  // La retenue ne réduit jamais le forfait.
  assert.equal(T.addLoyerIr({ type: 'cpu', annuel: 5000 }, l).annuel, 5000);
});
