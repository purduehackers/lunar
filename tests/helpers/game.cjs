module.exports = load => saved => {
  const { createGame } = load('src/server/server.ts');
  const messages = [];
  const state = createGame((message, exclude) => messages.push({ message, exclude }), saved);
  return Object.assign(state, { messages });
};
