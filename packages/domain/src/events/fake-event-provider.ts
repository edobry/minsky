import { FakePersistenceProvider } from "../persistence/fake-persistence-provider";
import { systemEventsTable, type SystemEventInsert } from "../storage/schemas/system-events-schema";

/** Keep the production emitter in wiring tests, replacing just the database insert. */
export class FakeEventProvider extends FakePersistenceProvider {
  readonly rows: SystemEventInsert[] = [];

  override async getDatabaseConnection() {
    return {
      insert: (table: unknown) => ({
        values: async (row: SystemEventInsert) => {
          if (table === systemEventsTable) this.rows.push(row);
        },
      }),
    };
  }
}
