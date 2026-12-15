import { test, expect } from "./analytics-fixture";
import { loadLocalConnector } from "./helpers/local-connector";
test("legacy connector enrollment still checks approval and revocation", async ({
  page,
  request,
}) => {
  const p = await (
    await request.post("/control/local/start", { data: {} })
  ).json();
  expect(
    (
      await request.post("/control/local/ticket", {
        headers: { authorization: "Bearer " + "A".repeat(43) },
        data: {},
      })
    ).status(),
  ).toBe(401);
  expect(
    (
      await (
        await request.post("/control/local/poll", {
          data: { id: p.id, poll: p.poll },
        })
      ).json()
    ).status,
  ).toBe("pending");
  await page.goto(p.approvalURL);
  await page.getByRole("button", { name: "Approve connector" }).click();
  await expect(page.getByRole("status")).toHaveText(
    "Approved. Return to your agent.",
  );
  const grant = await (
    await request.post("/control/local/poll", {
      data: { id: p.id, poll: p.poll },
    })
  ).json();
  const headers = { authorization: "Bearer " + grant.token };
  const ticket = await (
    await request.post("/control/local/ticket", { headers, data: {} })
  ).json();
  expect(ticket.appID).toBe("1234ABCD");
  expect(ticket.ticket).toHaveLength(43);
  expect(
    (await request.post("/control/local/revoke", { headers, data: {} })).ok(),
  ).toBe(true);
  expect(
    (
      await request.post("/control/local/ticket", { headers, data: {} })
    ).status(),
  ).toBe(401);
  expect(
    (
      await request.post("/control/local/poll", {
        data: { id: p.id, poll: p.poll },
      })
    ).status(),
  ).toBe(401);
});

test.skip("CLI launches and pairs automatically without a user login or code transfer", async ({
  page,
  baseURL,
}) => {
  const Connector = await loadLocalConnector();
  const id = "11111111-1111-4111-8111-111111111111";
  const calls: string[] = [];
  const store = { value: { screens: {} } as any, save() {} };
  let launchTicket = "";
  let receivePair: (value: any) => void = () => {};
  await page.route(
    "https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js",
    (route) =>
      route.fulfill({
        contentType: "application/javascript",
        body: `let listener;
      window.receiverFixture={senders:[],receive:data=>listener?.({senderId:'cli',data})};
      window.cast={framework:{CastReceiverContext:{getInstance:()=>({
        start(){},getSenders:()=>window.receiverFixture.senders,
        sendCustomMessage:(ns,id,m)=>{
          if(id&&id!=='*:*'&&!window.receiverFixture.senders.some(s=>s.id===id))
            throw Error('Invalid sender ID');
          return window.castToCLI(m);
        },
        sendUnicast:(ns,id,m)=>window.castToCLI(m),
        addCustomMessageListener:(ns,fn)=>listener=fn,removeCustomMessageListener:()=>listener=null
      })}}};`,
      }),
  );
  await page.exposeFunction("castToCLI", async (message: any) => {
    if (message.type === "authorize")
      await page.evaluate(
        ({ requestID, ticket }) => {
          (window as any).receiverFixture.receive({
            type: "authorized",
            requestID,
            ticket,
          });
        },
        { requestID: message.requestID, ticket: launchTicket },
      );
    if (message.type === "state" && message.pair) receivePair(message.pair);
  });
  const connector = new Connector({
    store: store as any,
    origin: baseURL,
    fetcher: async (url: string | URL | Request, options?: RequestInit) => {
      calls.push(
        new URL(
          typeof url === "string"
            ? url
            : url instanceof URL
              ? url.href
              : url.url,
        ).pathname,
      );
      return fetch(url, options);
    },
    cast: async (input: any) => {
      if (input.action === "discover")
        return {
          value: {
            devices: [
              { id, name: "Fixture TV", host: "192.168.1.9", screen: true },
            ],
          },
          close() {},
        };
      launchTicket = input.ticket;
      const received = new Promise((resolve) => {
        receivePair = resolve;
      });
      await page.goto("/cast");
      await page.evaluate(() =>
        (window as any).receiverFixture.receive({ type: "hello" }),
      );
      return { value: { pair: await received }, close() {} };
    },
  });
  await connector.discover();
  const connected = await connector.connect(id, true);
  expect(connected.canvas.revision).toBe(0);
  expect(calls).toEqual([
    "/control/local/launch-ticket",
    "/control/claim_canvas",
    "/control/get_canvas",
  ]);
  expect(store.value.authorization).toBeUndefined();
  expect(JSON.stringify(connected)).not.toContain(
    store.value.screens[id].token,
  );
  await expect(page.locator(".qr")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Agent connected." }),
  ).toBeVisible();
  const draft = await connector.command(id, "prepare_draft", {
    operationID: crypto.randomUUID(),
    expectedRevision: 0,
    action: "create",
    title: "Automatic Cast",
    format: "html",
    source: "<h1>Automatic Cast ready</h1>",
  });
  expect(draft.ok).toBe(true);
  const published = await connector.command(id, "publish_draft", {
    operationID: crypto.randomUUID(),
    expectedRevision: 0,
    draftID: draft.result.draftID,
    version: draft.result.version,
    review: "structural",
  });
  expect(published.ok, JSON.stringify(published)).toBe(true);
  await expect(
    page
      .frameLocator("iframe")
      .getByRole("heading", { name: "Automatic Cast ready" }),
  ).toBeVisible();
  expect((await connector.command(id, "disconnect_canvas", {})).ok).toBe(true);
  expect(store.value.screens[id]).toBeUndefined();
});
