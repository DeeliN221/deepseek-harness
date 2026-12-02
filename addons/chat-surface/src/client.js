/** Hide internal notices through the stock keyed-slot shadowing contract. */
export const inject = ['slots'];
const EmptyNotice = () => null;
export function installQuietChat(slots) {
  return ['context', 'inherited-history'].map(key => slots.register({
    name: 'conversation.chat.node', key, priority: -100,
  }, EmptyNotice));
}
export function apply(ctx) {
  ctx.slots.inject('conversation.chat.node', () => installQuietChat(ctx.slots));
}
