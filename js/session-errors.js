// session-errors.js - refus d'une instruction par la session simulée : SessionError, fail(message).

export const NOT_SIMULATED = "non simulé : ";

// interrupted : arrêt par les garde-fous d'execute.js (le texte ne sert qu'à l'affichage).
export class SessionError extends Error {
  constructor(message, interrupted = false) {
    super(message);
    if (interrupted) this.interrupted = true;
  }
}
export const fail = (message, interrupted = false) => { throw new SessionError(message, interrupted); };
export const unique = (e) => e instanceof SessionError && !e.interrupted && e.message.startsWith("ORA-00001");

// Erreurs levées en lisant une ligne, jamais à l'analyse : conversions, division par zéro, sous-requête
// de plusieurs lignes, texte lu comme un booléen.
export const ROW_ERROR = /\bORA-(?:01722|01427|01476|01426|018[3-6]\d|61800)\b/;
