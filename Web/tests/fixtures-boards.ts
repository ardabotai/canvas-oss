// Synthetic observations for the data-driven catalog boards, used by the
// lint regression test and the component eval. `extreme` variants stress
// long text, maximum counts and empty states.
// The renderer injects a live data.now, so every call builds observations
// relative to the moment of rendering (a long eval run must not drift).
type Fixture = {
  params: Record<string, unknown>;
  typical: Record<string, unknown>;
  extreme: Record<string, unknown>;
  empty: Record<string, unknown>;
};

export function boardFixtures(): Record<string, Fixture> {
  const NOW = Math.floor(Date.now() / 60_000) * 60_000;
  const at = (minutes: number) =>
    new Date(NOW + minutes * 60_000).toISOString();
  const updated = { updatedAt: at(-1), source: "Fixture" };
  const long =
    "An unusually long title that keeps going well past what fits on one line of a television";

  return {
    agenda: {
      params: { title: "Today", timeZone: "America/New_York" },
      typical: {
        now: NOW,
        ...updated,
        events: [
          { title: "Standup", start: at(-10), end: at(5), location: "Zoom" },
          {
            title: "Design review",
            start: at(60),
            end: at(120),
            location: "Room 4",
          },
          { title: "School pickup", start: at(150) },
          {
            title: "Dinner with Sam",
            start: at(240),
            end: at(330),
            location: "Home",
          },
        ],
      },
      extreme: {
        now: NOW,
        ...updated,
        events: Array.from({ length: 20 }, (_, i) => ({
          title: `${long} #${i}`,
          start: at(i * 20),
          end: at(i * 20 + 15),
          location: long,
        })),
      },
      empty: { now: NOW, ...updated, events: [] },
    },
    "now-playing": {
      params: {},
      typical: {
        now: NOW,
        ...updated,
        title: "Harvest Moon",
        artist: "Neil Young",
        album: "Harvest Moon",
        progressMs: 61_000,
        durationMs: 303_000,
        isPlaying: true,
        player: "Living room",
      },
      extreme: {
        now: NOW,
        ...updated,
        title: long,
        artist: long,
        album: long,
        progressMs: 9_999_999,
        durationMs: 303_000,
        isPlaying: true,
      },
      empty: { now: NOW, ...updated },
    },
    headlines: {
      params: { title: "Top stories" },
      typical: {
        now: NOW,
        ...updated,
        items: [
          {
            title: "City council approves new bike lanes downtown",
            source: "Local",
            publishedAt: at(-30),
          },
          {
            title: "Storm expected to bring heavy rain this weekend",
            source: "Weather desk",
            publishedAt: at(-55),
          },
          {
            title: "Library extends weekend hours through winter",
            source: "Local",
            publishedAt: at(-90),
          },
          {
            title: "High school team advances to state finals",
            source: "Sports",
            publishedAt: at(-120),
          },
        ],
      },
      extreme: {
        now: NOW,
        ...updated,
        items: Array.from({ length: 40 }, (_, i) => ({
          title: `${long} ${long} ${i}`,
          source: long,
          publishedAt: at(-i),
        })),
      },
      empty: { now: NOW, ...updated, items: [] },
    },
    scoreboard: {
      params: { title: "Sunday games" },
      typical: {
        now: NOW,
        ...updated,
        games: [
          {
            league: "NFL",
            status: "Q3 4:12",
            away: { name: "Patriots", score: 17 },
            home: { name: "Jets", score: 10 },
          },
          {
            league: "NFL",
            status: "Final",
            away: { name: "Bills", score: 24 },
            home: { name: "Dolphins", score: 27 },
          },
          {
            league: "NFL",
            status: "4:25 PM",
            away: { name: "Giants" },
            home: { name: "Eagles" },
          },
        ],
      },
      extreme: {
        now: NOW,
        ...updated,
        games: Array.from({ length: 32 }, (_, i) => ({
          league: long,
          status: long,
          away: { name: long, score: 100 + i },
          home: { name: long, score: 99 },
        })),
      },
      empty: { now: NOW, ...updated, games: [] },
    },
    transit: {
      params: { stop: "Park Street", timeZone: "America/New_York" },
      typical: {
        now: NOW,
        ...updated,
        departures: [
          { route: "Red", destination: "Alewife", at: at(2), platform: "1" },
          { route: "Red", destination: "Ashmont", at: at(5), platform: "2" },
          {
            route: "Green",
            destination: "Union Square",
            at: at(7),
            status: "Delayed",
          },
          { route: "57", destination: "Watertown Yard", minutes: 12 },
        ],
      },
      extreme: {
        now: NOW,
        ...updated,
        departures: Array.from({ length: 48 }, (_, i) => ({
          route: "RRRRRRR",
          destination: long,
          at: at(i),
          platform: "12B",
          status: long,
        })),
      },
      empty: { now: NOW, ...updated, departures: [] },
    },
    "home-status": {
      params: { title: "Home" },
      typical: {
        now: NOW,
        ...updated,
        items: [
          { label: "Living room", value: 70, unit: "°F", state: "ok" },
          { label: "Front door", value: "Locked", state: "ok" },
          {
            label: "Garage",
            value: "Open",
            state: "alert",
            detail: "Since 2:10 PM",
          },
          { label: "Basement humidity", value: 58, unit: "%", state: "warn" },
        ],
      },
      extreme: {
        now: NOW,
        ...updated,
        items: Array.from({ length: 8 }, (_, i) => ({
          label: long,
          value: 123456789 + i,
          unit: "kWh",
          detail: long,
          state: "alert",
        })),
      },
      empty: { now: NOW, ...updated, items: [] },
    },
  };
}
