import { test } from "@playwright/test";

// The Node host-seat connector was removed. Seat binding, revocation and
// recovery are covered by native nova-cast cargo tests (no live TV).
test.skip("Streaming binds two owned pages; legacy receiver grant cannot hijack; revocation and recovery fail closed", async () => {});
