import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { parseOrder } from "./job.ts";
import type { Seller } from "./seller.ts";
import type { Shop } from "./shop.ts";

export function honoApp(seller: Seller, shop?: Shop): Hono {
  const app = new Hono();

  const limit = bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: "The order is too large." }, 413) });

  app.post("/orders", limit, async (c) => {
    const request = parseOrder(await c.req.json().catch(() => undefined));
    if (typeof request === "string") return c.json({ error: request }, 400);
    const order = await seller.order(request);
    return c.json(order, 202, { location: `/orders/${order.order}` });
  });

  app.get("/orders/:id", (c) => {
    const order = seller.view(c.req.param("id"));
    return order ? c.json(order) : c.json({ error: "No order with that id." }, 404);
  });

  if (shop) {
    app.post("/buy", limit, async (c) => {
      const { status, headers, body } = await shop.buy(await c.req.json().catch(() => undefined), c.req.header("payment-signature"), c.req.url);
      return typeof body === "string" ? new Response(body, { status, headers }) : Response.json(body, { status, headers });
    });
  }

  return app;
}
