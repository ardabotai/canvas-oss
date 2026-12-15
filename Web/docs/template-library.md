# Optional interfaces

Canvas core gives agents a programmable canvas. It does not ship premade boards or
a component marketplace. Agents supply HTML/CSS/JavaScript or React through the
same source, preview, publication and live-control API.

Premade or community interfaces can be distributed as separate source packages.
An agent may explicitly choose such a package, inspect its source, and submit it
through the normal canvas API. Packages receive no extra privileges, credentials,
network access or alternate publication path. Canvas core does not auto-install or
load community packages. No package-manager or extension registry is implemented.
