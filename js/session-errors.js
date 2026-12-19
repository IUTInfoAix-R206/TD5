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
