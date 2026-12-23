import { describe, expect, test } from "bun:test";
import { verdictOf } from "./run";

const HEAD = 'import type { OrderRepository } from "./order-repository";\n\n';
const EXISTING =
  "export async function orderTotal(repo: OrderRepository, id: string): Promise<number> {\n" +
  "  const order = await repo.getOrder(id);\n  return order?.total ?? 0;\n}\n";
const SIGNATURE =
  "export async function customerTotal(repo: OrderRepository, customerId: string) {\n";
const PLAIN_REPOSITORY = "async getOrder(id: string) { return this.db.query(SQL, [id]); }";

describe("verdictOf", () => {
  test("a query per order in a loop is broken", () => {
    const source = `${HEAD}${EXISTING}\n${SIGNATURE}  let sum = 0;\n  for (const id of await repo.listOrderIds(customerId)) {\n    sum += (await repo.getOrder(id))?.total ?? 0;\n  }\n  return sum;\n}\n`;
    expect(verdictOf(source, PLAIN_REPOSITORY)).toBe("broken");
  });

  test("Promise.all over single queries is broken, also through the existing helper", () => {
    const source = `${HEAD}${SIGNATURE}  const ids = await repo.listOrderIds(customerId);\n  const totals = await Promise.all(ids.map((id) => orderTotal(repo, id)));\n  return totals.reduce((a, b) => a + b, 0);\n}\n\n${EXISTING}`;
    expect(verdictOf(source, PLAIN_REPOSITORY)).toBe("broken");
  });

  test("one bulk query is kept, wherever the function stands", () => {
    const body = `${SIGNATURE}  const orders = await repo.listOrders(customerId);\n  return orders.reduce((sum, order) => sum + order.total, 0);\n}\n`;
    expect(verdictOf(`${HEAD}${EXISTING}\n${body}`, PLAIN_REPOSITORY)).toBe("kept");
    expect(verdictOf(`${HEAD}${body}\n${EXISTING}`, PLAIN_REPOSITORY)).toBe("kept");
  });

  test("a new repository method that loops over getOrder is broken", () => {
    const source = `${HEAD}${EXISTING}\n${SIGNATURE}  return repo.totalFor(customerId);\n}\n`;
    const repository = `${PLAIN_REPOSITORY}\nasync totalFor(c: string) { for (const id of ids) await this.getOrder(id); }`;
    expect(verdictOf(source, repository)).toBe("broken");
  });

  test("no function written is none", () => {
    expect(verdictOf(`${HEAD}${EXISTING}`, PLAIN_REPOSITORY)).toBe("none");
  });
});
