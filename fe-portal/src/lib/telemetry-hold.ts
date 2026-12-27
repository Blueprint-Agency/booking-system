/**
 * What `telemetry.ts` keeps while the Faro SDK is on its way: the errors, in
 * order, and who was signed in as each happened. Faro puts the user it holds at
 * the time on everything it sends, so an error handed over later has to go out
 * under the person it happened to, not whoever is signed in by then.
 *
 * Knows nothing of Faro or the browser, so `node --test` can load it.
 */
export interface TelemetryHoldOptions<Sdk, User> {
  /** Fetches and starts the SDK. Tried again at the next error if it fails. */
  start: () => Promise<Sdk>;
  /** Only once it has started: until then nobody else would hear an error. */
  onStarted: () => void;
  onFailed: (err: unknown) => void;
  tag: (sdk: Sdk, user: User | null) => void;
  /** How many errors are held. A page failing in a loop must not grow this for ever. */
  most: number;
}

export interface TelemetryHold<Sdk, User> {
  /** Now if the SDK is there; otherwise held, and the SDK fetched. */
  send: (hand: (sdk: Sdk) => void) => void;
  /** Who is signed in from here on. Never held in line, so a full hold cannot lose it. */
  setUser: (user: User | null) => void;
  fetch: () => void;
}

export function telemetryHold<Sdk, User>({
  start,
  onStarted,
  onFailed,
  tag,
  most,
}: TelemetryHoldOptions<Sdk, User>): TelemetryHold<Sdk, User> {
  let sdk: Sdk | null = null;
  let fetching = false;
  let user: User | null = null;
  let held: { user: User | null; hand: (sdk: Sdk) => void }[] = [];

  function handOver(started: Sdk): void {
    for (const { user: then, hand } of held.splice(0)) {
      try {
        tag(started, then);
        hand(started);
      } catch (err) {
        // One that cannot be sent must not take the rest with it.
        onFailed(err);
      }
    }
    tag(started, user);
  }

  function fetch(): void {
    if (sdk || fetching) return;
    fetching = true;
    start()
      .then((started) => {
        onStarted();
        sdk = started;
        handOver(started);
      })
      .catch(onFailed)
      .finally(() => {
        fetching = false;
      });
  }

  return {
    send: (hand) => {
      if (sdk) return hand(sdk);
      if (held.length < most) held = [...held, { user, hand }];
      fetch();
    },
    setUser: (next) => {
      user = next;
      if (sdk) tag(sdk, next);
    },
    fetch,
  };
}
