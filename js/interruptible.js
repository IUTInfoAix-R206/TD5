// interruptible.js - envoie des demandes à un exécutant à part (worker.js) et l'arrête s'il
// dépasse le délai. SQLite ne rend pas la main pendant une requête : exécutée dans la page,
// une récursion sans fin suivie d'un COUNT ou d'un ORDER BY la figerait.

const LIMIT = 6000; // ms ; au-dessus des 5 s de engine.js et oracle-session.js

// Résultat d'une demande interrompue.
export const interruptedMessage = (limit = LIMIT) => `Requête interrompue : plus de ${limit / 1000} s ` +
  "(requête récursive sans fin ou produit cartésien trop grand ?)";

// spawn() crée un exécutant { postMessage, terminate, onmessage, onerror } ;
// opening() donne la première demande à lui faire, à l'ouverture et après chaque arrêt.
export function interruptible({ spawn, opening, limit = LIMIT }) {
  let worker = null, serial = 0;
  let queue = Promise.resolve(); // une demande à la fois : le délai ne compte pas l'attente

  function send(message, delay) {
    return new Promise((resolve, reject) => {
      const id = ++serial;
      const timer = delay ? setTimeout(() => { worker.terminate(); resolve(null); }, delay) : null;
      worker.onmessage = ({ data }) => {
        if (data.id !== id) return;
        clearTimeout(timer);
        if (data.failure !== undefined) reject(new Error(data.failure));
        else resolve(data);
      };
      worker.onerror = (e) => { clearTimeout(timer); reject(new Error(e.message || "exécution impossible")); };
      worker.postMessage({ ...message, id });
    });
  }
  function start() {
    worker = spawn();
    return send(opening());
  }
  function enqueue(task) {
    const done = queue.then(task);
    queue = done.catch(() => {});
    return done;
  }

  return {
    open: () => enqueue(start),
    // Réponse de l'exécutant, ou null si le délai est dépassé (un exécutant neuf est alors prêt).
    call: (message) => enqueue(async () => {
      const reply = await send(message, limit);
      if (!reply) await start();
      return reply;
    }),
    close: () => worker?.terminate(),
  };
}
