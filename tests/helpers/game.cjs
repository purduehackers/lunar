module.exports = createGame => (saved = new Map()) => {
  const messages = [];
  const state = createGame(
    (message, exclude) => messages.push({ message, exclude }),
    stats => saved.set('session-stats', structuredClone(stats)),
    saved.get('session-stats')
  );
  return Object.assign(state, { saved, messages });
};
