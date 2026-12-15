// Realistic observation payload for rendering the weather catalog board in
// isolated-preview tests (lint, eval). Values are synthetic.
export function weatherObservation(now = Date.parse("2026-10-02T15:00:00Z")) {
  const hourly = Array.from({ length: 24 }, (_, i) => {
    const at = new Date(now + (i - 5) * 3_600_000);
    return {
      label: at.toISOString().slice(11, 16),
      temp: Math.round(58 + 8 * Math.sin((i - 5) / 4)),
      precip: Math.max(0, Math.round(30 * Math.sin(i / 3))),
      wind: 6 + (i % 5),
    };
  });
  return {
    temperature: 64,
    condition: "Partly Cloudy",
    icon: "partly-cloudy",
    high: 68,
    low: 51,
    humidity: 62,
    windSpeed: 9,
    visibility: 10,
    moonPhase: 0.42,
    moonIllumination: 0.78,
    observedAt: new Date(now).toISOString(),
    now,
    hourly,
    forecast: ["Fri", "Sat", "Sun", "Mon", "Tue"].map((day, i) => ({
      day,
      icon: ["sunny", "cloudy", "rain", "partly-cloudy", "sunny"][i],
      high: 66 + i,
      low: 50 + i,
    })),
  };
}
