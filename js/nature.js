// nature.js - nature d'une question de questions.json, déduite ici et nulle part ailleurs
// (expectedCols seul ne suffit pas : une question de session peut aussi en être dépourvue).
// Vocabulaire : GLOSSARY.md.
//   "cours"   : ni éditeur ni note, hors de la feuille ; marquée « question de cours » à l'export
//   "requête" : exécutée sur une base neuve, notée sur son résultat (SQL ou algèbre)
//   "session" : exécutée dans une session Oracle simulée après les réponses aux prérequis
//               (LDD/LMD, vues, dictionnaire), notée sur l'état de la base, le résultat ou les deux
export function natureOf(question) {
  if (question.session) return "session";
  if (question.expectedCols === null) return "cours";
  return "requête";
}
