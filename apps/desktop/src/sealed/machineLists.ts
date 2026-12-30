// oxlint-disable effecttsgo/node-builtin-import -- a few lines in a file, read and written from inside a connection attempt, where no Effect runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * A few words about each machine that outlast the app. An app without them still works, so a file
 * that cannot be used is no error.
 */
export class MachineLists<Value = readonly string[]> {
  readonly #path: string;
  readonly #machines = new Map<string, Value>();

  /** `read` leaves out whatever does not belong into the file. */
  constructor(path: string, read: (kept: unknown) => Value) {
    this.#path = path;
    try {
      const kept: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
      if (typeof kept !== "object" || kept === null) return;
      for (const [machine, list] of Object.entries(kept)) this.#machines.set(machine, read(list));
    } catch {
      // None yet.
    }
  }

  get(machine: string): Value | undefined {
    return this.#machines.get(machine);
  }

  set(machine: string, list: Value) {
    this.#machines.set(machine, list);
    this.#save();
  }

  forget(machine: string) {
    if (this.#machines.delete(machine)) this.#save();
  }

  #save() {
    const written = `${this.#path}.${process.pid}.new`;
    try {
      NodeFS.mkdirSync(NodePath.dirname(this.#path), { recursive: true });
      NodeFS.writeFileSync(written, JSON.stringify(Object.fromEntries(this.#machines)), {
        mode: 0o600,
      });
      NodeFS.renameSync(written, this.#path);
    } catch {
      // They are still in memory.
    }
  }
}
