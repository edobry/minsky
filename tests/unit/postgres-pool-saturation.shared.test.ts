import { describe, expect, mock, test } from "bun:test";
import { checkSaturationConnection } from "../integration/postgres-pool-saturation.shared.ts";

describe("Saturation suite connection check", () => {
  const failure = "connection health check failed for";
  const guidance = "Check the connection settings and confirm the server is reachable.";

  // The driver can repeat the entire URL in a query or client construction error.
  const rejectProbe = async (url: string) => {
    throw new Error(`Cannot connect to ${url}`);
  };

  test("passes the unmodified URL to the probe on success", async () => {
    const connectionString = "postgres://local@localhost:5432/postgres?sslmode=disable";
    const probe = mock((_url: string) => Promise.resolve());

    await checkSaturationConnection({ label: "local", connectionString }, probe, {});

    expect(probe).toHaveBeenCalledWith(connectionString);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  test("reports the local endpoint without branch advice or credentials", async () => {
    const label = "testcontainer-raw-pg";
    const connectionString =
      "postgresql://fixture:secret%40value@127.0.0.1:49163/private?password=hidden";

    const check = checkSaturationConnection({ label, connectionString }, rejectProbe, {});

    await expect(check).rejects.toEqual(
      new Error(`[saturation/${label}] ${failure} 127.0.0.1:49163. ${guidance}`)
    );
  });

  test.each(["", "/", "?sslmode=require"])(
    "reports the endpoint when Postgres infers the database name (suffix %s)",
    async (suffix) => {
      const connectionString = `postgres://fixture@preview.example.test:6543${suffix}`;
      const check = checkSaturationConnection({ label: "pool", connectionString }, rejectProbe, {});

      await expect(check).rejects.toThrow(`${failure} preview.example.test:6543.`);
    }
  );

  test("uses the default Postgres port for a preview URL without a port", async () => {
    const label = "supabase-preview";
    const connectionString = "postgres://preview.example.test/postgres";

    const check = checkSaturationConnection({ label, connectionString }, rejectProbe, {});

    await expect(check).rejects.toThrow(
      `[saturation/${label}] ${failure} preview.example.test:5432`
    );
  });

  test.each([
    ["an invalid port", "postgres://fixture:hidden@host:bad-port/postgres"],
    ["an unescaped slash in a password", "postgres://fixture:1234/unescaped@host:5432/postgres"],
  ])("withholds the target for %s", async (_reason, connectionString) => {
    const options = { label: "preview", connectionString };

    const check = checkSaturationConnection(options, rejectProbe, {});

    await expect(check).rejects.toEqual(
      new Error(`[saturation/preview] ${failure} an unknown target. ${guidance}`)
    );
  });

  test("withholds the default port if the driver could be using a different one", async () => {
    const options = { label: "local", connectionString: "postgres://localhost/postgres" };

    const check = checkSaturationConnection(options, rejectProbe, { PGPORT: "5444" });

    await expect(check).rejects.toThrow(`${failure} an unknown target.`);
  });
});
