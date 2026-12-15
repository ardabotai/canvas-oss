# Measured bandwidth and hypothetical Droplet egress cost

The relay forwards one host WebM upload to one device response. It does not
transcode or currently fan one upload out to multiple devices. The following
uses measured **average WebM bytes**, not the encoder's 2/10 Mbps maximum.

For DigitalOcean **Droplets**, inbound transfer is free, outbound transfer uses a
team-pooled allowance, and excess outbound transfer costs $0.01/GiB. The actual
team allowance, other usage and deployed hosting product were not inspected.
App Platform has different rates. Source, checked 2026-10-26:
[DigitalOcean bandwidth billing](https://docs.digitalocean.com/platform/billing/bandwidth/).

These five-second synthetic encoder samples extrapolate a constant workload for
one device, 24 hours/day for 30 days (720 hours). The dollar column prices *all*
extrapolated payload bytes at the Droplet overage rate **before subtracting any
allowance**. It is not a bill or an estimate of actual charges.

| Synthetic workload | Profile | Bytes/device-hour | MiB/device-hour | GiB/30 days | Hypothetical cost before allowance |
|---|---|---:|---:|---:|---:|
| Static dashboard + audio | Animation | 141,353,280 | 134.80 | 94.78 | $0.95 |
| Static dashboard + audio | Static | 88,025,760 | 83.95 | 59.03 | $0.59 |
| Animation + audio | Animation | 306,706,320 | 292.50 | 205.66 | $2.06 |
| Animation + audio | Static | 119,016,000 | 113.50 | 79.81 | $0.80 |

Formula: `bytes/hour = measuredBytes / measuredSeconds * 3600`;
`GiB/30 days = bytes/hour * 720 / 2^30`;
`hypothetical dollars = GiB * 0.01`. Multiply by device count only when devices
have the same measured workload and duty cycle. Actual public-network egress
also includes HTTP/TLS/control traffic and reconnect overhead absent from this
payload-only table. Each added device has its own forwarded output.

Static mode reduces payload by 37.7% for the static scene, with the same proportional
reduction in payload-priced cost; animated scenes lose smooth motion at 5 fps.
The animation default remains available. Real dashboards, audio content,
resolutions, motion and session restarts can differ substantially from these
short samples; measure sustained averages before making a capacity or budget
decision. The actual Droplet allowance may cover some or all of this usage.

See [raw encoder samples](verification/stream-benchmark-2026-10-26.json),
[streaming profiles](streaming-profiles.md), and the isolated relay benchmark
for distinct encoder, forwarding and runtime evidence. No billing settings,
hosting resources or production traffic were changed.
