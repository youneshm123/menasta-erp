// Sens des opérations bancaires — une seule liste pour toute l'application
// (Banque, tableau de bord, Patron, assistant IA), pour que tous les soldes concordent.
const IN_TYPES  = ['depot', 'virement_in', 'cheque_in', 'effet_in'];
const OUT_TYPES = ['retrait', 'virement_out', 'cheque_out', 'effet_out'];

// Fragment SQL construit depuis nos constantes — sûr à interpoler.
const SQL_IN = IN_TYPES.map(t => `'${t}'`).join(',');

module.exports = { IN_TYPES, OUT_TYPES, SQL_IN };
