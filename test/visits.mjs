import { createHash, randomBytes } from 'node:crypto';

/** What the tracking script sends, made by hand. Synthetic data only. */
export const ref = () => randomBytes(16).toString('base64url');
export const deletionKey = () => randomBytes(32).toString('base64url');
/** How the server keeps a reference or a deletion key. */
export const digest = (value) => createHash('sha256').update(value).digest('hex');

/**
 * A message about one visit. Unless told otherwise, the visit begins as it is sent. As from the
 * script, only one with a visit's first event and no other carries the deletion key.
 */
export const message = ({
  visitor = ref(),
  session = ref(),
  key = deletionKey(),
  path = '/pricing',
  start = { landingPath: path },
  events = 1,
  sent,
  ...rest
} = {}) => {
  const list = Array.isArray(events)
    ? events
    : Array.from({ length: events }, (_, index) => ({ n: index + 1, t: index * 1_000 }));
  const last = Math.max(...list.map(({ t }) => t));
  return {
    v: 2,
    visitor,
    session,
    deletionKey: key,
    start,
    sent: sent ?? last,
    at: Date.now(),
    events: list.map((event) => ({ id: ref(), kind: 'page', path, ...event })),
    ...rest,
  };
};

/** The registration of a visit: the only message about events that may carry the deletion key. */
const registers = ({ events: [first, ...others] }) => first.n === 1 && others.length === 0;
/**
 * The same as the script would send it: the first event registers the visit, and the rest follow
 * without the key. Messages that aren't about events, or are wrong on purpose, stay as they are.
 */
export const asSent = (batch) => {
  if (typeof batch !== 'object' || !batch.deletionKey || batch.v !== 2 || registers(batch)) {
    return [batch];
  }
  const { deletionKey: key, ...later } = batch;
  const [first, ...rest] = batch.events;
  return first.n === 1
    ? [
        { ...later, deletionKey: key, events: [first] },
        { ...later, events: rest },
      ]
    : [later];
};

const digits = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
/** What a page gives a form that is being sent, `after` milliseconds into the visit. */
export const formReference = (session, after = 0) => {
  let left = Math.floor(after / 100);
  let made = '';
  for (let index = 0; index < 5; index += 1) {
    made = digits[left % 64] + made;
    left = Math.floor(left / 64);
  }
  return session.slice(0, 12) + made + ref().slice(0, 5);
};
