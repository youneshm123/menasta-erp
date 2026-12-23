// Sens des opérations bancaires — une seule liste pour toute l'application
// (Banque, tableau de bord, Patron, assistant IA), pour que tous les soldes concordent.
const IN_TYPES  = ['depot', 'virement_in', 'cheque_in', 'effet_in'];
const OUT_TYPES = ['retrait', 'virement_out', 'cheque_out', 'effet_out'];

// Types that carry an échéance + status (cheques AND effets) — same columns.
const ECHEANCE_TYPES = ['cheque_in', 'cheque_out', 'effet_in', 'effet_out'];

// Fragments SQL construits depuis nos constantes — sûrs à interpoler.
const SQL_IN       = IN_TYPES.map(t => `'${t}'`).join(',');
const SQL_ECHEANCE = ECHEANCE_TYPES.map(t => `'${t}'`).join(',');

module.exports = { IN_TYPES, OUT_TYPES, ECHEANCE_TYPES, SQL_IN, SQL_ECHEANCE };
